import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingService } from '../src/billing/billing.service.ts';
import { PostalAddress } from '../src/customers/address.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { EntitlementsService } from '../src/entitlements/entitlements.service.ts';
import { FulfillmentService } from '../src/fulfillment/fulfillment.service.ts';
import { InventoryService } from '../src/inventory/inventory.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { ADMIN_KEY, createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let billing: BillingService;
let fulfillment: FulfillmentService;
let inventory: InventoryService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  billing = app.get(BillingService);
  fulfillment = app.get(FulfillmentService);
  inventory = app.get(InventoryService);
});
afterAll(() => app.close());

beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  for (const [price, plan] of [
    ['price_m', 'agora-us-month'],
    ['price_y', 'agora-us-year'],
  ]) {
    const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: plan }, version: 1 } });
    await prisma.externalPrice.create({ data: { provider: 'STRIPE', externalId: price, planVersionId: v.id } });
  }
});

const ADDRESS: PostalAddress = {
  line1: '12 Elm St',
  line2: null,
  city: 'Springfield',
  region: 'IL',
  postalCode: '62701',
  country: 'US',
};

let seq = 0;
/** Subscribes a customer through the real billing path (paid invoice). */
async function subscribe(o: { price: 'price_m' | 'price_y'; address?: PostalAddress | null; email?: string }) {
  seq++;
  const email = o.email ?? `reader${seq}@example.com`;
  const yearly = o.price === 'price_y';
  return billing.recordPaidInvoice({
    provider: 'STRIPE',
    invoiceExternalId: `in_${seq}`,
    subscriptionExternalId: `sub_${seq}`,
    priceExternalId: o.price,
    customer: { externalId: `cus_${seq}`, email, name: `Reader ${seq}`, shippingAddress: o.address === undefined ? ADDRESS : o.address },
    amountCents: yearly ? 29900 : 2900,
    currency: 'USD',
    periodStart: new Date('2027-01-15T00:00:00Z'),
    periodEnd: new Date(yearly ? '2028-01-15T00:00:00Z' : '2027-02-15T00:00:00Z'),
  });
}

const cycle = (n: number) =>
  prisma.cycle.findFirstOrThrow({ where: { number: n, club: { slug: 'agora' }, market: { code: 'US' } } });

describe('billing cycles', () => {
  it('a customer who signs up before the cycle starts and renews inside it gets a new cycle each payment', async () => {
    const facts = (n: number, start: string, end: string) => ({
      provider: 'STRIPE' as const,
      invoiceExternalId: `in_early_${n}`,
      subscriptionExternalId: 'sub_early',
      priceExternalId: 'price_m',
      customer: { externalId: 'cus_early', email: 'early@example.com', name: 'Early', shippingAddress: ADDRESS },
      amountCents: 2900,
      currency: 'USD',
      periodStart: new Date(start),
      periodEnd: new Date(end),
    });

    await billing.recordPaidInvoice(facts(1, '2026-12-20T00:00:00Z', '2027-01-20T00:00:00Z'));
    await billing.recordPaidInvoice(facts(2, '2027-01-20T00:00:00Z', '2027-02-20T00:00:00Z'));

    const cycles = (await prisma.entitlement.findMany({ include: { cycle: true } })).map((e) => e.cycle!.number).sort();
    expect(cycles).toEqual([1, 2]);
  });
});

describe('stock receipts', () => {
  it('serve backorders oldest first, and a still-short retry raises no second incident', async () => {
    for (let i = 0; i < 3; i++) await subscribe({ price: 'price_m' });
    const c1 = await cycle(1);
    const ents = await prisma.entitlement.findMany({ where: { cycleId: c1.id }, orderBy: { createdAt: 'asc' } });
    // Drain the title, then put the three entitlements back in the backorder queue.
    const { available } = await inventory.position(c1.titleId!);
    await prisma.entitlement.updateMany({ where: { cycleId: c1.id }, data: { status: 'PENDING' } });
    await prisma.inventoryMovement.create({ data: { titleId: c1.titleId!, qty: -(available + 3), reason: 'ADJUSTMENT' } });
    for (const e of ents) await app.get(EntitlementsService).reserve(e.id);
    expect(await prisma.incident.count({ where: { kind: 'OVERSELL' } })).toBe(3);

    const first = await fulfillment.receiveStock(c1.titleId!, 1);
    const second = await fulfillment.receiveStock(c1.titleId!, 1);

    expect(first).toEqual({ received: 1, served: 1, stillWaiting: 2 });
    expect(second).toEqual({ received: 1, served: 1, stillWaiting: 1 });
    const statuses = (await prisma.entitlement.findMany({ where: { id: { in: ents.map((e) => e.id) } } }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((e) => e.status);
    expect(statuses).toEqual(['RESERVED', 'RESERVED', 'BACKORDER']); // oldest served first
    expect(await prisma.incident.count({ where: { kind: 'OVERSELL' } })).toBe(3); // no duplicates
  });
});

describe('cycle opening', () => {
  it('announcing the title reserves the pending entitlements of that cycle', async () => {
    await subscribe({ price: 'price_y' });
    const c3 = await cycle(3);
    const title = await prisma.title.findUniqueOrThrow({ where: { sku: 'AGORA-004' } });
    expect(await prisma.entitlement.count({ where: { cycleId: c3.id, status: 'PENDING' } })).toBe(1);

    const results = await fulfillment.assignTitle(c3.id, title.id);

    expect(results.map((r) => r.outcome)).toEqual(['RESERVED']);
    expect(await prisma.entitlement.findFirstOrThrow({ where: { cycleId: c3.id } })).toMatchObject({ titleId: title.id, status: 'RESERVED' });
  });

  it('a new cycle is granted to active yearly subscribers only', async () => {
    await subscribe({ price: 'price_y' });
    await subscribe({ price: 'price_m' });
    const canceled = await subscribe({ price: 'price_y' });
    await prisma.subscription.update({ where: { id: canceled.subscriptionId }, data: { status: 'CANCELED' } });
    const c3 = await cycle(3);
    const c4 = await prisma.cycle.create({
      data: {
        clubId: c3.clubId,
        marketId: c3.marketId,
        number: 4,
        startsAt: new Date('2027-04-01T00:00:00Z'),
        endsAt: new Date('2027-04-30T23:59:59Z'),
        titleId: (await prisma.title.findUniqueOrThrow({ where: { sku: 'AGORA-001' } })).id,
      },
    });

    const first = await fulfillment.grantCycle(c4.id);
    const again = await fulfillment.grantCycle(c4.id);

    expect(first.granted).toBe(1);
    expect(first.reservations.map((r) => r.outcome)).toEqual(['RESERVED']);
    expect(again.granted).toBe(0);
  });
});

describe('batches', () => {
  it('packs one shipment per customer and blocks customers without a shippable address', async () => {
    await subscribe({ price: 'price_m' });
    await subscribe({ price: 'price_y' }); // gets cycle 1 too
    await subscribe({ price: 'price_m', address: { ...ADDRESS, region: null } }); // US address without state
    const c1 = await cycle(1);

    const res = await fulfillment.createBatch(c1.id);

    expect(res).toMatchObject({ shipments: 2, blocked: 1 });
    expect(await prisma.shipment.count()).toBe(2);
    const blocked = await prisma.incident.findFirstOrThrow({ where: { kind: 'FULFILLMENT_BLOCKED' } });
    expect(blocked).toMatchObject({ causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', originSector: 'REGISTRATION' });
  });

  it('a second batch run packs nothing new and does not repeat incidents', async () => {
    await subscribe({ price: 'price_m' });
    await subscribe({ price: 'price_m', address: null });
    const c1 = await cycle(1);
    await fulfillment.createBatch(c1.id);

    const second = await fulfillment.createBatch(c1.id);

    expect(second).toMatchObject({ batchId: null, shipments: 0 });
    expect(await prisma.shipment.count()).toBe(1);
    expect(await prisma.incident.count({ where: { kind: 'FULFILLMENT_BLOCKED' } })).toBe(1);
  });

  it('concurrent batch runs never pack the same entitlement twice', async () => {
    for (let i = 0; i < 5; i++) await subscribe({ price: 'price_m' });
    const c1 = await cycle(1);

    await Promise.all(Array.from({ length: 4 }, () => fulfillment.createBatch(c1.id)));

    expect(await prisma.shipmentItem.count()).toBe(5);
    expect(await prisma.batch.count()).toBe(1);
  });

  it('the package keeps the address it was packed with', async () => {
    await subscribe({ price: 'price_m', email: 'mover@example.com' });
    const c1 = await cycle(1);
    await fulfillment.createBatch(c1.id);
    await subscribe({ price: 'price_m', email: 'mover@example.com', address: { ...ADDRESS, line1: '99 New Rd' } });

    const shipment = await prisma.shipment.findFirstOrThrow();
    expect((shipment.addressSnapshot as { line1: string }).line1).toBe('12 Elm St');
  });
});

describe('dispatch', () => {
  async function closedBatch(customers = 2) {
    for (let i = 0; i < customers; i++) await subscribe({ price: 'price_m' });
    const c1 = await cycle(1);
    const { batchId } = await fulfillment.createBatch(c1.id);
    return { batchId: batchId!, titleId: c1.titleId! };
  }

  it('ships: tracking numbers, stock leaves the ledger, entitlements SHIPPED, availability unchanged', async () => {
    const { batchId, titleId } = await closedBatch(2);
    const before = await inventory.position(titleId);

    const res = await fulfillment.dispatchBatch(batchId, new Date('2027-01-20T00:00:00Z'));

    expect(res).toEqual({ dispatched: 2, late: false });
    const after = await inventory.position(titleId);
    expect(after.onHand).toBe(before.onHand - 2);
    expect(after.reserved).toBe(before.reserved - 2);
    expect(after.available).toBe(before.available);
    expect(await prisma.entitlement.count({ where: { status: 'SHIPPED' } })).toBe(2);
    const shipments = await prisma.shipment.findMany();
    expect(shipments.every((s) => s.status === 'IN_TRANSIT' && /^DP[0-9A-F]{10}$/.test(s.tracking ?? ''))).toBe(true);
  });

  it('dispatching twice moves stock only once', async () => {
    const { batchId } = await closedBatch(2);
    await fulfillment.dispatchBatch(batchId, new Date('2027-01-20T00:00:00Z'));

    const again = await fulfillment.dispatchBatch(batchId, new Date('2027-01-21T00:00:00Z'));

    expect(again).toMatchObject({ dispatched: 0, skipped: 'status DISPATCHED' });
    expect(await prisma.inventoryMovement.count({ where: { reason: 'SHIPPED' } })).toBe(2);
  });

  it('a batch dispatched after the cycle window raises a LATE_DISPATCH incident on LOGISTICS', async () => {
    const { batchId } = await closedBatch(1);

    const res = await fulfillment.dispatchBatch(batchId, new Date('2027-02-03T00:00:00Z'));

    expect(res.late).toBe(true);
    expect(await prisma.incident.findFirstOrThrow({ where: { kind: 'LATE_DISPATCH' } })).toMatchObject({
      causeCode: 'BATCH_LATE',
      originSector: 'LOGISTICS',
      refId: batchId,
    });
  });
});

describe('tracking and reships', () => {
  async function inTransit() {
    await subscribe({ price: 'price_m' });
    const c1 = await cycle(1);
    const { batchId } = await fulfillment.createBatch(c1.id);
    await fulfillment.dispatchBatch(batchId!, new Date('2027-01-20T00:00:00Z'));
    return { shipment: await prisma.shipment.findFirstOrThrow(), titleId: c1.titleId! };
  }

  it('DELIVERED closes the entitlement, and later updates are ignored', async () => {
    const { shipment } = await inTransit();

    await fulfillment.recordShipmentEvent(shipment.id, 'DELIVERED');
    const late = await fulfillment.recordShipmentEvent(shipment.id, 'LOST');

    expect(late).toEqual({ applied: false, status: 'DELIVERED' });
    expect((await prisma.entitlement.findFirstOrThrow()).status).toBe('DELIVERED');
  });

  it('RETURNED puts the book back in stock', async () => {
    const { shipment, titleId } = await inTransit();
    const before = (await inventory.position(titleId)).onHand;

    await fulfillment.recordShipmentEvent(shipment.id, 'RETURNED');

    expect((await inventory.position(titleId)).onHand).toBe(before + 1);
  });

  it('a reship sends a new package, uses a copy and charges the cost to where the cause originated', async () => {
    const { shipment, titleId } = await inTransit();
    await fulfillment.recordShipmentEvent(shipment.id, 'LOST');
    const before = (await inventory.position(titleId)).onHand;

    const lost = await fulfillment.reship(shipment.id, 'CARRIER_LOST');

    const replacement = await prisma.shipment.findUniqueOrThrow({ where: { id: lost.shipmentId } });
    expect(replacement).toMatchObject({ batchId: null, status: 'IN_TRANSIT' });
    expect((await inventory.position(titleId)).onHand).toBe(before - 1);
    expect(await prisma.incident.findFirstOrThrow({ where: { kind: 'RESHIP' } })).toMatchObject({
      causeCode: 'CARRIER_LOST',
      originSector: 'EXTERNAL',
      costCents: 1500,
      currency: 'USD',
    });
  });

  it('a reship caused by a bad address is charged to REGISTRATION', async () => {
    const { shipment } = await inTransit();

    await fulfillment.reship(shipment.id, 'ADDRESS_INVALID');

    expect((await prisma.incident.findFirstOrThrow({ where: { kind: 'RESHIP' } })).originSector).toBe('REGISTRATION');
  });

  it('a reship without stock fails with 409 and changes nothing', async () => {
    const { shipment, titleId } = await inTransit();
    const { available } = await inventory.position(titleId);
    await prisma.inventoryMovement.create({ data: { titleId, qty: -available, reason: 'ADJUSTMENT' } });

    await expect(fulfillment.reship(shipment.id, 'CARRIER_LOST')).rejects.toMatchObject({ status: 409 });
    expect(await prisma.shipment.count()).toBe(1);
    expect(await prisma.incident.count({ where: { kind: 'RESHIP' } })).toBe(0);
  });
});

describe('admin API and queue', () => {
  const admin = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/admin${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY, ...(init.headers ?? {}) },
    });

  async function waitForJob(jobId: string) {
    for (let i = 0; i < 100; i++) {
      const job = await (await admin(`/jobs/${jobId}`)).json();
      if (job.state === 'completed' || job.state === 'failed') return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  it('rejects requests without the admin key', async () => {
    const res = await fetch(`${baseUrl}/admin/cycles`);
    expect(res.status).toBe(401);
    const wrong = await fetch(`${baseUrl}/admin/cycles`, { headers: { 'x-admin-key': 'nope' } });
    expect(wrong.status).toBe(401);
  });

  it('batch and dispatch run through the queue end to end', async () => {
    await subscribe({ price: 'price_m' });
    await subscribe({ price: 'price_m' });
    const cycles = await (await admin('/cycles?club=agora&market=us')).json();
    expect(cycles).toHaveLength(3);
    const c1 = cycles[0];

    const batchJob = await waitForJob((await (await admin(`/cycles/${c1.id}/batches`, { method: 'POST' })).json()).jobId);
    expect(batchJob).toMatchObject({ state: 'completed', result: { shipments: 2, blocked: 0 } });

    const dispatchJob = await waitForJob(
      (await (await admin(`/batches/${batchJob.result.batchId}/dispatch`, { method: 'POST' })).json()).jobId,
    );
    expect(dispatchJob).toMatchObject({ state: 'completed', result: { dispatched: 2 } });

    const summary = await (await admin(`/cycles/${c1.id}`)).json();
    expect(summary).toMatchObject({ entitlements: { SHIPPED: 2 }, shipments: { IN_TRANSIT: 2 } });
  });

  it('validates carrier events', async () => {
    const res = await admin('/shipments/any/events', { method: 'POST', body: JSON.stringify({ status: 'TELEPORTED' }) });
    expect(res.status).toBe(400);
  });
});
