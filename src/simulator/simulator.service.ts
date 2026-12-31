import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { BillingService } from '../billing/billing.service.ts';
import { CancellationFacts, InvoiceFacts } from '../billing/billing.types.ts';
import { GuruService } from '../integrations/guru/guru.service.ts';
import { SAMPLE_MESSAGES } from '../support/support-content.ts';
import { guruCancellationDelivery, guruSubscriptionDelivery } from '../integrations/guru/guru.sample.ts';
import { PostalAddress, recordAddress } from '../customers/address.ts';
import { FulfillmentService } from '../fulfillment/fulfillment.service.ts';
import { BillingInterval, Channel, ContactReason, MarketCode, Provider } from '../generated/prisma/client.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { SupportService } from '../support/support.service.ts';
import { poisson, streamFor } from './random.ts';
import { clock } from '../common/clock.ts';

import { addDays, addMonths, DAY } from '../common/dates.ts';
import { CALENDAR, CalendarService } from '../fulfillment/calendar.service.ts';
import { INTERVAL_MONTHS } from '../common/plans.ts';

/**
 * SIMULATOR_ENABLED=false turns the simulator off for a deployment that receives real
 * provider events (the live environment): simulated days must never write into real data.
 */
export function simulatorEnabled() {
  return process.env.SIMULATOR_ENABLED !== 'false';
}

export const SIM_START = new Date('2026-12-20T00:00:00Z');
const SIM_PREFIX = 'sim_';

/** Billing provider of each market in the demo company. */
const PROVIDER: Record<MarketCode, Provider> = { US: 'STRIPE', BR: 'GURU' };
/** Longest a simulated ticket lives (answer + resolution + a reopen), with margin. */
const TICKET_LIFE_DAYS = 10;
/** How new members spread over the plans (one draw per signup). */
const OFFER_MIX: Record<'US' | 'BR', { share: number; interval: BillingInterval; tier: 'STANDARD' | 'PATRON' }[]> = {
  US: [
    { share: 0.55, interval: 'MONTH', tier: 'STANDARD' },
    { share: 0.25, interval: 'YEAR', tier: 'STANDARD' },
    { share: 0.07, interval: 'TWO_YEARS', tier: 'STANDARD' },
    { share: 0.05, interval: 'THREE_YEARS', tier: 'STANDARD' },
    { share: 0.08, interval: 'YEAR', tier: 'PATRON' },
  ],
  BR: [
    { share: 0.75, interval: 'MONTH', tier: 'STANDARD' },
    { share: 0.18, interval: 'YEAR', tier: 'STANDARD' },
    { share: 0.07, interval: 'YEAR', tier: 'PATRON' },
  ],
};

function pickOffer(market: 'US' | 'BR', roll: number) {
  let acc = 0;
  for (const o of OFFER_MIX[market]) {
    acc += o.share;
    if (roll < acc) return o;
  }
  return OFFER_MIX[market][0];
}

/** Price of a cycle's add-on (the extra book sold on top), per market. */
const ADD_ON_PRICE: Record<MarketCode, number> = { US: 1900, BR: 5990 };

/** Problems older than this that are still open are left alone: a real backlog. */
const INCIDENT_LIFE_DAYS = 21;
const hoursMs = (h: number) => h * 3600_000;

/**
 * What each owner writes when closing a problem in the simulation: the kind of corrective
 * step a real team would record. Domain-resolved problems (address, stock, charge) usually
 * close on their own first.
 */
const RESOLUTION_NOTES: Record<string, string[]> = {
  OVERSELL: ['Stock cap lowered for the next cycle', 'Purchase order raised with the supplier'],
  ADDRESS_INVALID: ['Customer confirmed the address by e-mail', 'Address completed from the order form'],
  BATCH_LATE: ['Packing moved one day earlier for this club', 'Extra packer booked for the next batch'],
  WRONG_ITEM: ['Picking list checked; label swap found and fixed', 'Second check added at packing'],
  PAYMENT_FAILED: ['Customer updated the card', 'Subscription paused at the customer\'s request'],
  WRONG_INFO: ['Reply macro corrected', 'Agent briefed on the cycle dates'],
  CARRIER_LOST: ['Claim filed with the carrier', 'Replacement shipped; claim filed'],
  CARRIER_DAMAGED: ['Damage claim filed with the carrier', 'Packaging changed to a padded mailer'],
  CUSTOMS: ['Documents sent to customs'],
  CUSTOMER_CHOICE: ['Cancellation reason reviewed', 'Win-back offer sent'],
  CANCEL_PRICE: ['Win-back offer with a discount sent', 'Price feedback added to the plan review'],
  CANCEL_CURATION: ['Curation feedback shared with the editors', 'Win-back offer sent'],
  CANCEL_BACKLOG: ['Offered the every-other-month plan', 'Pause option suggested'],
  CANCEL_DELIVERY: ['Delivery history reviewed with logistics', 'Apology and win-back offer sent'],
  CANCEL_LIFE_EVENT: ['Kind note sent; no follow-up'],
};
/** Helpdesk of each market. */
const HELPDESK: Record<MarketCode, Provider> = { US: 'REAMAZE', BR: 'AIRYS' };
const CHANNELS: Record<MarketCode, [Channel, number][]> = {
  US: [['EMAIL', 0.6], ['CHAT', 0.4]],
  BR: [['CHAT', 0.6], ['EMAIL', 0.25], ['INSTAGRAM', 0.15]], // no WhatsApp: support runs on web chat and e-mail
};
/** What customers write about when nothing in particular went wrong. */
const INQUIRY_REASONS: [ContactReason, number][] = [
  ['PRODUCT_QUESTION', 0.3],
  ['WHERE_IS_MY_ORDER', 0.25],
  ['ADDRESS_CHANGE', 0.15],
  ['CANCEL_REQUEST', 0.15],
  ['BILLING', 0.1],
  ['OTHER', 0.05],
];

/** Behavior knobs of the simulated business (per day unless noted). */
export const RATES = {
  signupsPerDay: { US: 1.2, BR: 0.8 } as Record<MarketCode, number>,
  addressMissingState: 0.07,
  addressNone: 0.04,
  monthlyCancel: 0.04, // per renewal
  paymentFailure: 0.06, // per renewal
  dunningRecovery: 0.5, // failed renewals that pay within 3 days
  lateDispatch: 0.08, // batches the warehouse dispatches after the cycle window
  lost: 0.03, // per package
  returned: 0.02, // per package (bad address)
  restockChance: 0.3, // per low-stock title per day
  addOnPurchase: 0.12, // members (not patrons) who buy the cycle's add-on
  addressFixed: 0.25, // per blocked customer per day, after support reaches out
  // Contacts: chance that a customer hit by a problem today writes in about it.
  contactAfterLoss: 0.7, // lost or returned package
  contactAfterLateBatch: 0.25, // per package of a batch that left after its cycle
  contactAfterOversell: 0.4,
  contactAfterBlocked: 0.3, // copy held back for a bad address
  contactAfterFailedCharge: 0.35,
  damagedOnDelivery: 0.012,
  wrongItemOnDelivery: 0.006,
  inquiriesPerActiveCustomer: 0.01, // per day, contacts with no problem behind them
  backlog: 0.4, // tickets that wait a day or two for the first answer (busy days)
  reopen: 0.08,
  incidentLeftOpen: 0.15, // problems the owner never gets to within their life: the backlog
};

export interface DayReport {
  day: number;
  date: string;
  signups: number;
  renewals: number;
  failedPayments: number;
  cancellations: number;
  batches: number;
  dispatched: number;
  delivered: number;
  reships: number;
  restocks: number;
  addressFixes: number;
  tickets: number;
  addOnSales: number;
}

/**
 * Runs a fictional but plausible business, one day at a time, through the same services the
 * real integrations use (billing facts, fulfillment). Deterministic for a given seed, so a run
 * can be tested and replayed. US customers bill through "STRIPE" and BR through "GURU" with
 * sim_ ids, which never collide with real provider ids.
 */
@Injectable()
export class SimulatorService {
  private readonly logger = new Logger(SimulatorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly fulfillment: FulfillmentService,
    private readonly inventory: InventoryService,
    private readonly support: SupportService,
    private readonly calendar: CalendarService,
    private readonly guru: GuruService,
  ) {}

  async state() {
    const s = await this.prisma.simulationState.findUnique({ where: { id: 1 } });
    if (!s) return null;
    return { seed: s.seed, startDate: s.startDate, day: s.day, simDate: addDays(s.startDate, s.day) };
  }

  /** Creates the simulation state (once) and the price mappings it bills through. */
  async init(seed = 42, startDate = SIM_START) {
    await this.ensureSimPrices();
    return this.prisma.simulationState.upsert({ where: { id: 1 }, create: { seed, startDate }, update: {} });
  }

  async run(days: number): Promise<DayReport[]> {
    if (!simulatorEnabled()) throw new ForbiddenException('the simulator is disabled in this environment');
    const state = await this.init();
    const reports: DayReport[] = [];
    for (let i = 0; i < days; i++) {
      const day = state.day + i;
      const today = addDays(state.startDate, day);
      // Everything recorded during this simulated day carries the simulated date.
      reports.push(await clock.runAt(today, () => this.simulateDay(state.seed, day, today)));
      await this.prisma.simulationState.update({ where: { id: 1 }, data: { day: day + 1 } });
    }
    return reports;
  }

  private async simulateDay(seed: number, day: number, today: Date): Promise<DayReport> {
    const r: DayReport = {
      day,
      date: today.toISOString().slice(0, 10),
      signups: 0,
      renewals: 0,
      failedPayments: 0,
      cancellations: 0,
      batches: 0,
      dispatched: 0,
      delivered: 0,
      reships: 0,
      restocks: 0,
      addressFixes: 0,
      tickets: 0,
      addOnSales: 0,
    };
    await this.planCycles(today);
    await this.signups(seed, day, today, r);
    await this.addressFixes(seed, day, r);
    await this.renewals(seed, today, r);
    await this.addOnSales(seed, today, r);
    await this.fulfill(seed, today, r);
    await this.carriers(seed, today, r);
    await this.contacts(seed, today, r);
    await this.restock(seed, day, today, r);
    await this.advanceIncidents(seed, today);
    this.logger.log(`day ${day} ${r.date}: ${JSON.stringify(r)}`);
    return r;
  }

  // ───────────── Catalog calendar ─────────────

  /**
   * The shared calendar, with the demo company's curation: each club's titles in SKU order,
   * one per cycle, announced when the cycle opens.
   */
  private async planCycles(today: Date) {
    const titlesByClub = new Map<string, { id: string }[]>();
    await this.calendar.run(today, async (cycle, club) => {
      if (!titlesByClub.has(club.id)) {
        titlesByClub.set(club.id, await this.prisma.title.findMany({ where: { sku: { startsWith: `${club.slug.toUpperCase()}-` } }, orderBy: { sku: 'asc' }, select: { id: true } }));
      }
      const titles = titlesByClub.get(club.id)!;
      return titles.length ? titles[cycle.number % titles.length].id : undefined;
    });

    // Commercial sets each cycle's add-on as it opens: the club's extras in turn.
    const opening = await this.prisma.cycle.findMany({
      where: { addOnTitleId: null, startsAt: { lte: addDays(today, CALENDAR.openDaysBefore) } },
      include: { club: true, market: true },
      orderBy: [{ club: { slug: 'asc' } }, { market: { code: 'asc' } }, { number: 'asc' }],
    });
    for (const c of opening) {
      const extras = await this.prisma.title.findMany({ where: { sku: { startsWith: `EX-${c.club.slug.toUpperCase()}-` } }, orderBy: { sku: 'asc' }, select: { id: true } });
      if (extras.length) await this.fulfillment.setAddOn(c.id, extras[(c.number - 1) % extras.length].id, ADD_ON_PRICE[c.market.code]);
    }
  }

  /**
   * Some members buy the cycle's add-on once they have the cycle (yearly members when it opens,
   * monthly ones when they renew), early enough for it to go in the box. Patrons have it included.
   * The decision is one draw per member and cycle, so checking it every day changes nothing.
   */
  private async addOnSales(seed: number, today: Date, r: DayReport) {
    const open = await this.prisma.cycle.findMany({
      where: { startsAt: { lte: today }, endsAt: { gte: addDays(today, 5) }, addOnTitleId: { not: null } },
      include: { club: true, market: true },
      orderBy: [{ club: { slug: 'asc' } }, { market: { code: 'asc' } }],
    });
    for (const cycle of open) {
      const members = await this.prisma.entitlement.findMany({
        where: { cycleId: cycle.id, source: 'SUBSCRIPTION', status: { not: 'CANCELED' } },
        include: { customer: true },
        orderBy: { seq: 'asc' },
      });
      const subs = await this.prisma.subscription.findMany({
        where: { id: { in: members.map((m) => m.sourceId) }, planVersion: { plan: { tier: 'STANDARD' } } },
        select: { id: true, externalId: true },
      });
      const bought = new Set(
        (await this.prisma.entitlement.findMany({ where: { cycleId: cycle.id, source: 'PURCHASE' }, select: { customerId: true } })).map((e) => e.customerId),
      );
      for (const m of members) {
        const sub = subs.find((s) => s.id === m.sourceId);
        if (!sub?.externalId?.startsWith(SIM_PREFIX) || bought.has(m.customerId)) continue;
        if (streamFor(seed, `addon:${sub.externalId}:${cycle.number}`)() >= RATES.addOnPurchase) continue;
        await this.billing.recordAddOnPurchase({
          provider: PROVIDER[cycle.market.code],
          externalId: `${SIM_PREFIX}addon_${sub.externalId}_${cycle.number}`,
          customerId: m.customerId,
          cycleId: cycle.id,
          amountCents: cycle.addOnPriceCents ?? ADD_ON_PRICE[cycle.market.code],
          currency: cycle.market.currency,
        });
        bought.add(m.customerId);
        r.addOnSales++;
      }
    }
  }

  // ───────────── Billing ─────────────

  private async signups(seed: number, day: number, today: Date, r: DayReport) {
    const plans = await this.prisma.planVersion.findMany({
      where: { priceCents: { gt: 0 } },
      include: { plan: { include: { market: true, club: true } } },
    });
    const clubs = [...new Set(plans.map((p) => p.plan.club.slug))].sort();
    for (const club of clubs) {
      for (const market of ['US', 'BR'] as const) {
        const rnd = streamFor(seed, `signup:${day}:${club}:${market}`);
        const n = poisson(rnd, RATES.signupsPerDay[market]);
        for (let i = 0; i < n; i++) {
          const pick = pickOffer(market, rnd());
          const version = plans.find(
            (p) => p.plan.club.slug === club && p.plan.market.code === market && p.interval === pick.interval && p.plan.tier === pick.tier,
          );
          if (!version) continue;
          const id = `${day}_${club}_${market}_${i}`.toLowerCase();
          await this.paid({
            provider: PROVIDER[market],
            invoiceExternalId: `${SIM_PREFIX}in_${id}_0`,
            subscriptionExternalId: `${SIM_PREFIX}sub_${id}`,
            priceExternalId: simPriceId(version.plan.name, version.version),
            customer: {
              externalId: `${SIM_PREFIX}cus_${id}`,
              email: `sim.${id}@example.com`,
              name: `Reader ${id}`,
              shippingAddress: this.address(rnd, market),
            },
            amountCents: version.priceCents,
            currency: version.plan.market.currency,
            periodStart: today,
            periodEnd: addMonths(today, INTERVAL_MONTHS[version.interval]),
          });
          r.signups++;
        }
      }
    }
  }

  // The US market bills straight into billing (Stripe's adapter is exercised by real test-mode
  // events on live); the BR market sends Guru deliveries through the Guru adapter.

  private async paid(facts: InvoiceFacts) {
    if (facts.provider !== 'GURU') return void (await this.billing.recordPaidInvoice(facts));
    await this.viaGuru(`paid_${facts.invoiceExternalId}`, guruSubscriptionDelivery(facts, 'active'));
  }

  private async failed(facts: InvoiceFacts) {
    if (facts.provider !== 'GURU') return void (await this.billing.recordFailedInvoice(facts));
    await this.viaGuru(`failed_${facts.invoiceExternalId}`, guruSubscriptionDelivery(facts, 'pastdue'));
  }

  private async cancel(c: CancellationFacts) {
    if (c.provider !== 'GURU') return void (await this.billing.recordCancellation(c));
    // A charge that never went through ends as "expired"; a member's reason arrives as the text
    // of the club's reason list, which the adapter matches to our causes.
    const reason = c.causeCode === 'PAYMENT_FAILED' || c.causeCode === 'CUSTOMER_CHOICE'
      ? null
      : (await this.prisma.cause.findUniqueOrThrow({ where: { code: c.causeCode } })).description;
    await this.viaGuru(`cancel_${c.subscriptionExternalId}`, guruCancellationDelivery(c.subscriptionExternalId, c.canceledAt, reason, c.causeCode === 'PAYMENT_FAILED'));
  }

  private async viaGuru(id: string, payload: unknown) {
    const res = await this.guru.deliver(`${SIM_PREFIX}gw_${id}`, payload);
    if (res.status === 'FAILED') throw new Error(`Guru delivery ${id} failed: ${res.error}`);
  }

  /** Due subscriptions renew, fail (then recover or churn within 3 days) or cancel. */
  private async renewals(seed: number, today: Date, r: DayReport) {
    const due = await this.prisma.subscription.findMany({
      where: { externalId: { startsWith: SIM_PREFIX }, status: { in: ['ACTIVE', 'PAST_DUE'] }, paidThrough: { lte: today } },
      include: { customer: { include: { refs: true, market: true } }, planVersion: { include: { plan: true } } },
      orderBy: { externalId: 'asc' },
    });
    for (const sub of due) {
      const period = sub.paidThrough!;
      const rnd = streamFor(seed, `renewal:${sub.externalId}:${period.toISOString()}`);
      const ref = sub.customer.refs.find((x) => x.provider === sub.provider)!;
      const months = INTERVAL_MONTHS[sub.planVersion.interval];
      const facts: InvoiceFacts = {
        provider: sub.provider!,
        invoiceExternalId: `${SIM_PREFIX}in_${sub.externalId}_${period.toISOString().slice(0, 10)}`,
        subscriptionExternalId: sub.externalId!,
        priceExternalId: simPriceId(sub.planVersion.plan.name, sub.planVersion.version),
        customer: { externalId: ref.externalId, email: sub.customer.email, name: sub.customer.name, shippingAddress: null },
        amountCents: sub.planVersion.priceCents,
        currency: sub.customer.market.currency,
        periodStart: period,
        periodEnd: addMonths(period, months),
      };

      if (sub.status === 'PAST_DUE') {
        if (today.getTime() - period.getTime() < 3 * DAY) continue; // dunning window
        // Own stream: reusing the renewal stream would replay the draw that caused the failure.
        if (streamFor(seed, `dunning:${sub.externalId}:${period.toISOString()}`)() < RATES.dunningRecovery) {
          await this.paid(facts);
          r.renewals++;
        } else {
          await this.cancel({ provider: sub.provider!, subscriptionExternalId: sub.externalId!, canceledAt: today, causeCode: 'PAYMENT_FAILED' });
          r.cancellations++;
        }
        continue;
      }

      const roll = rnd();
      if (roll < RATES.monthlyCancel) {
        const causeCode = await this.cancelReason(seed, sub.externalId!, sub.customerId, today);
        await this.cancel({ provider: sub.provider!, subscriptionExternalId: sub.externalId!, canceledAt: today, causeCode });
        r.cancellations++;
      } else if (roll < RATES.monthlyCancel + RATES.paymentFailure) {
        await this.failed(facts);
        r.failedPayments++;
      } else {
        await this.paid(facts);
        r.renewals++;
      }
    }
  }

  /** Support contacts customers blocked for a bad address; some reply with a valid one each day. */
  private async addressFixes(seed: number, day: number, r: DayReport) {
    const blocked = await this.prisma.customer.findMany({
      where: {
        entitlements: { some: { status: 'RESERVED', shipmentItems: { none: {} } } },
        addresses: { none: { valid: true } },
      },
      include: { market: true },
      orderBy: { email: 'asc' },
    });
    for (const c of blocked) {
      const rnd = streamFor(seed, `address-fix:${day}:${c.email}`);
      if (rnd() >= RATES.addressFixed) continue;
      await recordAddress(this.prisma, c.id, this.validAddress(rnd, c.market.code));
      r.addressFixes++;
    }
  }

  // ───────────── Warehouse & carrier ─────────────

  /**
   * The warehouse packs on day 2 of a cycle and again on days 15 and 25 for late reservations,
   * and dispatches the next day. Some batches slip past the cycle window.
   */
  private async fulfill(seed: number, today: Date, r: DayReport) {
    const open = await this.prisma.cycle.findMany({
      where: { startsAt: { lte: today }, endsAt: { gte: today } },
      orderBy: [{ club: { slug: 'asc' } }, { market: { code: 'asc' } }, { number: 'asc' }],
    });
    for (const cycle of open) {
      const dayOfCycle = Math.floor((today.getTime() - cycle.startsAt.getTime()) / DAY);
      if ([2, 15, 25].includes(dayOfCycle)) {
        const res = await this.fulfillment.createBatch(cycle.id, today);
        if (res.batchId) r.batches++;
      }
    }

    const closed = await this.prisma.batch.findMany({
      where: { status: 'CLOSED' },
      include: { cycle: { include: { club: true, market: true } } },
      orderBy: { closedAt: 'asc' },
    });
    for (const batch of closed) {
      const c = batch.cycle;
      const key = `${c.club.slug}:${c.market.code}:${c.number}:${batch.closedAt!.toISOString()}`;
      const late = streamFor(seed, `dispatch:${key}`)() < RATES.lateDispatch;
      const dueAt = late ? addDays(batch.cycle.endsAt, 3) : addDays(batch.closedAt!, 1);
      if (today < dueAt) continue;
      const res = await this.fulfillment.dispatchBatch(batch.id, today);
      r.dispatched += res.dispatched;
    }
  }

  /** Packages in transit for 4+ days are delivered, lost or returned; lost and returned ones are reshipped. */
  private async carriers(seed: number, today: Date, r: DayReport) {
    const moving = await this.prisma.shipment.findMany({
      where: { status: 'IN_TRANSIT', events: { some: { status: 'IN_TRANSIT', at: { lte: addDays(today, -4) } } } },
      include: { customer: { include: { market: true } }, events: { where: { status: 'IN_TRANSIT' }, take: 1 } },
      orderBy: [{ customer: { email: 'asc' } }, { createdAt: 'asc' }],
    });
    for (const s of moving) {
      const key = `${s.customer.email}:${s.batchId ? 'batch' : 'reship'}:${s.events[0].at.toISOString()}`;
      const roll = streamFor(seed, `carrier:${key}`)();
      if (roll < RATES.lost) {
        await this.fulfillment.recordShipmentEvent(s.id, 'LOST', today);
      } else if (roll < RATES.lost + RATES.returned) {
        await this.fulfillment.recordShipmentEvent(s.id, 'RETURNED', today);
        // The customer fixes the address after support reaches out.
        await recordAddress(this.prisma, s.customerId, this.validAddress(streamFor(seed, `fix:${key}`), s.customer.market.code));
      } else {
        await this.fulfillment.recordShipmentEvent(s.id, 'DELIVERED', today);
        r.delivered++;
      }
    }

    // Retry every lost or returned package that has no replacement yet (stock may be short).
    const toReplace = await this.prisma.shipment.findMany({
      where: { status: { in: ['LOST', 'RETURNED'] }, reshipsFrom: { none: {} } },
      orderBy: [{ customer: { email: 'asc' } }, { createdAt: 'asc' }],
    });
    for (const s of toReplace) {
      try {
        await this.fulfillment.reship(s.id, s.status === 'LOST' ? 'CARRIER_LOST' : 'ADDRESS_INVALID', today);
        r.reships++;
      } catch (e) {
        if ((e as { status?: number }).status !== 409) throw e; // 409 = no stock yet, retry tomorrow
      }
    }
  }

  // ───────────── Support ─────────────

  /**
   * Customers write in about what went wrong today (and some just have questions). Tickets go
   * through the same support service as real helpdesk webhooks, which classifies their cause.
   */
  private async contacts(seed: number, today: Date, r: DayReport) {
    const end = addDays(today, 1);
    const todayRange = { gte: today, lt: end };
    const wants = new Map<string, { customerId: string; email: string; market: MarketCode; reason: ContactReason }>();
    const consider = (key: string, chance: number, c: { id: string; email: string; market: { code: MarketCode } }, reason: ContactReason) => {
      const id = `${c.email}:${reason}`;
      if (wants.has(id)) return;
      if (streamFor(seed, `contact:${key}:${today.toISOString()}`)() < chance) {
        wants.set(id, { customerId: c.id, email: c.email, market: c.market.code, reason });
      }
    };
    const customerOf = { customer: { include: { market: true } } } as const;

    const losses = await this.prisma.shipmentEvent.findMany({
      where: { at: todayRange, status: { in: ['LOST', 'RETURNED'] } },
      include: { shipment: { include: customerOf } },
    });
    for (const e of losses) consider(`loss:${e.shipment.customer.email}`, RATES.contactAfterLoss, e.shipment.customer, 'WHERE_IS_MY_ORDER');

    const delivered = await this.prisma.shipmentEvent.findMany({
      where: { at: todayRange, status: 'DELIVERED' },
      include: { shipment: { include: customerOf } },
    });
    for (const e of delivered) {
      consider(`damaged:${e.shipment.customer.email}`, RATES.damagedOnDelivery, e.shipment.customer, 'DAMAGED');
      consider(`wrong:${e.shipment.customer.email}`, RATES.wrongItemOnDelivery, e.shipment.customer, 'WRONG_ITEM');
    }

    const lateBatches = await this.prisma.incident.findMany({ where: { kind: 'LATE_DISPATCH', at: todayRange } });
    for (const inc of lateBatches) {
      const shipments = await this.prisma.shipment.findMany({ where: { batchId: inc.refId }, include: customerOf });
      for (const s of shipments) consider(`late:${s.customer.email}`, RATES.contactAfterLateBatch, s.customer, 'WHERE_IS_MY_ORDER');
    }

    for (const [kind, chance] of [['OVERSELL', RATES.contactAfterOversell], ['FULFILLMENT_BLOCKED', RATES.contactAfterBlocked]] as const) {
      const incidents = await this.prisma.incident.findMany({ where: { kind, at: todayRange } });
      for (const inc of incidents) {
        const ent = await this.prisma.entitlement.findUnique({ where: { id: inc.refId }, include: customerOf });
        if (ent) consider(`${kind}:${ent.customer.email}`, chance, ent.customer, 'WHERE_IS_MY_ORDER');
      }
    }

    const failedCharges = await this.prisma.incident.findMany({ where: { kind: 'PAYMENT_FAILURE', at: todayRange } });
    for (const inc of failedCharges) {
      const payment = await this.prisma.payment.findUnique({ where: { id: inc.refId }, include: customerOf });
      if (payment) consider(`charge:${payment.customer.email}`, RATES.contactAfterFailedCharge, payment.customer, 'BILLING');
    }

    for (const market of ['BR', 'US'] as const) {
      const active = await this.prisma.customer.findMany({
        where: { market: { code: market }, subscriptions: { some: { status: 'ACTIVE' } } },
        include: { market: true },
        orderBy: { email: 'asc' },
      });
      const rnd = streamFor(seed, `inquiries:${market}:${today.toISOString()}`);
      const n = poisson(rnd, active.length * RATES.inquiriesPerActiveCustomer);
      for (let i = 0; i < n && active.length; i++) {
        const c = active[Math.floor(rnd() * active.length)];
        const reason = pick(rnd, INQUIRY_REASONS);
        const id = `${c.email}:${reason}`;
        if (!wants.has(id)) wants.set(id, { customerId: c.id, email: c.email, market, reason });
      }
    }

    // Sorted, so the run does not depend on query order.
    for (const [id, w] of [...wants.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const externalId = `${SIM_PREFIX}tk_${today.toISOString().slice(0, 10)}_${id}`.toLowerCase();
      const plan = this.ticketPlan(seed, externalId, today, w.market);
      await this.support.recordTicket({
        provider: HELPDESK[w.market],
        externalId,
        marketCode: w.market,
        customer: { externalId: `${SIM_PREFIX}hd_${w.email}`, email: w.email, name: null },
        channel: plan.channel,
        reason: w.reason,
        // Own stream: the wording does not change anything else in the run.
        lastMessage: SAMPLE_MESSAGES[w.reason][Math.floor(streamFor(seed, `message:${externalId}`)() * SAMPLE_MESSAGES[w.reason].length)],
        openedAt: plan.openedAt,
        status: 'OPEN',
        sourceUpdatedAt: plan.openedAt,
      });
      r.tickets++;
    }
    await this.advanceTickets(seed, today);
  }

  /**
   * A ticket's whole life, derived from its id: opened during the day, answered within hours,
   * resolved within a few days (waiting on the customer), sometimes reopened. Deterministic,
   * so it can be recomputed every simulated day instead of being stored.
   */
  private ticketPlan(seed: number, externalId: string, openDay: Date, market: MarketCode) {
    const rnd = streamFor(seed, `ticket:${externalId}`);
    const hours = (h: number) => h * 3600 * 1000;
    const openedAt = new Date(openDay.getTime() + hours(8 + Math.floor(rnd() * 12)));
    const channel = pick(rnd, CHANNELS[market]);
    // Busy days leave some tickets waiting; drawn from their own stream so the plan above does not move.
    const waits = streamFor(seed, `backlog:${externalId}`);
    const backlogHours = waits() < RATES.backlog ? 20 + waits() * 36 : 0;
    const respondedAt = new Date(openedAt.getTime() + hours(0.5 + rnd() * (market === 'US' ? 20 : 30) + backlogHours));
    const resolvedAt = new Date(respondedAt.getTime() + hours(4 + rnd() * 68));
    const snapshots: { status: 'OPEN' | 'PENDING' | 'RESOLVED'; at: Date }[] = [
      { status: 'OPEN', at: openedAt },
      { status: 'PENDING', at: respondedAt },
      { status: 'RESOLVED', at: resolvedAt },
    ];
    if (rnd() < RATES.reopen) {
      const reopenedAt = new Date(resolvedAt.getTime() + hours(6 + rnd() * 24));
      snapshots.push({ status: 'OPEN', at: reopenedAt }, { status: 'RESOLVED', at: new Date(reopenedAt.getTime() + hours(2 + rnd() * 22)) });
    }
    return { openedAt, channel, snapshots };
  }

  /**
   * Applies, for recent simulated tickets, every step of their plan that has happened by the
   * end of today. Steps already applied are older snapshots, which the support service ignores,
   * so this is safe to run every day. The support queue therefore holds real open tickets.
   */
  private async advanceTickets(seed: number, today: Date) {
    const endOfDay = addDays(today, 1);
    const tickets = await this.prisma.ticket.findMany({
      where: { externalId: { startsWith: `${SIM_PREFIX}tk_` }, openedAt: { gte: addDays(today, -TICKET_LIFE_DAYS) } },
      include: { market: true, customer: true },
      orderBy: { externalId: 'asc' },
    });
    for (const t of tickets) {
      const openDay = new Date(`${t.externalId.slice(`${SIM_PREFIX}tk_`.length, `${SIM_PREFIX}tk_`.length + 10)}T00:00:00Z`);
      const plan = this.ticketPlan(seed, t.externalId, openDay, t.market.code);
      for (const step of plan.snapshots) {
        if (step.at >= endOfDay || step.at <= t.sourceUpdatedAt) continue;
        await this.support.recordTicket({
          provider: t.provider,
          externalId: t.externalId,
          marketCode: t.market.code,
          customer: { externalId: null, email: t.customer?.email ?? null, name: null },
          channel: t.channel,
          reason: t.reason,
          openedAt: t.openedAt,
          status: step.status,
          sourceUpdatedAt: step.at,
        });
      }
    }
  }

  /**
   * Why a member leaves. Someone who had a package go wrong lately is far more likely to blame
   * delivery: that link is what the console should make visible. Own stream, so the rest of the
   * run does not change.
   */
  private async cancelReason(seed: number, subscriptionExternalId: string, customerId: string, today: Date) {
    const rnd = streamFor(seed, `cancel:${subscriptionExternalId}`);
    const hadDeliveryTrouble = await this.prisma.incident.count({
      where: { customerId, kind: { in: ['RESHIP', 'LATE_DISPATCH', 'FULFILLMENT_BLOCKED'] }, at: { gte: addDays(today, -60) } },
    });
    if (hadDeliveryTrouble && rnd() < 0.6) return 'CANCEL_DELIVERY';
    const roll = rnd();
    if (roll < 0.25) return 'CANCEL_PRICE';
    if (roll < 0.45) return 'CANCEL_BACKLOG';
    if (roll < 0.6) return 'CANCEL_CURATION';
    if (roll < 0.75) return 'CANCEL_LIFE_EVENT';
    if (roll < 0.85) return 'CANCEL_DELIVERY';
    return 'CUSTOMER_CHOICE';
  }

  /**
   * Each recent open problem gets a deterministic plan (keyed by its creation order): the owner
   * picks it up after some hours and resolves it some days later, or never within its life.
   * Steps due by the end of today are applied, so queues hold real recent work and resolution
   * times look like an operation's.
   */
  private async advanceIncidents(seed: number, today: Date) {
    const endOfDay = addDays(today, 1);
    const open = await this.prisma.incident.findMany({
      where: { status: { not: 'RESOLVED' }, at: { gte: addDays(today, -INCIDENT_LIFE_DAYS), lt: endOfDay } },
      orderBy: { seq: 'asc' },
    });
    for (const inc of open) {
      const rnd = streamFor(seed, `incident:${inc.seq}`);
      const startAt = new Date(inc.at.getTime() + hoursMs(4 + rnd() * 92));
      const never = rnd() < RATES.incidentLeftOpen;
      const untouched = never && rnd() < 0.5; // part of the backlog nobody has picked up
      const resolveAt = new Date(startAt.getTime() + hoursMs(12 + rnd() * 24 * 6));
      const notes = RESOLUTION_NOTES[inc.causeCode] ?? ['Root cause reviewed and handled'];
      const note = notes[Math.floor(rnd() * notes.length)];
      const team = `${inc.ownerSector.charAt(0)}${inc.ownerSector.slice(1).toLowerCase()} team (simulated)`;

      if (inc.status === 'OPEN' && !untouched && startAt < endOfDay) {
        await this.prisma.$transaction([
          this.prisma.incident.update({ where: { id: inc.id }, data: { status: 'IN_PROGRESS' } }),
          this.prisma.incidentAction.create({ data: { incidentId: inc.id, kind: 'START', actorName: team, at: startAt } }),
        ]);
      }
      // A blocked shipment or a backorder closes when the domain fixes it (address, restock).
      const closedByDomain = inc.kind === 'FULFILLMENT_BLOCKED' || inc.kind === 'OVERSELL';
      if (!never && !closedByDomain && resolveAt < endOfDay) {
        await this.prisma.$transaction([
          this.prisma.incident.update({ where: { id: inc.id }, data: { status: 'RESOLVED', resolvedAt: resolveAt } }),
          this.prisma.incidentAction.create({ data: { incidentId: inc.id, kind: 'RESOLVE', note, actorName: team, at: resolveAt } }),
        ]);
      }
    }
  }

  /** Suppliers refill low titles, but not every day: oversells happen in between. */
  private async restock(seed: number, day: number, today: Date, r: DayReport) {
    const titles = await this.prisma.title.findMany({ select: { id: true, sku: true }, orderBy: { sku: 'asc' } });
    for (const t of titles) {
      const { available } = await this.inventory.position(t.id);
      if (available >= 15) continue;
      if (streamFor(seed, `restock:${day}:${t.sku}`)() >= RATES.restockChance) continue;
      await this.fulfillment.receiveStock(t.id, 60, today, 'supplier delivery (simulated)');
      r.restocks++;
    }
  }

  // ───────────── Data helpers ─────────────

  private async ensureSimPrices() {
    const versions = await this.prisma.planVersion.findMany({ include: { plan: { include: { market: true } } } });
    for (const v of versions) {
      const provider = PROVIDER[v.plan.market.code];
      await this.prisma.externalPrice.upsert({
        where: { provider_externalId: { provider, externalId: simPriceId(v.plan.name, v.version) } },
        create: { provider, externalId: simPriceId(v.plan.name, v.version), planVersionId: v.id },
        update: {},
      });
    }
  }

  private address(rnd: () => number, market: MarketCode): PostalAddress | null {
    const roll = rnd();
    if (roll < RATES.addressNone) return null;
    const a = this.validAddress(rnd, market);
    if (roll < RATES.addressNone + RATES.addressMissingState) return { ...a, region: null, postalCode: market === 'BR' ? null : a.postalCode };
    return a;
  }

  private validAddress(rnd: () => number, market: MarketCode): PostalAddress {
    const n = 1 + Math.floor(rnd() * 9000);
    return market === 'US'
      ? { line1: `${n} Maple Ave`, line2: null, city: 'Springfield', region: 'IL', postalCode: '62701', country: 'US' }
      : { line1: `Rua das Flores, ${n}`, line2: null, city: 'Belo Horizonte', region: 'MG', postalCode: '30110-000', country: 'BR' };
  }
}

export const simPriceId = (planName: string, version: number) => `${SIM_PREFIX}price_${planName}-v${version}`;

/** Weighted choice from [value, weight] pairs whose weights add up to 1. */
function pick<T>(rnd: () => number, options: [T, number][]): T {
  let roll = rnd();
  for (const [value, weight] of options) {
    if ((roll -= weight) < 0) return value;
  }
  return options[options.length - 1][0];
}
