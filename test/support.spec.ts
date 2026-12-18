import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingService } from '../src/billing/billing.service.ts';
import { PostalAddress } from '../src/customers/address.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { FulfillmentService } from '../src/fulfillment/fulfillment.service.ts';
import { signStandardWebhook, verifyStandardWebhook } from '../src/integrations/standard-webhooks.ts';
import { reamazeSignature } from '../src/integrations/reamaze/reamaze-webhook.controller.ts';
import { ReamazeConversation } from '../src/integrations/reamaze/reamaze.mapper.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { SupportService } from '../src/support/support.service.ts';
import { TicketFacts } from '../src/support/support.types.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

const REAMAZE_SECRET = 'reamaze_test_secret';
const AIRYS_SECRET = 'whsec_' + Buffer.from('airys-test-key-0123456789').toString('base64');

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let billing: BillingService;
let fulfillment: FulfillmentService;
let support: SupportService;

beforeAll(async () => {
  process.env.REAMAZE_WEBHOOK_SECRET = REAMAZE_SECRET;
  process.env.AIRYS_WEBHOOK_SECRET = AIRYS_SECRET;
  ({ app, prisma, baseUrl } = await createTestApp());
  billing = app.get(BillingService);
  fulfillment = app.get(FulfillmentService);
  support = app.get(SupportService);
});
afterAll(() => app.close());

beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: 'agora-us-month' }, version: 1 } });
  await prisma.externalPrice.create({ data: { provider: 'STRIPE', externalId: 'price_m', planVersionId: v.id } });
});

const ADDRESS: PostalAddress = { line1: '12 Elm St', line2: null, city: 'Springfield', region: 'IL', postalCode: '62701', country: 'US' };
const JAN_15 = new Date('2027-01-15T00:00:00Z');
const at = (iso: string) => new Date(iso);

let seq = 0;
async function subscriber(o: { email: string; address?: PostalAddress | null }) {
  seq++;
  await billing.recordPaidInvoice({
    provider: 'STRIPE',
    invoiceExternalId: `in_${seq}`,
    subscriptionExternalId: `sub_${seq}`,
    priceExternalId: 'price_m',
    customer: { externalId: `cus_${seq}`, email: o.email, name: o.email, shippingAddress: o.address === undefined ? ADDRESS : o.address },
    amountCents: 2900,
    currency: 'USD',
    periodStart: JAN_15,
    periodEnd: at('2027-02-15T00:00:00Z'),
  });
  return prisma.customer.findFirstOrThrow({ where: { email: o.email } });
}

const january = () => prisma.cycle.findFirstOrThrow({ where: { number: 1, club: { slug: 'agora' }, market: { code: 'US' } } });

/** Packs and ships January for everyone subscribed so far; returns the customer's package. */
async function shipJanuary(customerId: string, dispatchAt = at('2027-01-20T00:00:00Z')) {
  const c = await january();
  const { batchId } = await fulfillment.createBatch(c.id, at('2027-01-18T00:00:00Z'));
  await fulfillment.dispatchBatch(batchId!, dispatchAt);
  return prisma.shipment.findFirstOrThrow({ where: { customerId } });
}

function facts(o: Partial<TicketFacts> & { externalId: string; email?: string }): TicketFacts {
  return {
    provider: 'REAMAZE',
    marketCode: 'US',
    customer: { externalId: null, email: o.email ?? null, name: null },
    channel: 'EMAIL',
    reason: 'WHERE_IS_MY_ORDER',
    status: 'OPEN',
    openedAt: at('2027-01-28T12:00:00Z'),
    sourceUpdatedAt: at('2027-01-28T12:00:00Z'),
    ...o,
  };
}

const ticketIncident = (ticketId: string) => prisma.incident.findFirst({ where: { kind: 'TICKET', refId: ticketId } });

describe('ticket classification', () => {
  it('a contact from someone who is not a customer is an inquiry: no customer link, no incident', async () => {
    const r = await support.recordTicket(facts({ externalId: 'c-1', email: 'prospect@example.com', reason: 'PRODUCT_QUESTION' }));
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: r.ticketId } });
    expect(ticket).toMatchObject({ customerId: null, causeCode: null, classifiedBy: 'RULE' });
    expect(await ticketIncident(r.ticketId)).toBeNull();
  });

  it('"where is my order" after the carrier lost the package is charged to the carrier, surfaced in support', async () => {
    const c = await subscriber({ email: 'lost@example.com' });
    const pkg = await shipJanuary(c.id);
    await fulfillment.recordShipmentEvent(pkg.id, 'LOST', at('2027-01-26T00:00:00Z'));

    const r = await support.recordTicket(facts({ externalId: 'c-2', email: 'Lost@Example.com ' }));
    const incident = await ticketIncident(r.ticketId);
    expect(incident).toMatchObject({ causeCode: 'CARRIER_LOST', originSector: 'EXTERNAL', surfacedIn: 'SUPPORT', costCents: 500, currency: 'USD' });
    expect(incident!.at).toEqual(at('2027-01-28T12:00:00Z'));
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: r.ticketId } })).customerId).toBe(c.id);
  });

  it('a lost package that was already reshipped still explains the contact', async () => {
    const c = await subscriber({ email: 'reshipped@example.com' });
    const pkg = await shipJanuary(c.id);
    await fulfillment.recordShipmentEvent(pkg.id, 'LOST', at('2027-01-26T00:00:00Z'));
    await fulfillment.reship(pkg.id, 'CARRIER_LOST', at('2027-01-26T00:00:00Z'));

    const r = await support.recordTicket(facts({ externalId: 'c-2b', email: c.email }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'CARRIER_LOST' });
  });

  it('"where is my order" after a package came back to sender is an address (registration) problem', async () => {
    const c = await subscriber({ email: 'returned@example.com' });
    const pkg = await shipJanuary(c.id);
    await fulfillment.recordShipmentEvent(pkg.id, 'RETURNED', at('2027-01-26T00:00:00Z'));

    const r = await support.recordTicket(facts({ externalId: 'c-2d', email: c.email }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'ADDRESS_INVALID', originSector: 'REGISTRATION' });
  });

  it('a loss older than two weeks no longer explains a new contact', async () => {
    const c = await subscriber({ email: 'oldloss@example.com' });
    const pkg = await shipJanuary(c.id);
    await fulfillment.recordShipmentEvent(pkg.id, 'LOST', at('2027-01-22T00:00:00Z'));

    const r = await support.recordTicket(facts({ externalId: 'c-2c', email: c.email, openedAt: at('2027-02-10T00:00:00Z'), sourceUpdatedAt: at('2027-02-10T00:00:00Z') }));
    expect(r).toMatchObject({ causeCode: null });
  });

  it('"where is my order" while the customer waits for an out-of-stock copy is an oversell (commercial)', async () => {
    const c = await subscriber({ email: 'backorder@example.com' });
    await prisma.entitlement.updateMany({ where: { customerId: c.id }, data: { status: 'BACKORDER' } });

    const r = await support.recordTicket(facts({ externalId: 'c-3', email: c.email }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'OVERSELL', originSector: 'COMMERCIAL' });
  });

  it('"where is my order" for a copy held back by an invalid address is a registration problem', async () => {
    const c = await subscriber({ email: 'noaddress@example.com', address: null });
    expect(await prisma.entitlement.count({ where: { customerId: c.id, status: 'RESERVED' } })).toBe(1);

    const r = await support.recordTicket(facts({ externalId: 'c-4', email: c.email }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'ADDRESS_INVALID', originSector: 'REGISTRATION' });
  });

  it('"where is my order" for a package in a batch that left after the cycle ended is a late batch (logistics)', async () => {
    const c = await subscriber({ email: 'late@example.com' });
    await shipJanuary(c.id, at('2027-02-03T00:00:00Z'));

    const r = await support.recordTicket(facts({ externalId: 'c-5', email: c.email, openedAt: at('2027-02-04T00:00:00Z'), sourceUpdatedAt: at('2027-02-04T00:00:00Z') }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'BATCH_LATE', originSector: 'LOGISTICS' });
  });

  it('"where is my order" for a package on time and in transit is just a question', async () => {
    const c = await subscriber({ email: 'ontime@example.com' });
    await shipJanuary(c.id);

    const r = await support.recordTicket(facts({ externalId: 'c-6', email: c.email }));
    expect(r).toMatchObject({ causeCode: null });
    expect(await ticketIncident(r.ticketId)).toBeNull();
  });

  it('a billing contact is a finance problem only when a charge failed in the last 30 days', async () => {
    const c = await subscriber({ email: 'billing@example.com' });
    const plain = await support.recordTicket(facts({ externalId: 'c-7', email: c.email, reason: 'BILLING' }));
    expect(plain).toMatchObject({ causeCode: null });

    await prisma.payment.create({
      data: { customerId: c.id, provider: 'STRIPE', externalId: 'in_failed', kind: 'CHARGE', amountCents: 2900, currency: 'USD', status: 'FAILED', at: at('2027-01-20T00:00:00Z') },
    });
    const failed = await support.recordTicket(facts({ externalId: 'c-8', email: c.email, reason: 'BILLING' }));
    expect(await ticketIncident(failed.ticketId)).toMatchObject({ causeCode: 'PAYMENT_FAILED', originSector: 'FINANCE' });
  });
});

describe('ticket lifecycle', () => {
  it('a reason tagged after the first reply classifies the ticket then', async () => {
    const c = await subscriber({ email: 'tagged@example.com' });
    await prisma.entitlement.updateMany({ where: { customerId: c.id }, data: { status: 'BACKORDER' } });

    const first = await support.recordTicket(facts({ externalId: 'c-9', email: c.email, reason: 'OTHER' }));
    expect(await ticketIncident(first.ticketId)).toBeNull();

    await support.recordTicket(facts({ externalId: 'c-9', email: c.email, reason: 'WHERE_IS_MY_ORDER', status: 'PENDING', sourceUpdatedAt: at('2027-01-28T14:00:00Z') }));
    expect(await ticketIncident(first.ticketId)).toMatchObject({ causeCode: 'OVERSELL', classifiedBy: 'RULE' });
  });

  it("an agent's cause tag overrides the rule, sticks, and 'none' removes the cost", async () => {
    const c = await subscriber({ email: 'override@example.com' });
    const r = await support.recordTicket(facts({ externalId: 'c-10', email: c.email, reason: 'OTHER', causeOverride: 'wrong_item' }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'WRONG_ITEM', originSector: 'LOGISTICS', classifiedBy: 'HUMAN' });

    // A later reason change does not undo what the agent decided.
    await support.recordTicket(facts({ externalId: 'c-10', email: c.email, reason: 'BILLING', sourceUpdatedAt: at('2027-01-28T13:00:00Z') }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'WRONG_ITEM', classifiedBy: 'HUMAN' });

    await support.recordTicket(facts({ externalId: 'c-10', email: c.email, causeOverride: 'none', sourceUpdatedAt: at('2027-01-28T14:00:00Z') }));
    expect(await ticketIncident(r.ticketId)).toBeNull();
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: r.ticketId } })).toMatchObject({ causeCode: null, classifiedBy: 'HUMAN' });
  });

  it('an unknown cause tag is ignored and the rule decides', async () => {
    const r = await support.recordTicket(facts({ externalId: 'c-11', reason: 'DAMAGED', causeOverride: 'gremlins' }));
    expect(await ticketIncident(r.ticketId)).toMatchObject({ causeCode: 'CARRIER_DAMAGED', classifiedBy: 'RULE' });
  });

  it('an older snapshot delivered late changes nothing', async () => {
    await support.recordTicket(facts({ externalId: 'c-12', status: 'RESOLVED', sourceUpdatedAt: at('2027-01-29T00:00:00Z') }));
    const r = await support.recordTicket(facts({ externalId: 'c-12', status: 'OPEN', sourceUpdatedAt: at('2027-01-28T18:00:00Z') }));
    expect(r.status).toBe('STALE');
    expect(await prisma.ticket.findFirstOrThrow({ where: { externalId: 'c-12' } })).toMatchObject({ status: 'RESOLVED', reopenedCount: 0 });
  });

  it('first response is kept, a reopen is counted and costs another handling round', async () => {
    const id = 'c-13';
    await support.recordTicket(facts({ externalId: id, reason: 'DAMAGED' }));
    await support.recordTicket(facts({ externalId: id, reason: 'DAMAGED', status: 'PENDING', sourceUpdatedAt: at('2027-01-28T15:00:00Z') }));
    await support.recordTicket(facts({ externalId: id, reason: 'DAMAGED', status: 'RESOLVED', sourceUpdatedAt: at('2027-01-29T10:00:00Z') }));
    await support.recordTicket(facts({ externalId: id, reason: 'DAMAGED', status: 'OPEN', sourceUpdatedAt: at('2027-01-30T09:00:00Z') }));
    // Reopened: it is not resolved anymore.
    expect(await prisma.ticket.findFirstOrThrow({ where: { externalId: id } })).toMatchObject({ status: 'OPEN', resolvedAt: null, reopenedCount: 1 });
    await support.recordTicket(facts({ externalId: id, reason: 'DAMAGED', status: 'RESOLVED', sourceUpdatedAt: at('2027-01-30T11:00:00Z') }));

    const t = await prisma.ticket.findFirstOrThrow({ where: { externalId: id } });
    expect(t).toMatchObject({
      status: 'RESOLVED',
      reopenedCount: 1,
      firstResponseAt: at('2027-01-28T15:00:00Z'),
      resolvedAt: at('2027-01-30T11:00:00Z'),
    });
    expect(await ticketIncident(t.id)).toMatchObject({ costCents: 1000 });
  });
});

describe('Re:amaze webhook', () => {
  const conversation = (o: Partial<ReamazeConversation> = {}): ReamazeConversation => ({
    slug: 'where-is-my-book-abc123',
    subject: 'Where is my book?',
    status: 0,
    created_at: '2027-01-28T12:00:00.000Z',
    updated_at: '2027-01-28T12:00:00.000Z',
    tag_list: [],
    category: { slug: 'support', name: 'Support' },
    author: { id: 991, email: 'webhook@example.com', name: 'Webhook Reader' },
    ...o,
  });
  const post = (body: unknown, signature?: string) => {
    const raw = JSON.stringify(body);
    return fetch(`${baseUrl}/webhooks/reamaze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-reamaze-hmac-sha256': signature ?? reamazeSignature(Buffer.from(raw), REAMAZE_SECRET) },
      body: raw,
    });
  };

  it('rejects a request whose signature does not match the body', async () => {
    const res = await post(conversation(), reamazeSignature(Buffer.from('other body'), REAMAZE_SECRET));
    expect(res.status).toBe(401);
    expect(await prisma.inboundEvent.count()).toBe(0);
  });

  it('turns conversation snapshots into one ticket, links the customer and dedupes redeliveries', async () => {
    const c = await subscriber({ email: 'webhook@example.com' });
    const pkg = await shipJanuary(c.id);
    await fulfillment.recordShipmentEvent(pkg.id, 'LOST', at('2027-01-26T00:00:00Z'));

    const first = await post(conversation());
    expect(await first.json()).toEqual({ received: true, status: 'PROCESSED' });
    expect(await (await post(conversation())).json()).toEqual({ received: true, status: 'DUPLICATE' });

    // The agent answers, tags the reason and the conversation is wrapped this time.
    const tagged = { conversation: conversation({ status: 1, tag_list: ['WISMO'], updated_at: '2027-01-28T13:30:00.000Z' }) };
    expect((await post(tagged)).status).toBe(200);

    const ticket = await prisma.ticket.findFirstOrThrow({ where: { provider: 'REAMAZE', externalId: 'where-is-my-book-abc123' } });
    expect(ticket).toMatchObject({ customerId: c.id, reason: 'WHERE_IS_MY_ORDER', status: 'PENDING', causeCode: 'CARRIER_LOST', firstResponseAt: at('2027-01-28T13:30:00Z') });
    expect(await prisma.customerRef.findFirst({ where: { provider: 'REAMAZE', externalId: '991' } })).toMatchObject({ customerId: c.id });
    expect(await prisma.ticket.count()).toBe(1);
  });

  it('reads an agent cause tag and ignores spam', async () => {
    await post(conversation({ slug: 'tagged', tag_list: ['damaged', 'cause:wrong_item'] }));
    expect(await prisma.ticket.findFirstOrThrow({ where: { externalId: 'tagged' } })).toMatchObject({ reason: 'DAMAGED', causeCode: 'WRONG_ITEM', classifiedBy: 'HUMAN' });

    const spam = await post(conversation({ slug: 'spam', status: 3 }));
    expect(await spam.json()).toEqual({ received: true, status: 'PROCESSED' });
    expect(await prisma.ticket.count({ where: { externalId: 'spam' } })).toBe(0);
  });

  it('answers 503 when the secret is not configured', async () => {
    delete process.env.REAMAZE_WEBHOOK_SECRET;
    try {
      expect((await post(conversation())).status).toBe(503);
    } finally {
      process.env.REAMAZE_WEBHOOK_SECRET = REAMAZE_SECRET;
    }
  });
});

describe('Standard Webhooks signatures', () => {
  const body = Buffer.from('{"a":1}');
  const now = 1_800_000_000_000;
  const ts = now / 1000;

  it('accepts the signature among several (secret rotation) and rejects a tampered body', () => {
    const good = signStandardWebhook(AIRYS_SECRET, 'msg_1', ts, body);
    const headers = { id: 'msg_1', timestamp: String(ts), signature: `v1,b2xkLXNpZ25hdHVyZQ== ${good}` };
    expect(() => verifyStandardWebhook(AIRYS_SECRET, headers, body, now)).not.toThrow();
    expect(() => verifyStandardWebhook(AIRYS_SECRET, headers, Buffer.from('{"a":2}'), now)).toThrow('invalid signature');
  });

  it('the id and timestamp are part of what is signed', () => {
    const sig = signStandardWebhook(AIRYS_SECRET, 'msg_1', ts, body);
    expect(() => verifyStandardWebhook(AIRYS_SECRET, { id: 'msg_2', timestamp: String(ts), signature: sig }, body, now)).toThrow('invalid signature');
    expect(() => verifyStandardWebhook(AIRYS_SECRET, { id: 'msg_1', timestamp: String(ts + 1), signature: sig }, body, now)).toThrow('invalid signature');
  });

  it('rejects a request older or newer than five minutes (replay)', () => {
    for (const skew of [-301, 301]) {
      const old = ts + skew;
      const signature = signStandardWebhook(AIRYS_SECRET, 'msg_1', old, body);
      expect(() => verifyStandardWebhook(AIRYS_SECRET, { id: 'msg_1', timestamp: String(old), signature }, body, now)).toThrow('tolerance');
    }
  });
});

describe('Airys webhook', () => {
  const conversation = (o: Record<string, unknown> = {}) => ({
    type: 'conversation.updated',
    conversation: {
      id: 'c_100',
      status: 'open',
      channel: 'whatsapp',
      subject: null,
      tags: [] as string[],
      created_at: '2027-01-28T12:00:00.000Z',
      updated_at: '2027-01-28T12:00:00.000Z',
      first_response_at: null,
      resolved_at: null,
      contact: { id: 'k_9', email: null, name: 'Leitor', phone: '+5531999990000' },
      ...o,
    },
  });
  let n = 0;
  const post = (body: unknown, o: { id?: string; secret?: string; at?: number } = {}) => {
    const raw = JSON.stringify(body);
    const id = o.id ?? `msg_${++n}`;
    const ts = Math.floor((o.at ?? Date.now()) / 1000);
    return fetch(`${baseUrl}/webhooks/airys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(ts),
        'webhook-signature': signStandardWebhook(o.secret ?? AIRYS_SECRET, id, ts, raw),
      },
      body: raw,
    });
  };

  it('rejects a wrong secret and a replayed old request', async () => {
    expect((await post(conversation(), { secret: 'whsec_' + Buffer.from('other').toString('base64') })).status).toBe(401);
    expect((await post(conversation(), { at: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect(await prisma.inboundEvent.count()).toBe(0);
  });

  it('rejects a payload that breaks the contract with 400', async () => {
    expect((await post(conversation({ status: 'archived' }))).status).toBe(400);
    expect((await post({ type: 'conversation.updated', conversation: { id: 'x' } })).status).toBe(400);
  });

  it('records a Brazilian ticket, classifies it from the tags and dedupes by delivery id', async () => {
    const tagged = conversation({ status: 'resolved', tags: ['damaged'], updated_at: '2027-01-29T10:00:00.000Z', first_response_at: '2027-01-28T13:00:00.000Z', resolved_at: '2027-01-29T10:00:00.000Z' });
    expect(await (await post(tagged, { id: 'msg_fixed' })).json()).toEqual({ received: true, status: 'PROCESSED' });
    expect(await (await post(tagged, { id: 'msg_fixed' })).json()).toEqual({ received: true, status: 'DUPLICATE' });

    const ticket = await prisma.ticket.findFirstOrThrow({ where: { provider: 'AIRYS', externalId: 'c_100' }, include: { market: true } });
    expect(ticket).toMatchObject({
      channel: 'WHATSAPP',
      reason: 'DAMAGED',
      status: 'RESOLVED',
      causeCode: 'CARRIER_DAMAGED',
      customerId: null, // a WhatsApp contact with only a phone is not matched to a customer
      firstResponseAt: at('2027-01-28T13:00:00Z'),
      resolvedAt: at('2027-01-29T10:00:00Z'),
    });
    expect(ticket.market.code).toBe('BR');
    expect(await ticketIncident(ticket.id)).toMatchObject({ currency: 'BRL', costCents: 1200, surfacedIn: 'SUPPORT' });
  });

  it('links the contact to the Brazilian customer with the same e-mail and remembers the Airys id', async () => {
    const br = await prisma.market.findUniqueOrThrow({ where: { code: 'BR' } });
    const c = await prisma.customer.create({ data: { marketId: br.id, email: 'leitora@example.com', name: 'Leitora' } });
    await post(conversation({ id: 'c_200', contact: { id: 'k_42', email: 'Leitora@Example.com', name: 'Leitora', phone: null } }));

    expect(await prisma.ticket.findFirstOrThrow({ where: { externalId: 'c_200' } })).toMatchObject({ customerId: c.id });
    expect(await prisma.customerRef.findFirst({ where: { provider: 'AIRYS', externalId: 'k_42' } })).toMatchObject({ customerId: c.id });
  });

  it('answers 503 when the secret is not configured', async () => {
    delete process.env.AIRYS_WEBHOOK_SECRET;
    try {
      expect((await post(conversation())).status).toBe(503);
    } finally {
      process.env.AIRYS_WEBHOOK_SECRET = AIRYS_SECRET;
    }
  });
});
