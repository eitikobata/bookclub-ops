import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDemo } from '../src/demo/seed-data.ts';
import { InventoryService } from '../src/inventory/inventory.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { SimulatorService } from '../src/simulator/simulator.service.ts';
import { CustomersService } from '../src/customers/customers.service.ts';
import { ADMIN_KEY, createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let sim: SimulatorService;
let inventory: InventoryService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  sim = app.get(SimulatorService);
  inventory = app.get(InventoryService);
});
afterAll(() => app.close());

async function fresh(seed: number) {
  await resetDb(prisma);
  await seedDemo(prisma);
  await sim.init(seed);
}

/** Counts that identify a run; two runs with the same seed must produce the same ones. */
async function fingerprint() {
  const [customers, subscriptions, payments, entitlements, shipments, incidents, movements] = await Promise.all([
    prisma.customer.count(),
    prisma.subscription.groupBy({ by: ['status'], _count: true, orderBy: { status: 'asc' } }),
    prisma.payment.groupBy({ by: ['status'], _count: true, orderBy: { status: 'asc' } }),
    prisma.entitlement.groupBy({ by: ['status'], _count: true, orderBy: { status: 'asc' } }),
    prisma.shipment.groupBy({ by: ['status'], _count: true, orderBy: { status: 'asc' } }),
    prisma.incident.groupBy({ by: ['kind', 'causeCode', 'status'], _count: true, orderBy: [{ kind: 'asc' }, { causeCode: 'asc' }, { status: 'asc' }] }),
    prisma.inventoryMovement.aggregate({ _sum: { qty: true }, _count: true }),
  ]);
  return { customers, subscriptions, payments, entitlements, shipments, incidents, movements };
}

describe('simulated operation: 75 days, seed 7', () => {
  beforeAll(async () => {
    await fresh(7);
    await sim.run(75);
  }, 120_000);

  it('produces every kind of operational problem the reports are about', async () => {
    const kinds = (await prisma.incident.groupBy({ by: ['kind'], _count: true })).map((k) => k.kind).sort();
    expect(kinds).toEqual(
      ['CANCELLATION', 'FULFILLMENT_BLOCKED', 'LATE_DISPATCH', 'OVERSELL', 'PAYMENT_FAILURE', 'RESHIP', 'TICKET'].sort(),
    );
  });

  it('stock on hand never goes negative for any title', async () => {
    const titles = await prisma.title.findMany({ select: { id: true, sku: true } });
    const negative = [];
    for (const t of titles) {
      const p = await inventory.position(t.id);
      if (p.onHand < 0) negative.push({ sku: t.sku, ...p });
    }
    expect(negative).toEqual([]);
  });

  it('no entitlement is packed in two batches', async () => {
    const rows = await prisma.$queryRaw<{ entitlementId: string; n: bigint }[]>`
      SELECT si."entitlementId", COUNT(*) AS n
      FROM "ShipmentItem" si JOIN "Shipment" s ON s.id = si."shipmentId"
      WHERE s."batchId" IS NOT NULL
      GROUP BY si."entitlementId" HAVING COUNT(*) > 1`;
    expect(rows).toEqual([]);
  });

  it('every shipped or delivered entitlement left in a package', async () => {
    const orphans = await prisma.entitlement.count({
      where: { status: { in: ['SHIPPED', 'DELIVERED'] }, shipmentItems: { none: {} } },
    });
    expect(orphans).toBe(0);
  });

  it('monthly subscribers get exactly one cycle per successful payment', async () => {
    const rows = await prisma.$queryRaw<{ externalId: string; paid: bigint; granted: bigint }[]>`
      SELECT s."externalId",
        (SELECT COUNT(*) FROM "Payment" p WHERE p."customerId" = s."customerId" AND p.status = 'SUCCEEDED'
          -- add-on purchases are one-off charges, not subscription invoices
          AND NOT EXISTS (SELECT 1 FROM "Entitlement" b WHERE b.source = 'PURCHASE' AND b."sourceId" = p.id)) AS paid,
        (SELECT COUNT(*) FROM "Entitlement" e WHERE e.source = 'SUBSCRIPTION' AND e."sourceId" = s.id) AS granted
      FROM "Subscription" s JOIN "PlanVersion" v ON v.id = s."planVersionId"
      WHERE v.interval = 'MONTH'`;
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.filter((r) => r.paid !== r.granted)).toEqual([]);
  });

  it('the Brazilian market bills through the Guru adapter: every BR payment arrived as a Guru delivery', async () => {
    const brPayments = await prisma.payment.count({ where: { provider: 'GURU', status: 'SUCCEEDED', customer: { market: { code: 'BR' } }, NOT: { externalId: { startsWith: 'sim_addon_' } } } });
    const deliveries = await prisma.inboundEvent.findMany({ where: { provider: 'GURU' }, select: { type: true, processedAt: true, error: true } });
    expect(brPayments).toBeGreaterThan(50);
    expect(deliveries.filter((d) => d.type === 'subscription.active').length).toBe(brPayments);
    expect(deliveries.some((d) => d.type === 'subscription.pastdue')).toBe(true);
    expect(deliveries.some((d) => d.type.startsWith('subscription.canceled') || d.type === 'subscription.expired')).toBe(true);
    expect(deliveries.filter((d) => !d.processedAt || d.error)).toEqual([]);
  });

  it('every incident is attributed to the origin sector of its cause', async () => {
    const wrong = await prisma.$queryRaw<{ id: string }[]>`
      SELECT i.id FROM "Incident" i JOIN "Cause" c ON c.code = i."causeCode"
      WHERE i."classifiedBy" = 'RULE' AND i."originSector" <> c."originSector"`;
    expect(wrong).toEqual([]);
  });

  it('customers write in through both helpdesks, with failures behind some contacts and none behind others', async () => {
    const byProvider = await prisma.ticket.groupBy({ by: ['provider'], _count: true, orderBy: { provider: 'asc' } });
    expect(byProvider.map((p) => p.provider).sort()).toEqual(['AIRYS', 'REAMAZE']);
    const withCause = await prisma.ticket.count({ where: { causeCode: { not: null } } });
    const inquiries = await prisma.ticket.count({ where: { causeCode: null } });
    expect(withCause).toBeGreaterThan(0);
    expect(inquiries).toBeGreaterThan(0);
  });

  it('a ticket has an incident exactly when it has a cause, surfaced in support, costed per handling round', async () => {
    const rows = await prisma.$queryRaw<{ id: string; problem: string }[]>`
      SELECT t.id, CASE
        WHEN t."causeCode" IS NULL AND COUNT(i.id) > 0 THEN 'incident without cause'
        WHEN t."causeCode" IS NOT NULL AND COUNT(i.id) <> 1 THEN 'not one incident'
        WHEN BOOL_OR(i."surfacedIn" <> 'SUPPORT' OR i."causeCode" <> t."causeCode") THEN 'wrong incident'
        WHEN BOOL_OR(i."costCents" <> (CASE WHEN i.currency = 'USD' THEN 500 ELSE 1200 END) * (1 + t."reopenedCount")) THEN 'wrong cost'
      END AS problem
      FROM "Ticket" t LEFT JOIN "Incident" i ON i.kind = 'TICKET' AND i."refId" = t.id
      GROUP BY t.id, t."causeCode", t."reopenedCount"`;
    expect(rows.filter((r) => r.problem)).toEqual([]);
  });

  it('tickets live over several days: old ones are resolved, recent ones fill the support queue', async () => {
    const state = await prisma.simulationState.findUniqueOrThrow({ where: { id: 1 } });
    const today = new Date(state.startDate.getTime() + state.day * 24 * 3600 * 1000);
    const old = new Date(today.getTime() - 10 * 24 * 3600 * 1000);

    expect(await prisma.ticket.count({ where: { openedAt: { lt: old }, status: { not: 'RESOLVED' } } })).toBe(0);
    expect(await prisma.ticket.count({ where: { status: { not: 'RESOLVED' } } })).toBeGreaterThan(0);

    const order = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM "Ticket"
      WHERE "firstResponseAt" < "openedAt" OR "resolvedAt" < "firstResponseAt"
         OR (status = 'RESOLVED' AND ("firstResponseAt" IS NULL OR "resolvedAt" IS NULL))`;
    expect(Number(order[0].n)).toBe(0);
  });

  it('problems are worked over later days: old ones mostly resolved, recent ones in the queues', async () => {
    const end = new Date(Math.max(...(await prisma.incident.findMany({ select: { at: true } })).map((i) => i.at.getTime())));
    const old = await prisma.incident.groupBy({ by: ['status'], where: { at: { lt: new Date(end.getTime() - 30 * 86_400_000) } }, _count: true });
    const recent = await prisma.incident.groupBy({ by: ['status'], where: { at: { gte: new Date(end.getTime() - 3 * 86_400_000) } }, _count: true });
    const share = (rows: { status: string; _count: number }[], status: string) =>
      (rows.find((r) => r.status === status)?._count ?? 0) / rows.reduce((n, r) => n + r._count, 0);
    expect(share(old, 'RESOLVED')).toBeGreaterThan(0.6);
    expect(share(recent, 'RESOLVED')).toBeLessThan(0.5);

    // Every status change is on the timeline, by whoever made it.
    const resolved = await prisma.incident.findMany({ where: { status: 'RESOLVED' }, include: { actions: { orderBy: { at: 'asc' } } } });
    for (const i of resolved) {
      expect(i.resolvedAt).not.toBeNull();
      expect(i.actions.at(-1)).toMatchObject({ kind: 'RESOLVE', at: i.resolvedAt });
    }
    const inProgress = await prisma.incident.findMany({ where: { status: 'IN_PROGRESS' }, include: { actions: true } });
    expect(inProgress.length).toBeGreaterThan(0);
    for (const i of inProgress) expect(i.actions.map((a) => a.kind)).toEqual(['START']);
  });

  it('a blocked shipment or a backorder is closed by the fix itself, never by a note', async () => {
    const closed = await prisma.incidentAction.findMany({
      where: { kind: 'RESOLVE', incident: { kind: { in: ['FULFILLMENT_BLOCKED', 'OVERSELL'] } } },
      // (an address fix also closes other problems with that cause; those are checked elsewhere)
      include: { incident: true },
    });
    expect(new Set(closed.map((a) => a.incident.kind))).toEqual(new Set(['FULFILLMENT_BLOCKED', 'OVERSELL']));
    for (const a of closed) {
      expect(a.note).toBe(a.incident.kind === 'OVERSELL' ? 'Copy reserved after restock' : 'Valid address on file');
    }
  });

  it('a declined charge is settled when a later charge from the customer goes through', async () => {
    const settled = await prisma.incidentAction.count({ where: { kind: 'RESOLVE', note: 'A later charge went through', incident: { kind: 'PAYMENT_FAILURE' } } });
    expect(settled).toBeGreaterThan(0);
  });

  it('members spread over every term and the patron plan; prepaid terms get each cycle as it opens', async () => {
    const terms = await prisma.subscription.groupBy({ by: ['planVersionId'], _count: true });
    const versions = await prisma.planVersion.findMany({ where: { id: { in: terms.map((t) => t.planVersionId) } }, include: { plan: true } });
    const kinds = new Set(versions.map((v) => `${v.plan.tier}:${v.interval}`));
    expect(kinds).toEqual(new Set(['STANDARD:MONTH', 'STANDARD:YEAR', 'STANDARD:TWO_YEARS', 'STANDARD:THREE_YEARS', 'PATRON:YEAR']));
    const threeYears = await prisma.subscription.findFirstOrThrow({ where: { planVersion: { interval: 'THREE_YEARS' }, status: 'ACTIVE' } });
    expect(await prisma.entitlement.count({ where: { source: 'SUBSCRIPTION', sourceId: threeYears.id } })).toBeGreaterThan(0);
  });

  it("the customer page: a package's story from batch to door, books by where they came from, search by tracking", async () => {
    const customers = app.get(CustomersService);
    const admin = await prisma.user.create({ data: { email: 'a@example.com', name: 'A', role: 'ADMIN', passwordHash: 'x' } });
    const actor = { user: admin, sandbox: null };
    const delivered = await prisma.shipment.findFirstOrThrow({ where: { status: 'DELIVERED', batchId: { not: null } } });

    const packages = await customers.shipments(actor, delivered.customerId);
    const pkg = packages.find((p) => p.id === delivered.id)!;
    expect(pkg.kind).toBe('CYCLE');
    expect(pkg.steps.map((st) => st.what)).toEqual(expect.arrayContaining(['Batch opened', 'Batch closed for packing', 'Batch handed to the carrier', 'Label created', 'Delivered']));
    const times = pkg.steps.map((st) => st.at.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(pkg.steps.at(-1)!.what).toBe('Delivered');

    const books = await customers.books(actor, delivered.customerId);
    expect(books.some((b) => b.source === 'SUBSCRIPTION' && b.deliveredAt)).toBe(true);

    const found = await customers.search(actor, delivered.tracking!);
    expect(found.map((c) => c.id)).toEqual([delivered.customerId]);
  });

  it('each problem has an owner who can act, and the customer it belongs to', async () => {
    const all = await prisma.incident.findMany();
    for (const i of all) {
      expect(i.ownerSector).toBe(i.originSector === 'EXTERNAL' ? i.surfacedIn : i.originSector);
      expect(i.ownerSector).not.toBe('EXTERNAL');
      if (i.kind === 'LATE_DISPATCH') expect(i.customerId).toBeNull();
      else expect(i.customerId).not.toBeNull();
    }
  });

  it('canceled subscriptions keep no future undelivered entitlement', async () => {
    const leftovers = await prisma.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM "Entitlement" e
      JOIN "Subscription" s ON s.id = e."sourceId" AND e.source = 'SUBSCRIPTION'
      JOIN "Cycle" c ON c.id = e."cycleId"
      WHERE s.status = 'CANCELED' AND c."startsAt" > s."canceledAt"
        AND e.status IN ('PENDING', 'RESERVED', 'BACKORDER')`;
    expect(leftovers).toEqual([]);
  });
});

describe('determinism', () => {
  it('the same seed gives the same run, whether in one go or split in two', async () => {
    await fresh(11);
    await sim.run(30);
    const once = await fingerprint();

    await fresh(11);
    await sim.run(12);
    await sim.run(18);
    const split = await fingerprint();

    expect(split).toEqual(once);
    expect((await sim.state())?.day).toBe(30);
  }, 120_000);
});

describe('admin endpoints', () => {
  const admin = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/admin${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY } });

  it('runs simulated days through the queue and reports the simulated date', async () => {
    await resetDb(prisma);
    await seedDemo(prisma);

    const { jobId } = await (await admin('/simulator/run', { method: 'POST', body: JSON.stringify({ days: 3 }) })).json();
    let job;
    for (let i = 0; i < 100; i++) {
      job = await (await admin(`/jobs/${jobId}`)).json();
      if (job.state === 'completed' || job.state === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }

    expect(job).toMatchObject({ state: 'completed', result: { days: 3 } });
    expect(await (await admin('/simulator')).json()).toMatchObject({ day: 3, simDate: '2026-12-23T00:00:00.000Z' });
  });

  it('rejects an out-of-range number of days', async () => {
    const res = await admin('/simulator/run', { method: 'POST', body: JSON.stringify({ days: 1000 }) });
    expect(res.status).toBe(400);
  });

  it('refuses to simulate in an environment with the simulator disabled (live data)', async () => {
    await resetDb(prisma);
    await seedDemo(prisma);
    process.env.SIMULATOR_ENABLED = 'false';
    try {
      const res = await admin('/simulator/run', { method: 'POST', body: JSON.stringify({ days: 1 }) });
      expect(res.status).toBe(403);
      await expect(sim.run(1)).rejects.toThrow('disabled');
      expect(await (await admin('/simulator')).json()).toMatchObject({ enabled: false, started: false });
      expect(await prisma.customer.count()).toBe(0);
    } finally {
      delete process.env.SIMULATOR_ENABLED;
    }
  });
});
