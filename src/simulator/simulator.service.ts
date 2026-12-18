import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { BillingService } from '../billing/billing.service.ts';
import { InvoiceFacts } from '../billing/billing.types.ts';
import { PostalAddress, recordAddress } from '../customers/address.ts';
import { FulfillmentService } from '../fulfillment/fulfillment.service.ts';
import { MarketCode, Provider } from '../generated/prisma/client.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { poisson, streamFor } from './random.ts';
import { clock } from '../common/clock.ts';

const DAY = 24 * 3600 * 1000;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
const addMonths = (d: Date, n: number) => {
  const r = new Date(d);
  r.setUTCMonth(r.getUTCMonth() + n);
  return r;
};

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

/** Behavior knobs of the simulated business (per day unless noted). */
export const RATES = {
  signupsPerDay: { US: 1.2, BR: 0.8 } as Record<MarketCode, number>,
  yearlyShare: 0.2, // of US signups
  addressMissingState: 0.07,
  addressNone: 0.04,
  monthlyCancel: 0.04, // per renewal
  paymentFailure: 0.06, // per renewal
  dunningRecovery: 0.5, // failed renewals that pay within 3 days
  lateDispatch: 0.08, // batches the warehouse dispatches after the cycle window
  lost: 0.03, // per package
  returned: 0.02, // per package (bad address)
  restockChance: 0.3, // per low-stock title per day
  addressFixed: 0.25, // per blocked customer per day, after support reaches out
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
    };
    await this.planCycles(today);
    await this.signups(seed, day, today, r);
    await this.addressFixes(seed, day, r);
    await this.renewals(seed, today, r);
    await this.fulfill(seed, today, r);
    await this.carriers(seed, today, r);
    await this.restock(seed, day, today, r);
    this.logger.log(`day ${day} ${r.date}: ${JSON.stringify(r)}`);
    return r;
  }

  // ───────────── Catalog calendar ─────────────

  /** Keeps two months of cycles ahead, announces titles 20 days before start and opens them. */
  private async planCycles(today: Date) {
    const clubs = await this.prisma.club.findMany({ orderBy: { slug: 'asc' } });
    const markets = await this.prisma.market.findMany({ orderBy: { code: 'asc' } });
    for (const club of clubs) {
      const titles = await this.prisma.title.findMany({ where: { sku: { startsWith: `${club.slug.toUpperCase()}-` } }, orderBy: { sku: 'asc' } });
      for (const market of markets) {
        let last = await this.prisma.cycle.findFirst({ where: { clubId: club.id, marketId: market.id }, orderBy: { number: 'desc' } });
        while (last && last.startsAt.getTime() - today.getTime() < 60 * DAY) {
          const startsAt = addMonths(last.startsAt, 1);
          last = await this.prisma.cycle.create({
            data: {
              clubId: club.id,
              marketId: market.id,
              number: last.number + 1,
              startsAt,
              endsAt: new Date(addMonths(startsAt, 1).getTime() - 1000),
            },
          });
        }
      }

      const upcoming = await this.prisma.cycle.findMany({
        where: { clubId: club.id, startsAt: { lte: addDays(today, 20) }, endsAt: { gte: today } },
        orderBy: [{ market: { code: 'asc' } }, { number: 'asc' }],
      });
      for (const cycle of upcoming) {
        if (!cycle.titleId && titles.length) {
          await this.fulfillment.assignTitle(cycle.id, titles[cycle.number % titles.length].id);
        }
        await this.fulfillment.grantCycle(cycle.id);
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
          const yearly = market === 'US' && rnd() < RATES.yearlyShare;
          const version = plans.find(
            (p) => p.plan.club.slug === club && p.plan.market.code === market && p.interval === (yearly ? 'YEAR' : 'MONTH'),
          );
          if (!version) continue;
          const id = `${day}_${club}_${market}_${i}`.toLowerCase();
          await this.billing.recordPaidInvoice({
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
            periodEnd: yearly ? addMonths(today, 12) : addMonths(today, 1),
          });
          r.signups++;
        }
      }
    }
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
      const months = sub.planVersion.interval === 'YEAR' ? 12 : 1;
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
          await this.billing.recordPaidInvoice(facts);
          r.renewals++;
        } else {
          await this.billing.recordCancellation({ provider: sub.provider!, subscriptionExternalId: sub.externalId!, canceledAt: today, causeCode: 'PAYMENT_FAILED' });
          r.cancellations++;
        }
        continue;
      }

      const roll = rnd();
      if (roll < RATES.monthlyCancel) {
        await this.billing.recordCancellation({ provider: sub.provider!, subscriptionExternalId: sub.externalId!, canceledAt: today, causeCode: 'CUSTOMER_CHOICE' });
        r.cancellations++;
      } else if (roll < RATES.monthlyCancel + RATES.paymentFailure) {
        await this.billing.recordFailedInvoice(facts);
        r.failedPayments++;
      } else {
        await this.billing.recordPaidInvoice(facts);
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

const simPriceId = (planName: string, version: number) => `${SIM_PREFIX}price_${planName}-v${version}`;
