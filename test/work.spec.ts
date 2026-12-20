import { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { recordAddress } from '../src/customers/address.ts';
import { seedPersonas } from '../src/demo/personas.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { IncidentKind, MarketCode, Role, Sector } from '../src/generated/prisma/client.ts';
import { EntitlementsService } from '../src/entitlements/entitlements.service.ts';
import { IncidentsService, ownerOf } from '../src/incidents/incidents.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let auth: AuthService;
let incidents: IncidentsService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  auth = app.get(AuthService);
  incidents = app.get(IncidentsService);
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
});

const PASSWORD = 'correct horse battery staple';

async function user(email: string, role: Role, sector: Sector | null = null, markets: MarketCode[] = []) {
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role, sector, markets });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(PASSWORD), mustChangePassword: false } });
  const { token } = await auth.login(email, PASSWORD);
  return token;
}

const call = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
const post = (path: string, body: unknown, token?: string) => call(path, token, { method: 'POST', body: JSON.stringify(body) });
const act = (id: string, kind: string, token: string, note?: string) => post(`/incidents/${id}/actions`, { kind, note }, token);

async function customer(market: MarketCode, email: string) {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: market } });
  return prisma.customer.create({ data: { marketId: m.id, email, name: email.split('@')[0] } });
}

async function problem(opts: { market: MarketCode; causeCode: string; surfacedIn: Sector; kind?: IncidentKind; customerId?: string; at?: string }) {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: opts.market } });
  return incidents.record({
    marketId: m.id,
    kind: opts.kind ?? 'TICKET',
    refId: `${opts.market}-${opts.causeCode}-${Math.random()}`,
    customerId: opts.customerId,
    surfacedIn: opts.surfacedIn,
    causeCode: opts.causeCode,
    currency: m.currency,
    at: new Date(opts.at ?? '2027-01-10T10:00:00Z'),
  });
}

describe('who owns a problem', () => {
  it('is the origin sector, or the sector it landed on when a third party caused it', async () => {
    expect(ownerOf('REGISTRATION', 'LOGISTICS')).toBe('REGISTRATION');
    expect(ownerOf('EXTERNAL', 'LOGISTICS')).toBe('LOGISTICS');

    const c = await customer('US', 'reader@example.com');
    const internal = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: c.id });
    const external = await problem({ market: 'US', causeCode: 'CARRIER_LOST', surfacedIn: 'LOGISTICS', kind: 'RESHIP' });
    expect(internal).toMatchObject({ ownerSector: 'REGISTRATION', status: 'OPEN', customerId: c.id });
    expect(external).toMatchObject({ ownerSector: 'LOGISTICS', customerId: null });
  });
});

describe('working a problem (real data)', () => {
  it('the owner starts and resolves it with a note; the timeline says who did what', async () => {
    const reg = await user('reg@example.com', 'STAFF', 'REGISTRATION');
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });

    expect((await act(p.id, 'START', reg)).status).toBe(200);
    const res = await act(p.id, 'RESOLVE', reg, '  Customer confirmed the address  ');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('RESOLVED');
    expect(body.timeline.map((t: { kind: string; actor: string; note: string | null }) => [t.kind, t.actor, t.note])).toEqual([
      ['START', 'reg', null],
      ['RESOLVE', 'reg', 'Customer confirmed the address'],
    ]);

    const row = await prisma.incident.findUniqueOrThrow({ where: { id: p.id } });
    expect(row.status).toBe('RESOLVED');
    expect(row.resolvedAt).not.toBeNull();
  });

  it('resolving needs a note; an action from the wrong status is a conflict', async () => {
    const reg = await user('reg@example.com', 'STAFF', 'REGISTRATION');
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });

    expect((await act(p.id, 'RESOLVE', reg)).status).toBe(400);
    expect((await act(p.id, 'RESOLVE', reg, 'ok')).status).toBe(400); // too short to say anything
    expect((await act(p.id, 'REOPEN', reg, 'not resolved yet')).status).toBe(409);
    expect((await act(p.id, 'RESOLVE', reg, 'fixed the address')).status).toBe(200);
    expect((await act(p.id, 'RESOLVE', reg, 'fixed it again')).status).toBe(409);
    expect((await act(p.id, 'START', reg)).status).toBe(409);
    expect((await act(p.id, 'REOPEN', reg, 'customer says it is still wrong')).status).toBe(200);
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: p.id } })).resolvedAt).toBeNull();
    expect((await act(p.id, 'DELETE', reg)).status).toBe(400);
  });

  it('the sector it landed on can comment but not act; other sectors do not see it', async () => {
    const logistics = await user('log@example.com', 'STAFF', 'LOGISTICS');
    const finance = await user('fin@example.com', 'STAFF', 'FINANCE');
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });

    expect((await act(p.id, 'START', logistics)).status).toBe(403);
    expect((await act(p.id, 'NOTE', logistics, 'Two packages waiting on this')).status).toBe(200);
    const seen = await (await call(`/incidents/${p.id}`, logistics)).json();
    expect(seen.can).toEqual({ act: false, note: true, actions: [] });

    expect((await call(`/incidents/${p.id}`, finance)).status).toBe(404);
    expect((await act(p.id, 'NOTE', finance, 'hello there')).status).toBe(404);
  });

  it('a problem in a market the user does not cover does not exist for them', async () => {
    const regBr = await user('reg-br@example.com', 'STAFF', 'REGISTRATION', ['BR']);
    const us = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });
    expect((await call(`/incidents/${us.id}`, regBr)).status).toBe(404);
    expect((await call('/work', regBr).then((r) => r.json())).items).toEqual([]);
  });

  it('two people resolving at once: one wins, the other is told to reload', async () => {
    const a = await user('a@example.com', 'STAFF', 'REGISTRATION');
    const b = await user('b@example.com', 'MANAGER');
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });
    const results = await Promise.all([act(p.id, 'RESOLVE', a, 'fixed by a'), act(p.id, 'RESOLVE', b, 'fixed by b')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.incidentAction.count({ where: { incidentId: p.id, kind: 'RESOLVE' } })).toBe(1);
  });
});

describe('the work queue', () => {
  it('shows what the sector owns, still to do, oldest first, with counts', async () => {
    const reg = await user('reg@example.com', 'STAFF', 'REGISTRATION');
    const newer = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', at: '2027-01-12T10:00:00Z' });
    const older = await problem({ market: 'BR', causeCode: 'ADDRESS_INVALID', surfacedIn: 'SUPPORT', at: '2027-01-11T10:00:00Z' });
    const done = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', at: '2027-01-10T10:00:00Z' });
    await problem({ market: 'US', causeCode: 'BATCH_LATE', surfacedIn: 'LOGISTICS' }); // logistics owns it
    await act(done.id, 'RESOLVE', reg, 'address completed');
    await act(newer.id, 'START', reg);

    const q = await (await call('/work', reg)).json();
    expect(q.owner).toBe('REGISTRATION');
    expect(q.items.map((i: { id: string }) => i.id)).toEqual([older.id, newer.id]);
    expect(q.counts).toEqual({ OPEN: 1, IN_PROGRESS: 1, RESOLVED: 1 });

    const resolved = await (await call('/work?status=RESOLVED', reg)).json();
    expect(resolved.items.map((i: { id: string }) => i.id)).toEqual([done.id]);
    expect((await call('/work?status=LOST', reg)).status).toBe(400);
  });

  it('staff cannot look at another sector queue; management can pick one', async () => {
    const reg = await user('reg@example.com', 'STAFF', 'REGISTRATION');
    const mgr = await user('mgr@example.com', 'MANAGER');
    await problem({ market: 'US', causeCode: 'BATCH_LATE', surfacedIn: 'LOGISTICS' });

    expect((await (await call('/work?sector=LOGISTICS', reg)).json()).items).toHaveLength(0);
    expect((await (await call('/work?sector=LOGISTICS', mgr)).json()).items).toHaveLength(1);
    expect((await (await call('/work', mgr)).json()).items).toHaveLength(1);
  });
});

describe('the demo sandbox', () => {
  beforeEach(async () => {
    process.env.DEMO_PERSONAS = 'true';
    await seedPersonas(prisma);
  });
  afterEach(() => {
    delete process.env.DEMO_PERSONAS;
  });

  async function enter(name: string, sandbox?: string) {
    const persona = await prisma.user.findFirstOrThrow({ where: { name, isPersona: true } });
    return (await post('/auth/persona', { id: persona.id, sandbox })).json() as Promise<{ token: string; sandbox: string }>;
  }

  it("a visitor's changes are theirs alone and follow them across personas; the demo data does not change", async () => {
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });
    const visitor = await enter('Registration');
    expect(visitor.sandbox).toMatch(/^[A-Za-z0-9_-]{16,64}$/);

    const res = await act(p.id, 'RESOLVE', visitor.token, 'Called the customer');
    expect((await res.json()).status).toBe('RESOLVED');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('OPEN');

    // Same browser, another point of view: Logistics sees it resolved.
    const sameVisitor = await enter('Logistics', visitor.sandbox);
    const seen = await (await call(`/incidents/${p.id}`, sameVisitor.token)).json();
    expect(seen).toMatchObject({ status: 'RESOLVED', changedByYou: true });
    expect(seen.timeline.at(-1)).toMatchObject({ kind: 'RESOLVE', yours: true });

    // Another visitor still finds the demo as it was.
    const other = await enter('Registration');
    expect(other.sandbox).not.toBe(visitor.sandbox);
    const theirs = await (await call(`/incidents/${p.id}`, other.token)).json();
    expect(theirs).toMatchObject({ status: 'OPEN', changedByYou: false });
    expect(theirs.timeline).toEqual([]);
    expect((await (await call('/work', other.token)).json()).items.map((i: { id: string }) => i.id)).toEqual([p.id]);
    expect((await (await call('/work', visitor.token)).json()).items).toEqual([]);
    expect((await (await call('/work', visitor.token)).json()).counts).toEqual({ OPEN: 0, IN_PROGRESS: 0, RESOLVED: 1 });

    // The numbers follow too: for this visitor the problem counts as resolved, for others it is open.
    const range = '?from=2027-01-01&to=2027-02-01';
    const mine = await (await call(`/incidents${range}`, visitor.token)).json();
    expect(mine.owners).toEqual([{ sector: 'REGISTRATION', open: 0, inProgress: 0, resolved: 1, medianHoursToResolve: expect.any(Number) }]);
    expect(mine.byCause[0]).toMatchObject({ cause: 'ADDRESS_INVALID', count: 1, open: 0 });
    const theirsNumbers = await (await call(`/incidents${range}`, other.token)).json();
    expect(theirsNumbers.owners).toEqual([{ sector: 'REGISTRATION', open: 1, inProgress: 0, resolved: 0, medianHoursToResolve: null }]);
  });

  it('an invalid sandbox key gets a fresh one', async () => {
    const v = await enter('Finance', 'bad key with spaces');
    expect(v.sandbox).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  });

  it('sandbox changes expire after a day and are purged', async () => {
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS' });
    const v = await enter('Registration');
    await act(p.id, 'RESOLVE', v.token, 'Called the customer');
    await prisma.incidentAction.updateMany({ data: { createdAt: new Date(Date.now() - 25 * 3600_000) } });

    expect((await (await call(`/incidents/${p.id}`, v.token)).json()).status).toBe('OPEN');
    expect((await (await call('/work', v.token)).json()).items.map((i: { id: string }) => i.id)).toEqual([p.id]);
    await act(p.id, 'NOTE', v.token, 'Trying again'); // any sandbox write purges what expired
    expect(await prisma.incidentAction.count({ where: { kind: 'RESOLVE' } })).toBe(0);
  });
});

describe('the domain closes what it fixed', () => {
  it("a shippable address closes the customer's problems caused by the bad address, and only those", async () => {
    const c = await customer('US', 'reader@example.com');
    const other = await customer('US', 'other@example.com');
    const blocked = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: c.id });
    const returned = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'RESHIP', customerId: c.id });
    const unrelated = await problem({ market: 'US', causeCode: 'CARRIER_LOST', surfacedIn: 'LOGISTICS', kind: 'RESHIP', customerId: c.id });
    const notHers = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: other.id });

    await recordAddress(prisma, c.id, { line1: '1 Main St', line2: null, city: 'Austin', region: null, postalCode: '73301', country: 'US' });
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: blocked.id } })).status).toBe('OPEN'); // no state: not shippable

    await recordAddress(prisma, c.id, { line1: '1 Main St', line2: null, city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' }, 'Rita');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: blocked.id } })).status).toBe('RESOLVED');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: notHers.id } })).status).toBe('OPEN');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: returned.id } })).status).toBe('RESOLVED');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: unrelated.id } })).status).toBe('OPEN');
    expect(await prisma.incidentAction.findFirst({ where: { incidentId: blocked.id } })).toMatchObject({ kind: 'RESOLVE', actorName: 'Rita', note: 'Valid address on file' });
  });

  it('a copy reserved after a restock closes the oversell', async () => {
    const entitlements = app.get(EntitlementsService);
    const c = await customer('US', 'reader@example.com');
    const title = await prisma.title.create({ data: { sku: 'T-RESTOCK', name: 'Restocked' } });
    const ent = await prisma.entitlement.create({ data: { customerId: c.id, source: 'PURCHASE', sourceId: 'order-1', titleId: title.id } });

    const first = await entitlements.reserve(ent.id);
    expect(first.outcome).toBe('BACKORDER');
    const oversell = await prisma.incident.findFirstOrThrow({ where: { kind: 'OVERSELL', refId: ent.id } });
    expect(oversell).toMatchObject({ status: 'OPEN', customerId: c.id, ownerSector: 'COMMERCIAL' });

    await prisma.inventoryMovement.create({ data: { titleId: title.id, qty: 5, reason: 'RECEIVED' } });
    expect((await entitlements.reserve(ent.id)).outcome).toBe('RESERVED');
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: oversell.id } })).status).toBe('RESOLVED');
    expect(await prisma.incidentAction.findFirst({ where: { incidentId: oversell.id } })).toMatchObject({ note: 'Copy reserved after restock', actorName: 'System' });
  });
});

describe('the customer card', () => {
  it('finds customers by e-mail or name within the user markets', async () => {
    const supUs = await user('sup@example.com', 'STAFF', 'SUPPORT', ['US']);
    await customer('US', 'maria.silva@example.com');
    await customer('BR', 'maria.souza@example.com');
    const found = await (await call('/customers?q=MARIA', supUs)).json();
    expect(found.map((c: { email: string }) => c.email)).toEqual(['maria.silva@example.com']);
    expect((await call('/customers?q=m', supUs)).status).toBe(400);
  });

  it('shows the customer problems and is out of reach for other markets', async () => {
    const mgr = await user('mgr@example.com', 'MANAGER');
    const supBr = await user('sup-br@example.com', 'STAFF', 'SUPPORT', ['BR']);
    const c = await customer('US', 'reader@example.com');
    await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: c.id });

    const card = await (await call(`/customers/${c.id}`, mgr)).json();
    expect(card).toMatchObject({ email: 'reader@example.com', market: 'US', address: { latest: null, shippable: null } });
    expect(card.problems).toHaveLength(1);
    expect(card.problems[0]).toMatchObject({ kind: 'FULFILLMENT_BLOCKED', ownerSector: 'REGISTRATION', status: 'OPEN' });
    expect((await call(`/customers/${c.id}`, supBr)).status).toBe(404);
  });

  it('registration fixes an address: stored, and the blocked shipments are released', async () => {
    const reg = await user('reg@example.com', 'STAFF', 'REGISTRATION');
    const log = await user('log@example.com', 'STAFF', 'LOGISTICS');
    const c = await customer('US', 'reader@example.com');
    const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: c.id });

    const missing = await post(`/customers/${c.id}/address`, { line1: '1 Main St', city: 'Austin', postalCode: '73301' }, reg);
    expect(missing.status).toBe(400);
    expect((await missing.json()).message).toContain('state');
    expect((await post(`/customers/${c.id}/address`, { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '73301' }, log)).status).toBe(403);

    const ok = await post(`/customers/${c.id}/address`, { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '73301' }, reg);
    expect(await ok.json()).toEqual({ saved: true, sandbox: false, resolved: 1 });
    expect(await prisma.address.findFirst({ where: { customerId: c.id } })).toMatchObject({ valid: true, country: 'US', region: 'TX' });
    expect((await prisma.incident.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('RESOLVED');
  });

  it('in the demo the address fix stays in the visitor sandbox', async () => {
    process.env.DEMO_PERSONAS = 'true';
    try {
      await seedPersonas(prisma);
      const persona = await prisma.user.findFirstOrThrow({ where: { name: 'Registration', isPersona: true } });
      const v = (await (await post('/auth/persona', { id: persona.id })).json()) as { token: string };
      const c = await customer('US', 'reader@example.com');
      const p = await problem({ market: 'US', causeCode: 'ADDRESS_INVALID', surfacedIn: 'LOGISTICS', kind: 'FULFILLMENT_BLOCKED', customerId: c.id });

      const res = await post(`/customers/${c.id}/address`, { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '73301' }, v.token);
      expect(await res.json()).toEqual({ saved: false, sandbox: true, resolved: 1 });
      expect(await prisma.address.count()).toBe(0);
      expect((await prisma.incident.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('OPEN');
      const card = await (await call(`/customers/${c.id}`, v.token)).json();
      expect(card.problems[0]).toMatchObject({ status: 'RESOLVED', changedByYou: true });
    } finally {
      delete process.env.DEMO_PERSONAS;
    }
  });
});
