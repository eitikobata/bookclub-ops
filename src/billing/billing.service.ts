import { Injectable } from '@nestjs/common';
import { recordAddress } from '../customers/address.ts';
import { Prisma, Provider } from '../generated/prisma/client.ts';
import { grantPatronAddOns, grantPatronPack } from '../fulfillment/patron.ts';
import { EntitlementsService, ReserveResult } from '../entitlements/entitlements.service.ts';
import { IncidentsService, resolveBySystem } from '../incidents/incidents.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { BillingCustomer, CancellationFacts, InvoiceFacts, UnknownPriceError } from './billing.types.ts';
import { clock } from '../common/clock.ts';
import { INTERVAL_MONTHS, monthlyCents } from '../common/plans.ts';

type Tx = Prisma.TransactionClient;

export interface PaidInvoiceResult {
  subscriptionId: string;
  grantedEntitlements: number;
  reservations: ReserveResult[];
}

/** Billing core: turns provider-agnostic billing facts into subscriptions, payments and entitlements. */
@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementsService,
    private readonly incidents: IncidentsService,
  ) {}

  /**
   * A paid invoice is the source of truth for "the customer paid for this period":
   * it creates or updates the customer and the subscription, records the payment and
   * grants one entitlement per cycle covered (1 for monthly, 12 for yearly).
   */
  async recordPaidInvoice(facts: InvoiceFacts): Promise<PaidInvoiceResult> {
    const { subscriptionId, newEntitlementIds } = await this.prisma.$transaction(async (tx) => {
      const planVersion = await this.planVersionFor(tx, facts.provider, facts.priceExternalId);
      const customerId = await this.upsertCustomer(tx, facts.provider, facts.customer, planVersion.plan.marketId);

      const subscription = await tx.subscription.upsert({
        where: { provider_externalId: { provider: facts.provider, externalId: facts.subscriptionExternalId } },
        create: {
          customerId,
          planVersionId: planVersion.id,
          provider: facts.provider,
          externalId: facts.subscriptionExternalId,
          startedAt: facts.periodStart,
          paidThrough: facts.periodEnd,
        },
        update: { status: 'ACTIVE' },
      });
      if (!subscription.paidThrough || subscription.paidThrough < facts.periodEnd) {
        await tx.subscription.update({ where: { id: subscription.id }, data: { paidThrough: facts.periodEnd } });
      }

      await tx.payment.upsert({
        where: { provider_externalId: { provider: facts.provider, externalId: facts.invoiceExternalId } },
        create: {
          customerId,
          provider: facts.provider,
          externalId: facts.invoiceExternalId,
          kind: 'CHARGE',
          amountCents: facts.amountCents,
          currency: facts.currency,
          status: 'SUCCEEDED',
          at: clock.now(),
        },
        update: { status: 'SUCCEEDED', amountCents: facts.amountCents, at: clock.now() },
      });
      // A charge that goes through settles the customer's earlier declined charges.
      await resolveBySystem(tx, { kind: 'PAYMENT_FAILURE', customerId }, 'A later charge went through');

      // Cycles covered by the period: the next cycles, from the one open at the period start,
      // that this subscription has not received yet. (A customer who signs up before a cycle
      // starts and renews inside it still gets one new cycle per payment.) Yearly subscribers
      // only get cycles that already exist; later ones are granted when they open.
      const cyclesCovered = INTERVAL_MONTHS[planVersion.interval];
      const cycles = await tx.cycle.findMany({
        where: {
          clubId: planVersion.plan.clubId,
          marketId: planVersion.plan.marketId,
          endsAt: { gt: facts.periodStart },
          entitlements: { none: { source: 'SUBSCRIPTION', sourceId: subscription.id } },
        },
        orderBy: { number: 'asc' },
        take: cyclesCovered,
      });

      const newEntitlementIds: string[] = [];
      for (const cycle of cycles) {
        const created = await tx.entitlement.createManyAndReturn({
          data: [
            {
              customerId,
              source: 'SUBSCRIPTION',
              sourceId: subscription.id,
              cycleId: cycle.id,
              titleId: cycle.titleId,
            },
          ],
          skipDuplicates: true, // the same cycle is never granted twice for one subscription
        });
        newEntitlementIds.push(...created.map((e) => e.id));
      }
      // Patrons: the pack of released books (once) and the add-on of each cycle granted now.
      newEntitlementIds.push(...(await grantPatronPack(tx, subscription.id)));
      for (const cycle of cycles) newEntitlementIds.push(...(await grantPatronAddOns(tx, cycle.id)));
      return { subscriptionId: subscription.id, newEntitlementIds };
    });

    // Reservations run after the commit, each in its own transaction with the title lock.
    const reservations: ReserveResult[] = [];
    for (const id of newEntitlementIds) {
      reservations.push(await this.entitlements.reserve(id));
    }
    return { subscriptionId, grantedEntitlements: newEntitlementIds.length, reservations };
  }

  /**
   * A member buys the cycle's add-on: the charge, and the book, which goes out in the cycle's
   * box. Replaying the same purchase changes nothing.
   */
  async recordAddOnPurchase(facts: { provider: Provider; externalId: string; customerId: string; cycleId: string; amountCents: number; currency: string }) {
    const entitlementId = await this.prisma.$transaction(async (tx) => {
      const cycle = await tx.cycle.findUniqueOrThrow({ where: { id: facts.cycleId } });
      if (!cycle.addOnTitleId) throw new Error(`Cycle ${cycle.id} has no add-on`);
      const payment = await tx.payment.upsert({
        where: { provider_externalId: { provider: facts.provider, externalId: facts.externalId } },
        create: {
          customerId: facts.customerId,
          provider: facts.provider,
          externalId: facts.externalId,
          kind: 'CHARGE',
          amountCents: facts.amountCents,
          currency: facts.currency,
          status: 'SUCCEEDED',
          at: clock.now(),
        },
        update: {},
      });
      const [ent] = await tx.entitlement.createManyAndReturn({
        data: [{ customerId: facts.customerId, source: 'PURCHASE', sourceId: payment.id, cycleId: cycle.id, titleId: cycle.addOnTitleId }],
        skipDuplicates: true,
      });
      return ent?.id ?? null;
    });
    return { entitlementId, reservation: entitlementId ? await this.entitlements.reserve(entitlementId) : null };
  }

  /** Failed charge: records it, flags the subscription and raises a FINANCE incident. */
  async recordFailedInvoice(facts: InvoiceFacts) {
    return this.prisma.$transaction(async (tx) => {
      const planVersion = await this.planVersionFor(tx, facts.provider, facts.priceExternalId);
      const customerId = await this.upsertCustomer(tx, facts.provider, facts.customer, planVersion.plan.marketId);

      const payment = await tx.payment.upsert({
        where: { provider_externalId: { provider: facts.provider, externalId: facts.invoiceExternalId } },
        create: {
          customerId,
          provider: facts.provider,
          externalId: facts.invoiceExternalId,
          kind: 'CHARGE',
          amountCents: facts.amountCents,
          currency: facts.currency,
          status: 'FAILED',
          causeCode: 'PAYMENT_FAILED',
          at: clock.now(),
        },
        update: { status: 'FAILED', causeCode: 'PAYMENT_FAILED', at: clock.now() },
      });

      await tx.subscription.updateMany({
        where: { provider: facts.provider, externalId: facts.subscriptionExternalId, status: 'ACTIVE' },
        data: { status: 'PAST_DUE' },
      });

      await this.incidents.record(
        {
          marketId: planVersion.plan.marketId,
          kind: 'PAYMENT_FAILURE',
          refId: payment.id,
          customerId: payment.customerId,
          surfacedIn: 'FINANCE',
          causeCode: 'PAYMENT_FAILED',
          costCents: facts.amountCents,
          currency: facts.currency,
        },
        tx,
      );
      return payment;
    });
  }

  /**
   * Subscription ended: cancels it, cancels the entitlements of cycles that start after the
   * cancellation and have not shipped (which releases their reserved copies) and records the
   * lost monthly revenue as an incident.
   */
  async recordCancellation(facts: CancellationFacts) {
    return this.prisma.$transaction(async (tx) => {
      const subscription = await tx.subscription.findUnique({
        where: { provider_externalId: { provider: facts.provider, externalId: facts.subscriptionExternalId } },
        include: { customer: { include: { market: true } }, planVersion: true },
      });
      // Canceled before any paid invoice: nothing of ours to cancel.
      if (!subscription) return { canceled: false, releasedEntitlements: 0 };

      await tx.subscription.update({
        where: { id: subscription.id },
        data: { status: 'CANCELED', canceledAt: facts.canceledAt, cancelCause: facts.causeCode },
      });

      const released = await tx.entitlement.updateMany({
        where: {
          source: 'SUBSCRIPTION',
          sourceId: subscription.id,
          status: { in: ['PENDING', 'RESERVED', 'BACKORDER'] },
          cycle: { startsAt: { gt: facts.canceledAt } },
        },
        data: { status: 'CANCELED' },
      });

      const monthlyValue = monthlyCents(subscription.planVersion.priceCents, subscription.planVersion.interval);

      await this.incidents.record(
        {
          marketId: subscription.customer.marketId,
          kind: 'CANCELLATION',
          refId: subscription.id,
          customerId: subscription.customerId,
          surfacedIn: 'COMMERCIAL',
          causeCode: facts.causeCode,
          costCents: monthlyValue,
          currency: subscription.customer.market.currency,
        },
        tx,
      );
      return { canceled: true, releasedEntitlements: released.count };
    });
  }

  private async planVersionFor(tx: Tx, provider: InvoiceFacts['provider'], priceExternalId: string) {
    const mapping = await tx.externalPrice.findUnique({
      where: { provider_externalId: { provider, externalId: priceExternalId } },
      include: { planVersion: { include: { plan: true } } },
    });
    if (!mapping) throw new UnknownPriceError(provider, priceExternalId);
    return mapping.planVersion;
  }

  /** Finds the customer by provider reference, then by email in the market; creates it otherwise. */
  private async upsertCustomer(tx: Tx, provider: InvoiceFacts['provider'], c: BillingCustomer, marketId: string) {
    const ref = await tx.customerRef.findUnique({
      where: { provider_externalId: { provider, externalId: c.externalId } },
    });
    if (ref) {
      if (c.shippingAddress) await recordAddress(tx, ref.customerId, c.shippingAddress);
      return ref.customerId;
    }

    const email = c.email.trim().toLowerCase();
    const customer =
      (await tx.customer.findUnique({ where: { marketId_email: { marketId, email } } })) ??
      (await tx.customer.create({ data: { marketId, email, name: c.name ?? email } }));

    await tx.customerRef.upsert({
      where: { customerId_provider: { customerId: customer.id, provider } },
      create: { customerId: customer.id, provider, externalId: c.externalId },
      update: { externalId: c.externalId },
    });
    if (c.shippingAddress) await recordAddress(tx, customer.id, c.shippingAddress);
    return customer.id;
  }
}
