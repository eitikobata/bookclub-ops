import { INestApplication } from '@nestjs/common';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../src/demo/seed-data.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { createTestApp, WEBHOOK_SECRET as SECRET } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
});
afterAll(() => app.close());

beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  await linkPrice('price_agora_month', 'agora-us-month');
  await linkPrice('price_agora_year', 'agora-us-year');
});

async function linkPrice(priceId: string, planName: string) {
  const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: planName }, version: 1 } });
  await prisma.externalPrice.create({ data: { provider: 'STRIPE', externalId: priceId, planVersionId: v.id } });
}

const ts = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

type Shipping = { name: string; address: Record<string, string | null> };
function invoice(o: { id: string; price: string; start: string; end: string; status?: 'paid' | 'open'; sub?: string; shipping?: Shipping }) {
  return {
    customer_shipping: o.shipping ?? null,
    customer_address: null,
    id: o.id,
    object: 'invoice',
    status: o.status ?? 'paid',
    customer: 'cus_reader',
    customer_email: 'Reader@Example.com',
    customer_name: 'Ada Reader',
    amount_paid: o.status === 'open' ? 0 : 2900,
    amount_due: 2900,
    currency: 'usd',
    parent: { type: 'subscription_details', subscription_details: { subscription: o.sub ?? 'sub_1', metadata: {} } },
    lines: {
      object: 'list',
      data: [
        {
          id: `il_${o.id}`,
          object: 'line_item',
          amount: 2900,
          period: { start: ts(o.start), end: ts(o.end) },
          pricing: { type: 'price_details', price_details: { price: o.price, product: 'prod_x' } },
        },
      ],
    },
  };
}

function event(id: string, type: string, object: unknown) {
  return { id, object: 'event', type, api_version: '2026-11-18.endive', created: ts('2027-01-15'), livemode: false, data: { object } };
}

async function send(payload: unknown, signature?: string) {
  const body = JSON.stringify(payload);
  const header = signature ?? Stripe.webhooks.generateTestHeaderString({ payload: body, secret: SECRET });
  return fetch(`${baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': header },
    body,
  });
}

const paidJan = () =>
  event('evt_paid_jan', 'invoice.paid', invoice({ id: 'in_jan', price: 'price_agora_month', start: '2027-01-15', end: '2027-02-15' }));

describe('Stripe webhook', () => {
  it('rejects a bad signature with 400 and stores nothing', async () => {
    const res = await send(paidJan(), 't=1,v1=deadbeef');

    expect(res.status).toBe(400);
    expect(await prisma.inboundEvent.count()).toBe(0);
  });

  it('invoice.paid creates customer, subscription, payment and the cycle entitlement, reserved', async () => {
    const res = await send(paidJan());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, status: 'PROCESSED' });

    const customer = await prisma.customer.findFirstOrThrow({ include: { refs: true } });
    expect(customer).toMatchObject({ email: 'reader@example.com', name: 'Ada Reader' });
    expect(customer.refs).toEqual([expect.objectContaining({ provider: 'STRIPE', externalId: 'cus_reader' })]);

    const sub = await prisma.subscription.findFirstOrThrow();
    expect(sub).toMatchObject({ provider: 'STRIPE', externalId: 'sub_1', status: 'ACTIVE' });
    expect(sub.paidThrough?.toISOString()).toBe('2027-02-15T00:00:00.000Z');

    expect(await prisma.payment.findFirstOrThrow()).toMatchObject({
      externalId: 'in_jan',
      status: 'SUCCEEDED',
      amountCents: 2900,
      currency: 'USD',
    });

    const ents = await prisma.entitlement.findMany({ include: { cycle: true } });
    expect(ents).toHaveLength(1);
    expect(ents[0]).toMatchObject({ status: 'RESERVED', source: 'SUBSCRIPTION', sourceId: sub.id });
    expect(ents[0].cycle?.number).toBe(1); // the cycle open on Jan 15
  });

  it('stores the shipping address collected at checkout', async () => {
    const shipping = {
      name: 'Ada Lovelace',
      address: { line1: '12 Elm St', line2: 'Apt 3', city: 'Springfield', state: 'IL', postal_code: '62701', country: 'US' },
    };
    await send(event('evt_ship', 'invoice.paid', invoice({ id: 'in_s', price: 'price_agora_month', start: '2027-01-15', end: '2027-02-15', shipping })));

    const customer = await prisma.customer.findFirstOrThrow({ include: { addresses: true } });
    expect(customer.name).toBe('Ada Lovelace');
    expect(customer.addresses).toEqual([
      expect.objectContaining({ line1: '12 Elm St', line2: 'Apt 3', region: 'IL', postalCode: '62701', country: 'US', valid: true }),
    ]);
  });

  it('a redelivered event changes nothing', async () => {
    await send(paidJan());
    const second = await send(paidJan());

    expect(await second.json()).toEqual({ received: true, status: 'DUPLICATE' });
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.entitlement.count()).toBe(1);
  });

  it('the next month invoice grants the next cycle on the same subscription', async () => {
    await send(paidJan());
    await send(event('evt_paid_feb', 'invoice.paid', invoice({ id: 'in_feb', price: 'price_agora_month', start: '2027-02-15', end: '2027-03-15' })));

    expect(await prisma.subscription.count()).toBe(1);
    expect(await prisma.customer.count()).toBe(1);
    const cycles = (await prisma.entitlement.findMany({ include: { cycle: true } })).map((e) => e.cycle?.number).sort();
    expect(cycles).toEqual([1, 2]);
    expect((await prisma.subscription.findFirstOrThrow()).paidThrough?.toISOString()).toBe('2027-03-15T00:00:00.000Z');
  });

  it('a yearly invoice grants every cycle that already exists; a cycle without title stays pending', async () => {
    await send(event('evt_paid_year', 'invoice.paid', invoice({ id: 'in_year', price: 'price_agora_year', start: '2027-01-15', end: '2028-01-15' })));

    const ents = await prisma.entitlement.findMany({ include: { cycle: true }, orderBy: { cycle: { number: 'asc' } } });
    expect(ents.map((e) => [e.cycle?.number, e.status])).toEqual([
      [1, 'RESERVED'],
      [2, 'RESERVED'],
      [3, 'PENDING'], // title to be announced
    ]);
  });

  it('an unmapped price fails with 500, keeps the error, and succeeds on redelivery once mapped', async () => {
    const evt = event('evt_unknown', 'invoice.paid', invoice({ id: 'in_x', price: 'price_new', start: '2027-01-15', end: '2027-02-15' }));

    const first = await send(evt);
    expect(first.status).toBe(500);
    expect((await prisma.inboundEvent.findFirstOrThrow()).error).toContain('price_new');
    expect(await prisma.subscription.count()).toBe(0);

    await linkPrice('price_new', 'agora-us-month');
    const retry = await send(evt);
    expect(await retry.json()).toEqual({ received: true, status: 'PROCESSED' });
    expect(await prisma.subscription.count()).toBe(1);
  });

  it('invoice.payment_failed records the failure, flags the subscription and raises a FINANCE incident', async () => {
    await send(paidJan());
    await send(event('evt_fail_feb', 'invoice.payment_failed', invoice({ id: 'in_feb', price: 'price_agora_month', start: '2027-02-15', end: '2027-03-15', status: 'open' })));

    expect(await prisma.payment.findUniqueOrThrow({ where: { provider_externalId: { provider: 'STRIPE', externalId: 'in_feb' } } })).toMatchObject({
      status: 'FAILED',
      amountCents: 2900,
    });
    expect((await prisma.subscription.findFirstOrThrow()).status).toBe('PAST_DUE');
    expect(await prisma.incident.findFirstOrThrow({ where: { kind: 'PAYMENT_FAILURE' } })).toMatchObject({
      surfacedIn: 'FINANCE',
      originSector: 'FINANCE',
      costCents: 2900,
    });
    expect(await prisma.entitlement.count()).toBe(1); // no entitlement for an unpaid period
  });

  it('customer.subscription.deleted cancels future entitlements, releases stock and records lost revenue', async () => {
    await send(event('evt_paid_year', 'invoice.paid', invoice({ id: 'in_year', price: 'price_agora_year', start: '2027-01-15', end: '2028-01-15' })));
    const cycle2Title = (await prisma.entitlement.findFirstOrThrow({ where: { cycle: { number: 2 } } })).titleId!;
    const reservedBefore = await prisma.entitlement.count({ where: { titleId: cycle2Title, status: 'RESERVED' } });

    await send(
      event('evt_deleted', 'customer.subscription.deleted', {
        id: 'sub_1',
        object: 'subscription',
        customer: 'cus_reader',
        status: 'canceled',
        canceled_at: ts('2027-01-20'),
        ended_at: ts('2027-01-20'),
        cancellation_details: { reason: 'cancellation_requested', feedback: null, comment: null },
      }),
    );

    expect((await prisma.subscription.findFirstOrThrow()).status).toBe('CANCELED');
    const byCycle = Object.fromEntries(
      (await prisma.entitlement.findMany({ include: { cycle: true } })).map((e) => [e.cycle!.number, e.status]),
    );
    expect(byCycle).toEqual({ 1: 'RESERVED', 2: 'CANCELED', 3: 'CANCELED' }); // cycle 1 already started
    expect(await prisma.entitlement.count({ where: { titleId: cycle2Title, status: 'RESERVED' } })).toBe(reservedBefore - 1);
    expect(await prisma.incident.findFirstOrThrow({ where: { kind: 'CANCELLATION' } })).toMatchObject({
      causeCode: 'CUSTOMER_CHOICE',
      originSector: 'EXTERNAL',
      costCents: Math.round(29900 / 12),
    });
  });

  it('an event type we do not handle is stored and acknowledged', async () => {
    const res = await send(event('evt_other', 'customer.created', { id: 'cus_reader', object: 'customer' }));

    expect(await res.json()).toEqual({ received: true, status: 'PROCESSED' });
    expect(await prisma.inboundEvent.count()).toBe(1);
  });
});

describe('root endpoint', () => {
  it('describes the API', async () => {
    const res = await fetch(`${baseUrl}/`, { headers: { accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'bookclub-ops' });
  });

  it('sends a browser to the console', async () => {
    const res = await fetch(`${baseUrl}/`, { headers: { accept: 'text/html,application/xhtml+xml' }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/app/');
  });
});
