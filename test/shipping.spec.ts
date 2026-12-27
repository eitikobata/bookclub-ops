import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { BillingService } from '../src/billing/billing.service.ts';
import { clock } from '../src/common/clock.ts';
import { PERSONAS, seedPersonas } from '../src/demo/personas.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { FulfillmentService } from '../src/fulfillment/fulfillment.service.ts';
import { MarketCode, Role, Sector } from '../src/generated/prisma/client.ts';
import { InventoryService } from '../src/inventory/inventory.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { simPriceId, SimulatorService } from '../src/simulator/simulator.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let auth: AuthService;
let billing: BillingService;
let fulfillment: FulfillmentService;
let inventory: InventoryService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  auth = app.get(AuthService);
  billing = app.get(BillingService);
  fulfillment = app.get(FulfillmentService);
  inventory = app.get(InventoryService);
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  await app.get(SimulatorService).init(1); // price mappings the invoices below bill through
});

const PASSWORD = 'correct horse battery staple';
const JAN5 = new Date('2027-01-05T12:00:00Z');

async function staff(email: string, role: Role, sector: Sector | null = null, markets: MarketCode[] = []) {
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role, sector, markets });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(PASSWORD), mustChangePassword: false } });
  return (await auth.login(email, PASSWORD)).token;
}
const call = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${baseUrl}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
const post = (path: string, body: unknown, token?: string) => call(path, token, { method: 'POST', body: JSON.stringify(body) });

/** Signs a reader up to agora (US) on the given plan, paid on Jan 5. */
async function signUp(id: string, plan: 'patron' | 'month' | 'year') {
  const version = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: `agora-us-${plan}` } }, include: { plan: true } });
  const end = new Date(JAN5);
  end.setUTCMonth(end.getUTCMonth() + (plan === 'month' ? 1 : 12));
  const res = await clock.runAt(JAN5, () =>
    billing.recordPaidInvoice({
      provider: 'STRIPE',
      invoiceExternalId: `in_${id}`,
      subscriptionExternalId: `sub_${id}`,
      priceExternalId: simPriceId(version.plan.name, version.version),
      customer: {
        externalId: `cus_${id}`,
        email: `${id}@example.com`,
        name: id,
        shippingAddress: { line1: '1 Maple Ave', line2: null, city: 'Springfield', region: 'IL', postalCode: '62701', country: 'US' },
      },
      amountCents: version.priceCents,
      currency: 'USD',
      periodStart: JAN5,
      periodEnd: end,
    }),
  );
  const customer = await prisma.customer.findFirstOrThrow({ where: { email: `${id}@example.com` } });
  return { ...res, customer, version };
}
const books = (customerId: string) =>
  prisma.entitlement.findMany({ where: { customerId }, include: { title: true, cycle: true }, orderBy: { seq: 'asc' } });
const cycle1 = () => prisma.cycle.findFirstOrThrow({ where: { number: 1, club: { slug: 'agora' }, market: { code: 'US' } } });

describe('patron plan', () => {
  it('comes with the released books as a pack and the cycle add-on; renewals do not repeat the pack', async () => {
    const { customer } = await signUp('pat', 'patron');
    const mine = await books(customer.id);
    const pack = mine.filter((b) => b.source === 'BONUS' && !b.cycleId).map((b) => b.title!.name);
    expect(pack).toEqual(['agora backlist 1', 'agora backlist 2', 'agora backlist 3']);
    const c1 = await cycle1();
    expect(mine.filter((b) => b.source === 'BONUS' && b.cycleId === c1.id).map((b) => b.title!.name)).toEqual(['agora extra 1']);
    expect(mine.filter((b) => b.source === 'SUBSCRIPTION')).toHaveLength(3); // the cycles that exist

    // renewal a year later: no second pack
    const sub = await prisma.subscription.findFirstOrThrow({ where: { customerId: customer.id } });
    await clock.runAt(new Date('2028-01-05T12:00:00Z'), () =>
      billing.recordPaidInvoice({
        provider: 'STRIPE', invoiceExternalId: 'in_pat_2', subscriptionExternalId: sub.externalId!, priceExternalId: simPriceId('agora-us-patron', 1),
        customer: { externalId: 'cus_pat', email: 'pat@example.com', name: 'pat', shippingAddress: null },
        amountCents: 59900, currency: 'USD', periodStart: new Date('2028-01-05T12:00:00Z'), periodEnd: new Date('2029-01-05T12:00:00Z'),
      }),
    );
    expect(await prisma.entitlement.count({ where: { customerId: customer.id, source: 'BONUS', cycleId: null } })).toBe(3);
  });

  it('an add-on set later reaches the patrons already in the cycle, not the others', async () => {
    const patron = await signUp('pat', 'patron');
    const member = await signUp('mem', 'year');
    const c2 = await prisma.cycle.findFirstOrThrow({ where: { number: 2, club: { slug: 'agora' }, market: { code: 'US' } } });
    const extra3 = await prisma.title.findUniqueOrThrow({ where: { sku: 'EX-AGORA-03' } });
    await prisma.entitlement.deleteMany({ where: { cycleId: c2.id, source: 'BONUS' } });
    const res = await fulfillment.setAddOn(c2.id, extra3.id, 1900);
    expect(res.granted).toBe(1);
    expect(await prisma.entitlement.count({ where: { cycleId: c2.id, source: 'BONUS', customerId: patron.customer.id, titleId: extra3.id } })).toBe(1);
    expect(await prisma.entitlement.count({ where: { cycleId: c2.id, source: 'BONUS', customerId: member.customer.id } })).toBe(0);
  });

  it('members buy the add-on as a one-off: a charge and a book that rides in the cycle box', async () => {
    const { customer } = await signUp('mem', 'month');
    const c1 = await cycle1();
    const res = await billing.recordAddOnPurchase({ provider: 'STRIPE', externalId: 'ch_addon', customerId: customer.id, cycleId: c1.id, amountCents: 1900, currency: 'USD' });
    expect(res.reservation).toMatchObject({ outcome: 'RESERVED' });
    await billing.recordAddOnPurchase({ provider: 'STRIPE', externalId: 'ch_addon', customerId: customer.id, cycleId: c1.id, amountCents: 1900, currency: 'USD' }); // replay
    expect(await prisma.payment.count({ where: { customerId: customer.id } })).toBe(2);

    const batch = await fulfillment.createBatch(c1.id, new Date('2027-01-06T00:00:00Z'));
    const box = await prisma.shipment.findFirstOrThrow({ where: { batchId: batch.batchId!, customerId: customer.id }, include: { items: { include: { entitlement: true } } } });
    expect(box.items.map((i) => i.entitlement.source).sort()).toEqual(['PURCHASE', 'SUBSCRIPTION']);

    const token = await staff('ana@example.com', 'STAFF', 'SUPPORT', ['US']);
    const payments = await (await call(`/customers/${customer.id}/payments`, token)).json();
    expect(payments.items.map((p: { what: string }) => p.what).sort()).toEqual(['One-off: agora extra 1', 'Subscription']);
    const owned = await (await call(`/customers/${customer.id}/books`, token)).json();
    expect(owned.find((b: { source: string }) => b.source === 'PURCHASE').why).toBe('Add-on bought for Agora: philosophy classics, cycle 1');
  });

  it('the box goes with what is in stock; a book out of stock waits without holding the rest', async () => {
    await signUp('first', 'patron'); // takes the only copy of backlist 2
    const { customer } = await signUp('second', 'patron');
    const short = (await books(customer.id)).find((b) => b.title?.name === 'agora backlist 2')!;
    expect(short.status).toBe('BACKORDER');

    const batch = await fulfillment.createBatch((await cycle1()).id, new Date('2027-01-06T00:00:00Z'));
    const box = await prisma.shipment.findFirstOrThrow({ where: { batchId: batch.batchId!, customerId: customer.id }, include: { items: { include: { entitlement: { include: { title: true } } } } } });
    expect(box.items.map((i) => i.entitlement.title!.name).sort()).toEqual(['agora backlist 1', 'agora backlist 3', 'agora extra 1', 'agora vol. 2']);
  });
});

describe('support shipping actions', () => {
  it('send what is owed now: only books with a copy set aside, once; the rest stays owed', async () => {
    const token = await staff('ana@example.com', 'STAFF', 'SUPPORT', ['US']);
    await signUp('first', 'patron');
    const { customer } = await signUp('second', 'patron');

    const opts = await (await call(`/customers/${customer.id}/shipping`, token)).json();
    const short = opts.owed.find((o: { title: string }) => o.title === 'agora backlist 2');
    expect(short).toMatchObject({ status: 'BACKORDER', canSendNow: false });
    const pack = opts.owed.filter((o: { title: string | null; canSendNow: boolean }) => o.title?.startsWith('agora backlist') && o.canSendNow);
    expect(pack).toHaveLength(2);

    expect((await post(`/customers/${customer.id}/shipments`, { entitlementIds: [short.id] }, token)).status).toBe(409);
    const res = await post(`/customers/${customer.id}/shipments`, { entitlementIds: pack.map((p: { id: string }) => p.id), note: 'patron pack, first part' }, token);
    expect(res.status).toBe(200);
    const sent = await res.json();
    expect(sent).toMatchObject({ applied: true, books: ['agora backlist 1', 'agora backlist 3'] });
    expect(sent.tracking).toMatch(/^DP/);
    const shipment = await prisma.shipment.findUniqueOrThrow({ where: { id: sent.shipmentId } });
    expect(shipment).toMatchObject({ origin: 'MANUAL', createdByName: 'ana', status: 'IN_TRANSIT', note: 'patron pack, first part' });
    expect((await post(`/customers/${customer.id}/shipments`, { entitlementIds: [pack[0].id] }, token)).status).toBe(409); // already sent

    // a copy arrives: the waiting book can go now
    const bl2 = await prisma.title.findUniqueOrThrow({ where: { sku: 'BL-AGORA-02' } });
    await fulfillment.receiveStock(bl2.id, 5);
    expect((await post(`/customers/${customer.id}/shipments`, { entitlementIds: [short.id] }, token)).status).toBe(200);
  });

  it('a courtesy copy needs a reason and a copy in stock', async () => {
    const token = await staff('ana@example.com', 'STAFF', 'SUPPORT', ['US']);
    const { customer } = await signUp('mem', 'month');
    const extra = await prisma.title.findUniqueOrThrow({ where: { sku: 'EX-AGORA-02' } });
    expect((await post(`/customers/${customer.id}/shipments`, { courtesyTitleIds: [extra.id] }, token)).status).toBe(400);
    const res = await post(`/customers/${customer.id}/shipments`, { courtesyTitleIds: [extra.id], note: 'sorry for the late box' }, token);
    expect(res.status).toBe(200);
    const ent = await prisma.entitlement.findFirstOrThrow({ where: { customerId: customer.id, titleId: extra.id } });
    expect(ent).toMatchObject({ source: 'BONUS', status: 'SHIPPED' });
    expect(ent.sourceId).toMatch(/^support:/);
    expect((await inventory.position(extra.id)).onHand).toBe(99);
  });

  it('send again: some books of a package, with the cost on the record, and never twice', async () => {
    const token = await staff('ana@example.com', 'STAFF', 'SUPPORT', ['US']);
    const { customer } = await signUp('pat', 'patron');
    const c1 = await cycle1();
    const batch = await fulfillment.createBatch(c1.id, new Date('2027-01-06T00:00:00Z'));
    const box = await prisma.shipment.findFirstOrThrow({ where: { batchId: batch.batchId!, customerId: customer.id }, include: { items: { include: { entitlement: { include: { title: true } } } } } });
    expect((await post(`/shipments/${box.id}/reship`, { causeCode: 'CARRIER_DAMAGED' }, token)).status).toBe(409); // not left yet
    await fulfillment.dispatchBatch(batch.batchId!, new Date('2027-01-07T00:00:00Z'));

    const damaged = box.items.find((i) => i.entitlement.title!.name === 'agora vol. 2')!;
    expect((await post(`/shipments/${box.id}/reship`, { causeCode: 'NOPE', entitlementIds: [damaged.entitlementId] }, token)).status).toBe(400);
    const res = await post(`/shipments/${box.id}/reship`, { causeCode: 'CARRIER_DAMAGED', entitlementIds: [damaged.entitlementId], note: 'cover torn' }, token);
    expect(res.status).toBe(200);
    const sent = await res.json();
    expect(sent.books).toEqual(['agora vol. 2']);
    const reship = await prisma.reship.findFirstOrThrow({ where: { originalShipmentId: box.id } });
    expect(reship).toMatchObject({ byName: 'ana', note: 'cover torn', causeCode: 'CARRIER_DAMAGED' });
    const incident = await prisma.incident.findFirstOrThrow({ where: { kind: 'RESHIP', refId: reship.id } });
    expect(incident.costCents).toBe(1500); // one book, not the whole box
    expect((await post(`/shipments/${box.id}/reship`, { causeCode: 'CARRIER_DAMAGED', entitlementIds: [damaged.entitlementId] }, token)).status).toBe(409);
  });

  it('swap: a loose book changes here, frees its copy for whoever waits; a packed one becomes an ask to logistics', async () => {
    const token = await staff('ana@example.com', 'STAFF', 'SUPPORT', ['US']);
    const { customer } = await signUp('pat', 'patron');
    const waiting = await signUp('late', 'year'); // vol. 3 (cycle 2) has 2 copies: pat and late take them
    const third = await signUp('third', 'year'); // ...and this one waits
    const vol3 = await prisma.title.findUniqueOrThrow({ where: { sku: 'AGORA-003' } });
    const thirdsVol3 = await prisma.entitlement.findFirstOrThrow({ where: { customerId: third.customer.id, titleId: vol3.id } });
    expect(thirdsVol3.status).toBe('BACKORDER');
    expect(waiting.reservations.length).toBeGreaterThan(0);

    const mineVol3 = await prisma.entitlement.findFirstOrThrow({ where: { customerId: customer.id, titleId: vol3.id } });
    const vol1 = await prisma.title.findUniqueOrThrow({ where: { sku: 'AGORA-001' } });
    expect((await post(`/books/${mineVol3.id}/swap`, { titleId: vol1.id }, token)).status).toBe(400); // reason required
    const res = await post(`/books/${mineVol3.id}/swap`, { titleId: vol1.id, reason: 'already owns vol. 3' }, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mode: 'SWAPPED', applied: true, servedWaiting: true });
    expect(await prisma.entitlement.findUniqueOrThrow({ where: { id: mineVol3.id } })).toMatchObject({ titleId: vol1.id, status: 'RESERVED' });
    expect(await prisma.entitlement.findUniqueOrThrow({ where: { id: thirdsVol3.id } })).toMatchObject({ status: 'RESERVED' });
    expect(await prisma.entitlementChange.findFirst({ where: { entitlementId: mineVol3.id } })).toMatchObject({ fromTitleId: vol3.id, toTitleId: vol1.id, byName: 'ana' });

    // packed in a closed batch, waiting for the carrier
    const c1 = await cycle1();
    await fulfillment.createBatch(c1.id, new Date('2027-01-06T00:00:00Z'));
    const packed = await prisma.entitlement.findFirstOrThrow({ where: { customerId: customer.id, cycleId: c1.id, source: 'SUBSCRIPTION' } });
    const asked = await post(`/books/${packed.id}/swap`, { titleId: vol1.id, reason: 'customer asked for vol. 1' }, token);
    expect(await asked.json()).toMatchObject({ mode: 'ASKED' });
    const handoff = await prisma.handoff.findFirstOrThrow({ where: { customerId: customer.id } });
    expect(handoff).toMatchObject({ toSector: 'LOGISTICS', fromSector: 'SUPPORT' });
    expect(handoff.ask).toContain('agora vol. 1');
  });

  it('only support, logistics and management act on packages, within their markets', async () => {
    const finance = await staff('fin@example.com', 'STAFF', 'FINANCE');
    const br = await staff('bia@example.com', 'STAFF', 'SUPPORT', ['BR']);
    const { customer } = await signUp('mem', 'month');
    const ent = await prisma.entitlement.findFirstOrThrow({ where: { customerId: customer.id } });
    expect((await post(`/customers/${customer.id}/shipments`, { entitlementIds: [ent.id] }, finance)).status).toBe(403);
    expect((await post(`/customers/${customer.id}/shipments`, { entitlementIds: [ent.id] }, br)).status).toBe(404);
  });

  it('a demo guest sees what would happen, and the data stays as it was', async () => {
    process.env.DEMO_PERSONAS = 'true';
    try {
      await seedPersonas(prisma);
      const persona = await prisma.user.findFirstOrThrow({ where: { email: PERSONAS.find((p) => p.name === 'Support (US)')!.email } });
      const { token } = await (await post('/auth/persona', { id: persona.id })).json();
      const { customer } = await signUp('mem', 'month');
      const ent = await prisma.entitlement.findFirstOrThrow({ where: { customerId: customer.id } });
      const res = await post(`/customers/${customer.id}/shipments`, { entitlementIds: [ent.id] }, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ applied: false, books: ['agora vol. 2'] });
      expect(await prisma.shipment.count()).toBe(0);
      expect((await prisma.entitlement.findUniqueOrThrow({ where: { id: ent.id } })).status).toBe('RESERVED');
    } finally {
      delete process.env.DEMO_PERSONAS;
    }
  });
});
