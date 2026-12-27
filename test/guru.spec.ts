import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../src/demo/seed-data.ts';
import { guruCancellationDelivery, guruSubscriptionDelivery } from '../src/integrations/guru/guru.sample.ts';
import { signStandardWebhook } from '../src/integrations/standard-webhooks.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { InvoiceFacts } from '../src/billing/billing.types.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

const SECRET = 'whsec_' + Buffer.from('guru-test-key-0123456789').toString('base64');
const OFFER = 'guru_offer_agora_br_month';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;

beforeAll(async () => {
  process.env.GURU_WEBHOOK_SECRET = SECRET;
  ({ app, prisma, baseUrl } = await createTestApp());
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: 'agora-br-month' }, version: 1 } });
  await prisma.externalPrice.create({ data: { provider: 'GURU', externalId: OFFER, planVersionId: v.id } });
});

const facts = (over: Partial<InvoiceFacts> = {}): InvoiceFacts => ({
  provider: 'GURU',
  invoiceExternalId: 'tr_001',
  subscriptionExternalId: 'sub_guru_1',
  priceExternalId: OFFER,
  customer: {
    externalId: 'contact_1',
    email: 'leitora@example.com',
    name: 'Leitora',
    shippingAddress: { line1: 'Rua das Flores, 120', line2: null, city: 'Belo Horizonte', region: 'MG', postalCode: '30110-000', country: 'BR' },
  },
  amountCents: 8990,
  currency: 'BRL',
  periodStart: new Date('2027-01-05T00:00:00Z'),
  periodEnd: new Date('2027-02-05T00:00:00Z'),
  ...over,
});

async function send(body: unknown, id: string, opts: { secret?: string; ageSeconds?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000) - (opts.ageSeconds ?? 0);
  return fetch(`${baseUrl}/webhooks/guru`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(ts),
      'webhook-signature': signStandardWebhook(opts.secret ?? SECRET, id, ts, raw),
    },
    body: raw,
  });
}

describe('Guru webhooks', () => {
  it('a paid cycle creates the subscriber, the payment and the book, in reais, at the address Guru sent', async () => {
    const res = await send(guruSubscriptionDelivery(facts(), 'active'), 'msg_1');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'PROCESSED' });

    const customer = await prisma.customer.findFirstOrThrow({ where: { email: 'leitora@example.com' }, include: { market: true, addresses: true } });
    expect(customer.market.code).toBe('BR');
    expect(customer.addresses[0]).toMatchObject({ line1: 'Rua das Flores, 120', region: 'MG', valid: true });
    expect(await prisma.payment.findFirstOrThrow({ where: { customerId: customer.id } })).toMatchObject({ provider: 'GURU', amountCents: 8990, currency: 'BRL', status: 'SUCCEEDED' });
    expect(await prisma.entitlement.count({ where: { customerId: customer.id, source: 'SUBSCRIPTION' } })).toBe(1);
  });

  it('a retry of the same delivery changes nothing, and the API token in the body is never stored', async () => {
    const body = guruSubscriptionDelivery(facts(), 'active');
    await send(body, 'msg_1');
    const again = await send(body, 'msg_1');
    expect(await again.json()).toMatchObject({ status: 'DUPLICATE' });
    expect(await prisma.payment.count()).toBe(1);
    const stored = await prisma.inboundEvent.findFirstOrThrow({ where: { provider: 'GURU' } });
    expect(stored.type).toBe('subscription.active');
    expect(JSON.stringify(stored.payload)).not.toContain('api_token');
  });

  it('rejects a bad signature or an old timestamp with 401 (final for Guru), an unreadable body with 422', async () => {
    const body = guruSubscriptionDelivery(facts(), 'active');
    expect((await send(body, 'msg_1', { secret: 'whsec_' + Buffer.from('another').toString('base64') })).status).toBe(401);
    expect((await send(body, 'msg_2', { ageSeconds: 600 })).status).toBe(401);
    expect((await send({ webhook_type: 'subscription', id: 'x' }, 'msg_3')).status).toBe(422);
    expect(await prisma.payment.count()).toBe(0);
  });

  it('pastdue records the declined charge for finance; a later approved charge settles it', async () => {
    await send(guruSubscriptionDelivery(facts(), 'active'), 'msg_1');
    const next = facts({ invoiceExternalId: 'tr_002', periodStart: new Date('2027-02-05T00:00:00Z'), periodEnd: new Date('2027-03-05T00:00:00Z') });
    await send(guruSubscriptionDelivery(next, 'pastdue'), 'msg_2');
    const failure = await prisma.incident.findFirstOrThrow({ where: { kind: 'PAYMENT_FAILURE' } });
    expect(failure).toMatchObject({ ownerSector: 'FINANCE', status: 'OPEN' });

    await send(guruSubscriptionDelivery(next, 'active'), 'msg_3');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: failure.id } })).status).toBe('RESOLVED');
  });

  it('a cancellation is charged to the reason the member picked; expired means the charge never went through', async () => {
    await send(guruSubscriptionDelivery(facts(), 'active'), 'msg_1');
    await send(guruCancellationDelivery('sub_guru_1', new Date('2027-01-20T00:00:00Z'), 'Canceled: too expensive'), 'msg_2');
    expect(await prisma.subscription.findFirstOrThrow()).toMatchObject({ status: 'CANCELED', cancelCause: 'CANCEL_PRICE' });

    await send(guruSubscriptionDelivery(facts({ subscriptionExternalId: 'sub_guru_2', invoiceExternalId: 'tr_9' }), 'active'), 'msg_3');
    await send(guruCancellationDelivery('sub_guru_2', new Date('2027-01-20T00:00:00Z'), null, true), 'msg_4');
    expect(await prisma.subscription.findFirstOrThrow({ where: { externalId: 'sub_guru_2' } })).toMatchObject({ cancelCause: 'PAYMENT_FAILED' });
  });

  it('other webhook types are stored for the audit trail and change nothing', async () => {
    const res = await send({ webhook_type: 'transaction', id: 'tr_77', status: 'approved' }, 'msg_1');
    expect(await res.json()).toMatchObject({ status: 'PROCESSED' });
    expect(await prisma.inboundEvent.findFirstOrThrow({ where: { provider: 'GURU' } })).toMatchObject({ type: 'transaction' });
    expect(await prisma.payment.count()).toBe(0);
  });
});
