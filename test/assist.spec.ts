import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { MarketCode, Sector } from '../src/generated/prisma/client.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { checksFor, type Facts, fill, situationOf } from '../src/support/assist.service.ts';
import { SimulatorService } from '../src/simulator/simulator.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

const base: Facts = {
  firstName: 'Ana',
  club: 'Agora',
  plan: 'monthly',
  subscriptionStatus: 'ACTIVE',
  paidThrough: new Date('2027-02-05T00:00:00Z'),
  lastPayment: { status: 'SUCCEEDED', at: new Date('2027-01-05T00:00:00Z') },
  shipment: null,
  owed: [],
  addressValid: true,
  heldByAddress: false,
  openProblems: [],
};
const shipped = (status: string, extra: Partial<NonNullable<Facts['shipment']>> = {}): Facts => ({
  ...base,
  shipment: { status, carrier: 'DemoPost', tracking: 'DP123', shippedOn: new Date('2027-01-06T00:00:00Z'), deliveredOn: null, replacementTracking: null, books: ['agora vol. 2'], ...extra },
});

describe('drafting rules (no database)', () => {
  it('"where is my order" is answered from what the records say, not from the tag', () => {
    expect(situationOf('WHERE_IS_MY_ORDER', shipped('IN_TRANSIT'))).toBe('wismo-in-transit');
    expect(situationOf('WHERE_IS_MY_ORDER', shipped('DELIVERED', { deliveredOn: new Date() }))).toBe('wismo-delivered');
    expect(situationOf('WHERE_IS_MY_ORDER', shipped('LOST'))).toBe('wismo-lost');
    expect(situationOf('WHERE_IS_MY_ORDER', shipped('LOST', { replacementTracking: 'DP999' }))).toBe('wismo-replaced');
    expect(situationOf('WHERE_IS_MY_ORDER', { ...shipped('DELIVERED'), owed: [{ title: 'agora vol. 3', status: 'BACKORDER' }] })).toBe('stock-delay');
    expect(situationOf('WHERE_IS_MY_ORDER', { ...shipped('DELIVERED'), heldByAddress: true })).toBe('address-needed');
    expect(situationOf('BILLING', { ...base, lastPayment: { status: 'FAILED', at: new Date() } })).toBe('billing-failed');
    expect(situationOf('BILLING', base)).toBe('billing-explain');
  });

  it('fills what the records know and marks what they do not, instead of inventing it', () => {
    const out = fill('Hi {first_name}, {book} ships with {carrier}: {tracking}.', { ...base, owed: [{ title: 'agora vol. 3', status: 'BACKORDER' }] });
    expect(out.text).toBe('Hi Ana, agora vol. 3 ships with [check: carrier]: [check: tracking].');
    expect(out.missing).toEqual(['carrier', 'tracking']);
    expect(fill('Hi {first_name}!', { ...base, firstName: null }).text).toBe('Hi there!');
  });

  it('lists what to check before sending', () => {
    expect(checksFor('wismo-lost', shipped('LOST')).join(' ')).toContain('Send again');
    expect(checksFor('stock-delay', base).join(' ')).toContain('Do not promise a date');
    expect(checksFor('generic', null)[0]).toContain('No customer matches');
  });
});

describe('the support queue', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;

  beforeAll(async () => {
    ({ app, prisma, baseUrl } = await createTestApp());
    await resetDb(prisma);
    await seedDemo(prisma);
    const sim = app.get(SimulatorService);
    await sim.init(7);
    await sim.run(25);
    // The simulated team answers within hours; reopen a few per market as new conversations waiting.
    for (const code of ['US', 'BR'] as const) {
      const some = await prisma.ticket.findMany({ where: { market: { code } }, orderBy: { openedAt: 'desc' }, take: 3 });
      await prisma.ticket.updateMany({ where: { id: { in: some.map((t) => t.id) } }, data: { status: 'OPEN' } });
    }
  }, 240_000);
  afterAll(() => app.close());

  async function token(email: string, sector: Sector, markets: MarketCode[] = []) {
    const auth = app.get(AuthService);
    const { user } = await auth.createUser({ email, name: email.split('@')[0], role: 'STAFF', sector, markets });
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword('correct horse battery staple'), mustChangePassword: false } });
    return (await auth.login(email, 'correct horse battery staple')).token;
  }
  const get = (path: string, t: string) => fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${t}` } }).then(async (r) => ({ status: r.status, body: await r.json() }));

  it('serves the oldest open conversation with the message, the facts and a draft with nothing left unfilled by mistake', async () => {
    const t = await token('ana@example.com', 'SUPPORT');
    const { status, body } = await get('/assist/next', t);
    expect(status).toBe(200);
    expect(body.done).toBe(false);
    const oldest = await prisma.ticket.findFirstOrThrow({ where: { status: 'OPEN' }, orderBy: [{ openedAt: 'asc' }, { id: 'asc' }] });
    expect(body.ticket.id).toBe(oldest.id);
    expect(body.ticket.message).toBeTruthy();
    expect(body.draft.text).not.toMatch(/\{[a-z_]+\}/); // every placeholder filled or marked
    expect(body.draft.variants).toBe(3);
    expect(body.checks).toBeInstanceOf(Array);
    expect(body.open).toBeGreaterThan(0);
  });

  it('another wording is another variant of the same reply; skipping moves to the next conversation', async () => {
    const t = await token('bob@example.com', 'SUPPORT');
    const first = (await get('/assist/next', t)).body;
    const other = (await get(`/assist/conversations/${first.ticket.id}?variant=${first.draft.variant + 1}`, t)).body;
    expect(other.situation.key).toBe(first.situation.key);
    expect(other.draft.text).not.toBe(first.draft.text);
    const next = (await get(`/assist/next?skip=${first.ticket.id}`, t)).body;
    expect(next.ticket.id).not.toBe(first.ticket.id);
  });

  it('agents see their markets only; other sectors do not get the queue; the playbook is searchable', async () => {
    const br = await token('bia@example.com', 'SUPPORT', ['BR']);
    expect((await get('/assist/next', br)).body.ticket.market).toBe('BR');
    const finance = await token('fin@example.com', 'FINANCE');
    expect((await get('/assist/next', finance)).status).toBe(403);
    const found = (await get('/assist/search?q=refund', br)).body;
    expect(found.rules.map((r: { code: string }) => r.code)).toEqual(expect.arrayContaining(['REFUND-MONTHLY', 'REFUND-PREPAID']));
  });
});
