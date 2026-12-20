import { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { seedPersonas } from '../src/demo/personas.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { MarketCode, Role, Sector } from '../src/generated/prisma/client.ts';
import { subscriptionToCancellation } from '../src/integrations/stripe/stripe.mapper.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { WeeklyReportService } from '../src/reports/weekly-report.service.ts';
import { IncidentsService } from '../src/incidents/incidents.service.ts';
import { createTestApp } from './app.ts';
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
});

async function token(email: string, role: Role, sector: Sector | null = null, markets: MarketCode[] = []) {
  const auth = app.get(AuthService);
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role, sector, markets });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword('correct horse battery staple'), mustChangePassword: false } });
  return (await auth.login(email, 'correct horse battery staple')).token;
}
const call = (path: string, t: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function customer(market: MarketCode, email: string) {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: market } });
  return prisma.customer.create({ data: { marketId: m.id, email, name: email } });
}

describe('asking another team', () => {
  it('support asks logistics; logistics sees it in its inbox and answers; support sees the answer', async () => {
    const sup = await token('sup@example.com', 'STAFF', 'SUPPORT');
    const log = await token('log@example.com', 'STAFF', 'LOGISTICS');
    const c = await customer('US', 'reader@example.com');

    const created = await call('/handoffs', sup, { toSector: 'LOGISTICS', customerId: c.id, ask: 'Confirm the replacement left the warehouse', dueHours: 4 });
    expect(created.status).toBe(201);
    const h = await created.json();
    expect(h).toMatchObject({ fromSector: 'SUPPORT', toSector: 'LOGISTICS', status: 'OPEN', late: false, customer: { id: c.id } });
    expect(new Date(h.dueAt).getTime() - new Date(h.at).getTime()).toBe(4 * 3600_000);

    const inbox = await (await call('/handoffs?box=inbox', log)).json();
    expect(inbox.items.map((i: { id: string }) => i.id)).toEqual([h.id]);
    expect((await (await call('/handoffs?box=inbox', sup)).json()).items).toEqual([]);

    expect((await call(`/handoffs/${h.id}/answer`, sup, { status: 'DONE', answer: 'done' })).status).toBe(403);
    expect((await call(`/handoffs/${h.id}/answer`, log, { status: 'DONE' })).status).toBe(400);
    const answered = await (await call(`/handoffs/${h.id}/answer`, log, { status: 'DONE', answer: 'Shipped today, tracking DP123' })).json();
    expect(answered).toMatchObject({ status: 'DONE', answer: 'Shipped today, tracking DP123', answeredBy: 'log' });
    expect((await call(`/handoffs/${h.id}/answer`, log, { status: 'DONE', answer: 'again' })).status).toBe(400);

    const sent = await (await call('/handoffs?box=sent&status=ALL', sup)).json();
    expect(sent.items[0]).toMatchObject({ id: h.id, status: 'DONE' });
  });

  it('rejects asks to yourself, without a subject, or with an odd deadline; flags late ones', async () => {
    const sup = await token('sup@example.com', 'STAFF', 'SUPPORT');
    const c = await customer('US', 'reader@example.com');
    expect((await call('/handoffs', sup, { toSector: 'SUPPORT', customerId: c.id, ask: 'Please look at this' })).status).toBe(400);
    expect((await call('/handoffs', sup, { toSector: 'LOGISTICS', ask: 'Please look at this' })).status).toBe(400);
    expect((await call('/handoffs', sup, { toSector: 'LOGISTICS', customerId: c.id, ask: 'Please look at this', dueHours: 5 })).status).toBe(400);
    expect((await call('/handoffs', sup, { toSector: 'EXTERNAL', customerId: c.id, ask: 'Please look at this' })).status).toBe(400);

    const h = await (await call('/handoffs', sup, { toSector: 'FINANCE', customerId: c.id, ask: 'Refund the duplicate charge' })).json();
    await prisma.handoff.update({ where: { id: h.id }, data: { dueAt: new Date('2000-01-01') } });
    expect((await (await call('/handoffs?box=sent', sup)).json()).items[0].late).toBe(true);
  });

  it('a problem can carry the ask: the ask is tied to the problem and its customer', async () => {
    const sup = await token('sup@example.com', 'STAFF', 'SUPPORT');
    const c = await customer('BR', 'leitor@example.com');
    const m = await prisma.market.findUniqueOrThrow({ where: { code: 'BR' } });
    const inc = await app.get(IncidentsService).record({ marketId: m.id, kind: 'TICKET', refId: 't1', customerId: c.id, surfacedIn: 'SUPPORT', causeCode: 'CARRIER_LOST', currency: 'BRL' });
    const h = await (await call('/handoffs', sup, { toSector: 'LOGISTICS', incidentId: inc.id, ask: 'File the claim with the carrier' })).json();
    expect(h).toMatchObject({ market: 'BR', customer: { id: c.id }, incident: { id: inc.id, cause: 'Lost by the carrier' } });
  });

  describe('in the demo', () => {
    beforeEach(async () => {
      process.env.DEMO_PERSONAS = 'true';
      await seedPersonas(prisma);
    });
    afterEach(() => {
      delete process.env.DEMO_PERSONAS;
    });

    it("a visitor's asks are theirs alone", async () => {
      const enter = async (name: string, sandbox?: string) => {
        const p = await prisma.user.findFirstOrThrow({ where: { name, isPersona: true } });
        return (await (await fetch(`${baseUrl}/auth/persona`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, sandbox }) })).json()) as { token: string; sandbox: string };
      };
      const c = await customer('US', 'reader@example.com');
      const a = await enter('Support (US)');
      const h = await (await call('/handoffs', a.token, { toSector: 'LOGISTICS', customerId: c.id, ask: 'Check the package' })).json();
      expect(h.yours).toBe(true);
      const sameVisitor = await enter('Logistics', a.sandbox);
      expect((await (await call('/handoffs', sameVisitor.token)).json()).items).toHaveLength(1);
      expect((await call(`/handoffs/${h.id}/answer`, sameVisitor.token, { status: 'DONE', answer: 'Checked, it is on its way' })).status).toBe(200);
      const other = await enter('Logistics');
      expect((await (await call('/handoffs', other.token)).json()).items).toHaveLength(0);
      expect((await call(`/handoffs/${h.id}/answer`, other.token, { status: 'DONE', answer: 'mine now' })).status).toBe(404);
    });
  });
});

describe('commercial', () => {
  async function unopenedCycle() {
    return prisma.cycle.findFirstOrThrow({ where: { entitlements: { none: {} }, market: { code: 'US' } }, include: { club: true }, orderBy: { number: 'desc' } });
  }

  it('picks a title for a cycle that has not opened; only titles of that club', async () => {
    const com = await token('com@example.com', 'STAFF', 'COMMERCIAL');
    const fin = await token('fin@example.com', 'STAFF', 'FINANCE');
    const cycle = await unopenedCycle();
    const own = await prisma.title.findFirstOrThrow({ where: { sku: { startsWith: `${cycle.club.slug.toUpperCase()}-` } } });
    const other = await prisma.title.findFirstOrThrow({ where: { NOT: { sku: { startsWith: `${cycle.club.slug.toUpperCase()}-` } } } });

    expect((await call(`/sectors/commercial/cycles/${cycle.id}/title`, fin, { titleId: own.id })).status).toBe(403);
    expect((await call(`/sectors/commercial/cycles/${cycle.id}/title`, com, { titleId: other.id })).status).toBe(400);
    expect(await (await call(`/sectors/commercial/cycles/${cycle.id}/title`, com, { titleId: own.id })).json()).toEqual({ cycleId: cycle.id, title: own.name, sandbox: false });
    expect((await prisma.cycle.findUniqueOrThrow({ where: { id: cycle.id } })).titleId).toBe(own.id);
  });

  it('a pending place of a yearly member does not lock the pick, and gets the title; a copy set aside does', async () => {
    const com = await token('com@example.com', 'STAFF', 'COMMERCIAL');
    const cycle = await unopenedCycle();
    const c = await customer('US', 'reader@example.com');
    const pending = await prisma.entitlement.create({ data: { customerId: c.id, source: 'SUBSCRIPTION', sourceId: 's1', cycleId: cycle.id } });
    const own = await prisma.title.findFirstOrThrow({ where: { sku: { startsWith: `${cycle.club.slug.toUpperCase()}-` } } });
    expect((await call(`/sectors/commercial/cycles/${cycle.id}/title`, com, { titleId: own.id })).status).toBe(200);
    expect((await prisma.entitlement.findUniqueOrThrow({ where: { id: pending.id } })).titleId).toBe(own.id);

    await prisma.entitlement.update({ where: { id: pending.id }, data: { status: 'RESERVED' } });
    expect((await call(`/sectors/commercial/cycles/${cycle.id}/title`, com, { titleId: own.id })).status).toBe(409);
  });

  it('cancellation reasons, split by who could act on them', async () => {
    const com = await token('com@example.com', 'STAFF', 'COMMERCIAL');
    const c = await customer('US', 'reader@example.com');
    const pv = await prisma.planVersion.findFirstOrThrow({ where: { plan: { market: { code: 'US' } } } });
    const today = new Date();
    for (const cause of ['CANCEL_PRICE', 'CANCEL_PRICE', 'CANCEL_LIFE_EVENT']) {
      await prisma.subscription.create({ data: { customerId: c.id, planVersionId: pv.id, status: 'CANCELED', canceledAt: today, cancelCause: cause } });
    }
    const body = await (await call('/sectors/commercial', com)).json();
    expect(body.reasons).toEqual([
      { cause: 'CANCEL_PRICE', description: 'Canceled: too expensive', originSector: 'COMMERCIAL', count: 2 },
      { cause: 'CANCEL_LIFE_EVENT', description: 'Canceled: personal circumstances', originSector: 'EXTERNAL', count: 1 },
    ]);
    expect(body.upcoming.length).toBeGreaterThan(0);
  });
});

describe('cancellation reasons from Stripe', () => {
  it("maps the customer portal survey; a failed payment wins; anything else is 'without saying why'", () => {
    const sub = (details: object) => ({ id: 'sub_1', canceled_at: 1, ended_at: 1, cancellation_details: details }) as never;
    expect(subscriptionToCancellation(sub({ reason: 'cancellation_requested', feedback: 'too_expensive' })).causeCode).toBe('CANCEL_PRICE');
    expect(subscriptionToCancellation(sub({ reason: 'cancellation_requested', feedback: 'unused' })).causeCode).toBe('CANCEL_BACKLOG');
    expect(subscriptionToCancellation(sub({ reason: 'payment_failed', feedback: 'too_expensive' })).causeCode).toBe('PAYMENT_FAILED');
    expect(subscriptionToCancellation(sub({ reason: 'cancellation_requested', feedback: 'switched_service' })).causeCode).toBe('CUSTOMER_CHOICE');
  });
});

describe('weekly report', () => {
  it('names the costliest internal sector and the change against the week before; does not send without a webhook', async () => {
    const m = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
    const now = new Date();
    const inc = app.get(IncidentsService);
    await inc.record({ marketId: m.id, kind: 'TICKET', refId: 'a', surfacedIn: 'SUPPORT', causeCode: 'ADDRESS_INVALID', currency: 'USD', at: new Date(now.getTime() - 2 * 86_400_000) });
    await inc.record({ marketId: m.id, kind: 'TICKET', refId: 'b', surfacedIn: 'SUPPORT', causeCode: 'ADDRESS_INVALID', currency: 'USD', at: new Date(now.getTime() - 9 * 86_400_000) });
    delete process.env.SLACK_WEBHOOK_URL;
    const r = await app.get(WeeklyReportService).send();
    expect(r.sent).toBe(false);
    expect(r.text).toContain('The biggest internal source is *Registration*');
    expect(r.text).toContain('Still open: Registration 2.');
  });
});
