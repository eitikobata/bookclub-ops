import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingService } from '../src/billing/billing.service.ts';
import { InvoiceFacts } from '../src/billing/billing.types.ts';
import { clock } from '../src/common/clock.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { InventoryService } from '../src/inventory/inventory.service.ts';
import { MetricsService } from '../src/metrics/metrics.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { SIM_START, SimulatorService } from '../src/simulator/simulator.service.ts';
import { ADMIN_KEY, createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let billing: BillingService;
let metrics: MetricsService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  billing = app.get(BillingService);
  metrics = app.get(MetricsService);
});
afterAll(() => app.close());

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const JAN = { from: d('2027-01-01'), to: d('2027-02-01') };

describe('business clock', () => {
  it('pins the time for one async flow only', async () => {
    const pinned = d('2027-03-10');
    let inside: Date | undefined;
    let outside: Date | undefined;

    await Promise.all([
      clock.runAt(pinned, async () => {
        await new Promise((r) => setTimeout(r, 20));
        inside = clock.now(); // still pinned after an await
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 10));
        outside = clock.now(); // runs while the other flow is pinned
      })(),
    ]);

    expect(inside!.toISOString()).toBe(pinned.toISOString());
    expect(Math.abs(outside!.getTime() - Date.now())).toBeLessThan(5000);
  });
});

describe('metrics on a hand-built month', () => {
  const ADDRESS = { line1: '1 Main St', line2: null, city: 'Springfield', region: 'IL', postalCode: '62701', country: 'US' };

  async function mapPrice(provider: 'STRIPE' | 'GURU', price: string, plan: string) {
    const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: plan }, version: 1 } });
    await prisma.externalPrice.create({ data: { provider, externalId: price, planVersionId: v.id } });
  }

  const facts = (o: Partial<InvoiceFacts> & { id: string; price: string; start: string; end: string; amount: number; provider?: 'STRIPE' | 'GURU'; currency?: string }): InvoiceFacts => ({
    provider: o.provider ?? 'STRIPE',
    invoiceExternalId: `in_${o.id}_${o.start}`,
    subscriptionExternalId: `sub_${o.id}`,
    priceExternalId: o.price,
    customer: { externalId: `cus_${o.id}`, email: `${o.id}@example.com`, name: o.id, shippingAddress: ADDRESS },
    amountCents: o.amount,
    currency: o.currency ?? 'USD',
    periodStart: d(o.start),
    periodEnd: d(o.end),
  });
  const at = <T>(day: string, fn: () => Promise<T>) => clock.runAt(d(day), fn);

  beforeEach(async () => {
    await resetDb(prisma);
    await seedDemo(prisma);
    await mapPrice('STRIPE', 'p_us_m', 'agora-us-month');
    await mapPrice('STRIPE', 'p_us_y', 'agora-us-year');
    await mapPrice('GURU', 'p_br_m', 'agora-br-month');

    // D: monthly since Dec 20; the Jan 20 renewal fails and the subscription is canceled on Jan 23.
    await at('2026-12-20', () => billing.recordPaidInvoice(facts({ id: 'd', price: 'p_us_m', start: '2026-12-20', end: '2027-01-20', amount: 2900 })));
    // A (monthly) and B (yearly) sign up in January.
    await at('2027-01-05', () => billing.recordPaidInvoice(facts({ id: 'a', price: 'p_us_m', start: '2027-01-05', end: '2027-02-05', amount: 2900 })));
    await at('2027-01-06', () => billing.recordPaidInvoice(facts({ id: 'b', price: 'p_us_y', start: '2027-01-06', end: '2028-01-06', amount: 29900 })));
    // The cycle-1 title runs out, then C subscribes in Brazil: oversell.
    const c1 = await prisma.cycle.findFirstOrThrow({ where: { number: 1, club: { slug: 'agora' }, market: { code: 'US' } } });
    const { available } = await app.get(InventoryService).position(c1.titleId!);
    await prisma.inventoryMovement.create({ data: { titleId: c1.titleId!, qty: -available, reason: 'ADJUSTMENT', at: d('2027-01-06') } });
    await at('2027-01-07', () =>
      billing.recordPaidInvoice(facts({ id: 'c', price: 'p_br_m', start: '2027-01-07', end: '2027-02-07', amount: 8990, provider: 'GURU', currency: 'BRL' })),
    );
    await at('2027-01-20', () => billing.recordFailedInvoice(facts({ id: 'd', price: 'p_us_m', start: '2027-01-20', end: '2027-02-20', amount: 2900 })));
    await at('2027-01-23', () =>
      billing.recordCancellation({ provider: 'STRIPE', subscriptionExternalId: 'sub_d', canceledAt: d('2027-01-23'), causeCode: 'PAYMENT_FAILED' }),
    );
  });

  it('revenue, MRR and churn per market', async () => {
    const m = await metrics.overview(JAN);

    expect(m.markets.US).toEqual({
      currency: 'USD',
      revenueCents: 2900 + 29900, // A and B; D paid in December
      mrrCents: 2900 + 2492, // A + B's 29900 / 12, rounded
      subscriptions: { activeAtStart: 1, activeAtEnd: 2, new: 2, canceled: 1, churnRate: 1 },
      charges: { succeeded: 2, failedAttempts: 1, failureRate: 0.3333 },
    });
    expect(m.markets.BR).toEqual({
      currency: 'BRL',
      revenueCents: 8990,
      mrrCents: 8990,
      subscriptions: { activeAtStart: 0, activeAtEnd: 1, new: 1, canceled: 0, churnRate: null },
      charges: { succeeded: 1, failedAttempts: 0, failureRate: 0 },
    });
  });

  it('cost by origin differs from cost by where it surfaced, and points where to act', async () => {
    const { incidents, focus } = await metrics.overview(JAN);

    expect(incidents.byOrigin).toEqual([
      { sector: 'FINANCE', count: 2, costUsdCents: 5800, costByCurrency: { USD: 5800 } }, // failed charge + churn it caused
      { sector: 'COMMERCIAL', count: 1, costUsdCents: 432, costByCurrency: { BRL: 2400 } }, // oversell, at the demo FX rate
    ]);
    expect(incidents.bySurfaced.map((s) => [s.sector, s.costUsdCents])).toEqual([
      ['COMMERCIAL', 2900], // the cancellation shows up as a commercial loss...
      ['FINANCE', 2900],
      ['LOGISTICS', 432], // ...and the oversell when the warehouse cannot pack
    ]);
    expect(incidents.totalUsdCents).toBe(6232);
    expect(focus).toEqual({ sector: 'FINANCE', costUsdCents: 5800, shareOfInternalCost: 0.9307, mainCause: 'PAYMENT_FAILED' });
  });

  it('only counts what happened inside the period', async () => {
    const dec = await metrics.overview({ from: d('2026-12-01'), to: d('2027-01-01') });

    expect(dec.markets.US).toMatchObject({ revenueCents: 2900, subscriptions: { new: 1, canceled: 0 } });
    expect(dec.incidents.totalUsdCents).toBe(0);
    expect(dec.focus).toBeNull();
  });
});

describe('metrics over a simulated operation', () => {
  beforeAll(async () => {
    await resetDb(prisma);
    await seedDemo(prisma);
    const sim = app.get(SimulatorService);
    await sim.init(3);
    await sim.run(60);
  }, 120_000);

  it('the defaults cover the 30 days before the simulated today', async () => {
    const m = await metrics.overview();
    expect(m.period).toEqual({ from: '2027-01-19T00:00:00.000Z', to: '2027-02-18T00:00:00.000Z' });
  });

  it('every business timestamp the simulator wrote is a simulated date', async () => {
    const before = { lt: SIM_START };
    expect(await prisma.incident.count({ where: { at: before } })).toBe(0);
    expect(await prisma.payment.count({ where: { at: before } })).toBe(0);
    expect(await prisma.entitlement.count({ where: { reservedAt: before } })).toBe(0);
  });

  it('subscriptions add up: active at end = active at start + new - canceled', async () => {
    const m = await metrics.overview(JAN);
    for (const market of ['US', 'BR'] as const) {
      const s = (m.markets[market] as { subscriptions: { activeAtStart: number; activeAtEnd: number; new: number; canceled: number } }).subscriptions;
      expect(s.activeAtEnd).toBe(s.activeAtStart + s.new - s.canceled);
      expect(s.new).toBeGreaterThan(0);
    }
  });

  it('incident totals reconcile with the incident table', async () => {
    const m = await metrics.overview(JAN);
    const rows = await prisma.incident.findMany({ where: { at: { gte: JAN.from, lt: JAN.to } } });

    const byOriginCount = m.incidents.byOrigin.reduce((s, r) => s + r.count, 0);
    const bySurfacedCount = m.incidents.bySurfaced.reduce((s, r) => s + r.count, 0);
    expect(byOriginCount).toBe(rows.length);
    expect(bySurfacedCount).toBe(rows.length);
    expect(m.incidents.totalUsdCents).toBe(m.incidents.byOrigin.reduce((s, r) => s + r.costUsdCents, 0));
    const raw = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.currency]: (acc[r.currency] ?? 0) + r.costCents }), {});
    const folded = m.incidents.byOrigin.reduce<Record<string, number>>((acc, r) => {
      for (const [cur, v] of Object.entries(r.costByCurrency)) acc[cur] = (acc[cur] ?? 0) + v;
      return acc;
    }, {});
    expect(folded).toEqual(raw);
  });

  it('support volume reconciles with the ticket table and is split by the sector that caused it', async () => {
    const m = await metrics.overview(JAN);
    const tickets = await prisma.ticket.findMany({ where: { openedAt: { gte: JAN.from, lt: JAN.to } }, include: { cause: true } });
    expect(m.support.opened).toBe(tickets.length);
    expect(m.support.opened).toBeGreaterThan(0);
    expect(m.support.causedBy.reduce((n, c) => n + c.count, 0)).toBe(tickets.length);
    expect(m.support.byReason.reduce((n, r) => n + r.count, 0)).toBe(tickets.length);

    const internal = tickets.filter((t) => t.cause && t.cause.originSector !== 'EXTERNAL').length;
    expect(m.support.shareCausedByInternalFailures).toBeCloseTo(internal / tickets.length, 3);
    expect(m.support.causedBy.find((c) => c.sector === 'NO_FAILURE')?.count).toBe(tickets.filter((t) => !t.causeCode).length);
    // Support receives the tickets, but none of them is caused by support in this simulation.
    expect(m.support.causedBy.find((c) => c.sector === 'SUPPORT')).toBeUndefined();
    expect(m.incidents.bySurfaced.find((s) => s.sector === 'SUPPORT')?.count).toBe(tickets.filter((t) => t.causeCode).length);

    for (const market of ['US', 'BR'] as const) {
      const s = m.support.byMarket[market];
      expect(s.opened).toBe(tickets.filter((t) => t.provider === (market === 'US' ? 'REAMAZE' : 'AIRYA')).length);
      expect(s.medianFirstResponseHours).toBeGreaterThan(0);
      expect(s.medianResolutionHours).toBeGreaterThan(s.medianFirstResponseHours!);
    }
  });

  it('serves the overview over HTTP and validates dates', async () => {
    const get = (q: string) => fetch(`${baseUrl}/admin/metrics${q}`, { headers: { 'x-admin-key': ADMIN_KEY } });

    const ok = await get('?from=2027-01-01&to=2027-02-01');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ period: { from: '2027-01-01T00:00:00.000Z' }, markets: { US: {}, BR: {} } });
    expect((await get('?from=2027-13-40')).status).toBe(400);
    expect((await get('?from=2027-02-01&to=2027-01-01')).status).toBe(400);
    expect((await fetch(`${baseUrl}/admin/metrics`)).status).toBe(401);
  });
});
