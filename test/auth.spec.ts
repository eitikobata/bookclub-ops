import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService, LOCK_MINUTES, MAX_FAILED_LOGINS, SESSION_HOURS } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { PERSONAS, seedPersonas } from '../src/demo/personas.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { MarketCode, Role, Sector } from '../src/generated/prisma/client.ts';
import { ownerOf } from '../src/incidents/incidents.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let auth: AuthService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  auth = app.get(AuthService);
});
afterAll(() => app.close());
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
});

const PASSWORD = 'correct horse battery staple';

/** A ready user (password known, already changed) and their token. */
async function user(email: string, role: Role, sector: Sector | null = null, markets: MarketCode[] = []) {
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role, sector, markets });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(PASSWORD), mustChangePassword: false } });
  const { token } = await auth.login(email, PASSWORD);
  return { id: user.id, token };
}

const call = (path: string, token?: string, init: RequestInit = {}) =>
  fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
const post = (path: string, body: unknown, token?: string) => call(path, token, { method: 'POST', body: JSON.stringify(body) });

describe('signing in', () => {
  it('returns an opaque token stored only as a hash, and /auth/me answers with the user', async () => {
    await user('ana@example.com', 'MANAGER');
    const res = await post('/auth/login', { email: ' ANA@example.com ', password: PASSWORD });
    expect(res.status).toBe(200);
    const { token, user: me } = await res.json();
    expect(me).toMatchObject({ email: 'ana@example.com', role: 'MANAGER' });
    expect(me.passwordHash).toBeUndefined();

    const sessions = await prisma.session.findMany();
    expect(sessions.some((s) => s.tokenHash === token)).toBe(false);
    expect(await (await call('/auth/me', token)).json()).toMatchObject({ email: 'ana@example.com' });
  });

  it('gives the same answer for an unknown e-mail and a wrong password', async () => {
    await user('bia@example.com', 'MANAGER');
    const unknown = await post('/auth/login', { email: 'nobody@example.com', password: PASSWORD });
    const wrong = await post('/auth/login', { email: 'bia@example.com', password: 'not the password' });
    expect([unknown.status, wrong.status]).toEqual([401, 401]);
    expect((await unknown.json()).message).toBe((await wrong.json()).message);
  });

  it('an unknown e-mail takes as long as a wrong password, so timing does not reveal who has an account', async () => {
    await user('time@example.com', 'MANAGER');
    const median = async (email: string) => {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t = performance.now();
        await auth.login(email, 'wrong password').catch(() => undefined);
        times.push(performance.now() - t);
      }
      return times.sort((a, b) => a - b)[2];
    };
    await median('nobody@example.com'); // warm up the dummy hash
    const unknown = await median('nobody@example.com');
    const wrong = await median('time@example.com');
    // Both run one scrypt; without it the unknown path would be ~100x faster.
    expect(unknown).toBeGreaterThan(wrong * 0.4);
    // Wrong attempts above were counted; clear them so other assertions are not affected.
    await prisma.user.update({ where: { email: 'time@example.com' }, data: { failedLogins: 0, lockedUntil: null } });
  });

  it(`locks the account for ${LOCK_MINUTES} minutes after ${MAX_FAILED_LOGINS} wrong passwords, even for the right one`, async () => {
    await user('cris@example.com', 'MANAGER');
    const t0 = new Date();
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) await expect(auth.login('cris@example.com', 'wrong', t0)).rejects.toThrow();
    await expect(auth.login('cris@example.com', PASSWORD, new Date(t0.getTime() + 60_000))).rejects.toMatchObject({ status: 429 });
    await expect(auth.login('cris@example.com', PASSWORD, new Date(t0.getTime() + (LOCK_MINUTES + 1) * 60_000))).resolves.toHaveProperty('token');
  });

  it('a successful login resets the count of wrong attempts', async () => {
    await user('dani@example.com', 'MANAGER');
    for (let i = 0; i < MAX_FAILED_LOGINS - 1; i++) await expect(auth.login('dani@example.com', 'wrong')).rejects.toThrow();
    await auth.login('dani@example.com', PASSWORD);
    await expect(auth.login('dani@example.com', 'wrong')).rejects.toMatchObject({ status: 401 });
    await expect(auth.login('dani@example.com', PASSWORD)).resolves.toHaveProperty('token');
  });

  it(`sessions end after ${SESSION_HOURS} hours and on logout`, async () => {
    const { token } = await user('edu@example.com', 'MANAGER');
    expect(await auth.authenticate(token, new Date(Date.now() + (SESSION_HOURS + 1) * 3600_000))).toBeNull();

    expect((await call('/auth/logout', token, { method: 'POST' })).status).toBe(204);
    expect((await call('/auth/me', token)).status).toBe(401);
  });

  it('rejects requests without a valid bearer token', async () => {
    expect((await call('/incidents')).status).toBe(401);
    expect((await call('/incidents', 'made-up-token')).status).toBe(401);
  });
});

describe('temporary passwords', () => {
  it('blocks everything but /auth/me and the password change until the temporary password is replaced', async () => {
    const admin = await user('root@example.com', 'ADMIN');
    const created = await (await post('/users', { email: 'new@example.com', name: 'New', role: 'MANAGER' }, admin.token)).json();
    expect(created.temporaryPassword).toEqual(expect.any(String));

    const { token } = await (await post('/auth/login', { email: 'new@example.com', password: created.temporaryPassword })).json();
    expect((await call('/auth/me', token)).status).toBe(200);
    expect((await call('/incidents', token)).status).toBe(403);

    expect((await post('/auth/password', { current: 'wrong', next: PASSWORD }, token)).status).toBe(401);
    expect((await post('/auth/password', { current: created.temporaryPassword, next: 'short' }, token)).status).toBe(400);
    expect((await post('/auth/password', { current: created.temporaryPassword, next: created.temporaryPassword }, token)).status).toBe(400);
    expect((await post('/auth/password', { current: created.temporaryPassword, next: PASSWORD }, token)).status).toBe(204);

    expect((await call('/incidents', token)).status).toBe(200);
  });

  it('changing the password ends every other session of that user', async () => {
    const { token: first } = await user('fe@example.com', 'MANAGER');
    const { token: second } = await auth.login('fe@example.com', PASSWORD);
    expect((await post('/auth/password', { current: PASSWORD, next: 'another long passphrase' }, second)).status).toBe(204);
    expect((await call('/auth/me', first)).status).toBe(401);
    expect((await call('/auth/me', second)).status).toBe(200);
  });
});

describe('user management', () => {
  it('only an admin manages users', async () => {
    const manager = await user('gil@example.com', 'MANAGER');
    expect((await call('/users', manager.token)).status).toBe(403);
    expect((await post('/users', { email: 'x@example.com', name: 'X', role: 'ADMIN' }, manager.token)).status).toBe(403);
  });

  it('validates role, sector and e-mail', async () => {
    const admin = await user('hal@example.com', 'ADMIN');
    const create = (body: object) => post('/users', body, admin.token);
    expect((await create({ email: 'a@example.com', name: 'A', role: 'STAFF' })).status).toBe(400);
    expect((await create({ email: 'a@example.com', name: 'A', role: 'STAFF', sector: 'EXTERNAL' })).status).toBe(400);
    expect((await create({ email: 'not-an-email', name: 'A', role: 'MANAGER' })).status).toBe(400);
    expect((await create({ email: 'a@example.com', name: 'A', role: 'MANAGER', markets: ['XX'] })).status).toBe(400);
    expect((await create({ email: 'a@example.com', name: 'A', role: 'MANAGER', sector: 'FINANCE' })).status).toBe(201);
    expect(await prisma.user.findUniqueOrThrow({ where: { email: 'a@example.com' } })).toMatchObject({ sector: null }); // managers see every sector
    expect((await create({ email: 'A@example.com', name: 'A', role: 'MANAGER' })).status).toBe(409);
  });

  it('deactivating a user ends their sessions at once and blocks new logins', async () => {
    const admin = await user('ivo@example.com', 'ADMIN');
    const staff = await user('jo@example.com', 'STAFF', 'LOGISTICS');
    const res = await call(`/users/${staff.id}`, admin.token, { method: 'PATCH', body: JSON.stringify({ active: false }) });
    expect(res.status).toBe(200);
    expect((await call('/auth/me', staff.token)).status).toBe(401);
    expect((await post('/auth/login', { email: 'jo@example.com', password: PASSWORD })).status).toBe(401);
  });

  it('refuses to demote or deactivate the last active admin', async () => {
    const admin = await user('kai@example.com', 'ADMIN');
    const patch = (body: object) => call(`/users/${admin.id}`, admin.token, { method: 'PATCH', body: JSON.stringify(body) });
    expect((await patch({ role: 'MANAGER' })).status).toBe(409);
    expect((await patch({ active: false })).status).toBe(409);
    await user('lia@example.com', 'ADMIN');
    expect((await patch({ role: 'MANAGER' })).status).toBe(200);
  });
});

describe('what each person sees', () => {
  async function incident(market: MarketCode, causeCode: string, surfacedIn: Sector, costCents = 100) {
    const m = await prisma.market.findUniqueOrThrow({ where: { code: market } });
    const cause = await prisma.cause.findUniqueOrThrow({ where: { code: causeCode } });
    return prisma.incident.create({
      data: {
        marketId: m.id,
        kind: 'TICKET',
        refId: `${market}-${causeCode}-${surfacedIn}`,
        surfacedIn,
        causeCode,
        originSector: cause.originSector,
        ownerSector: ownerOf(cause.originSector, surfacedIn),
        costCents,
        currency: m.currency,
        at: new Date('2027-01-10T00:00:00Z'),
      },
    });
  }
  const JAN = 'from=2027-01-01&to=2027-02-01';

  beforeEach(async () => {
    await incident('US', 'BATCH_LATE', 'SUPPORT'); // logistics caused, support received
    await incident('BR', 'BATCH_LATE', 'SUPPORT');
    await incident('BR', 'CARRIER_LOST', 'LOGISTICS'); // external caused, logistics received
    await incident('BR', 'PAYMENT_FAILED', 'FINANCE'); // finance only
  });

  it('a staff member sees what their sector caused or received, only in their markets', async () => {
    const { token } = await user('lu@example.com', 'STAFF', 'LOGISTICS', ['BR']);
    const view = await (await call(`/incidents?${JAN}`, token)).json();
    expect(view.scope).toEqual({ sector: 'LOGISTICS', markets: ['BR'] });
    expect(view.total).toBe(2);
    expect(view.byCause.map((c: { cause: string; relation: string }) => `${c.cause}:${c.relation}`).sort()).toEqual(['BATCH_LATE:ORIGINATED', 'CARRIER_LOST:SURFACED']);
    expect(view.recent.every((r: { market: string }) => r.market === 'BR')).toBe(true);
  });

  it('a staff member cannot widen their view with ?sector=', async () => {
    const { token } = await user('max@example.com', 'STAFF', 'LOGISTICS', ['BR']);
    const view = await (await call(`/incidents?${JAN}&sector=FINANCE`, token)).json();
    expect(view.scope.sector).toBe('LOGISTICS');
    expect(view.byCause.some((c: { cause: string }) => c.cause === 'PAYMENT_FAILED')).toBe(false);
  });

  it('management sees every sector, or one on request', async () => {
    const { token } = await user('nia@example.com', 'MANAGER');
    expect((await (await call(`/incidents?${JAN}`, token)).json()).total).toBe(4);
    const finance = await (await call(`/incidents?${JAN}&sector=FINANCE`, token)).json();
    expect(finance.byCause).toEqual([expect.objectContaining({ cause: 'PAYMENT_FAILED', relation: 'BOTH', count: 1 })]);
    expect((await call(`/incidents?${JAN}&sector=NOPE`, token)).status).toBe(400);

    // Origin -> where it landed, costed in USD (BRL at the demo rate), for the flow diagram.
    const all = await (await call(`/incidents?${JAN}`, token)).json();
    const rate = Number(process.env.FX_BRL_USD ?? 0.18);
    expect(all.flows).toEqual(
      expect.arrayContaining([
        { from: 'LOGISTICS', to: 'SUPPORT', count: 2, costUsdCents: 100 + Math.round(100 * rate) },
        { from: 'EXTERNAL', to: 'LOGISTICS', count: 1, costUsdCents: Math.round(100 * rate) },
        { from: 'FINANCE', to: 'FINANCE', count: 1, costUsdCents: Math.round(100 * rate) },
      ]),
    );
    expect(all.flows).toHaveLength(3);
  });

  it('every signed-in user can read the cause catalog', async () => {
    const { token } = await user('cat@example.com', 'STAFF', 'FINANCE');
    expect((await call('/causes')).status).toBe(401);
    const causes = await (await call('/causes', token)).json();
    expect(causes).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CARRIER_LOST', originSector: 'EXTERNAL', description: expect.any(String) })]));
  });

  it('only management opens the overview', async () => {
    const staff = await user('ot@example.com', 'STAFF', 'FINANCE');
    const manager = await user('pia@example.com', 'MANAGER');
    expect((await call(`/metrics?${JAN}`, staff.token)).status).toBe(403);
    const res = await call(`/metrics?${JAN}`, manager.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('incidents');
    expect((await call('/metrics?from=2027-02-01&to=2027-01-01', manager.token)).status).toBe(400);
  });

  it('the ticket queue is for support (and management), limited to their markets', async () => {
    const br = await prisma.market.findUniqueOrThrow({ where: { code: 'BR' } });
    const us = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
    const base = { channel: 'EMAIL' as const, openedAt: new Date('2027-01-10T00:00:00Z'), sourceUpdatedAt: new Date('2027-01-10T00:00:00Z') };
    await prisma.ticket.create({ data: { ...base, marketId: br.id, provider: 'AIRYS', externalId: 'br-open' } });
    await prisma.ticket.create({ data: { ...base, marketId: us.id, provider: 'REAMAZE', externalId: 'us-open' } });
    await prisma.ticket.create({ data: { ...base, marketId: br.id, provider: 'AIRYS', externalId: 'br-done', status: 'RESOLVED' } });

    const logistics = await user('quin@example.com', 'STAFF', 'LOGISTICS');
    expect((await call('/tickets', logistics.token)).status).toBe(403);

    const support = await user('rui@example.com', 'STAFF', 'SUPPORT', ['BR']);
    const open = await (await call('/tickets', support.token)).json();
    expect(open.map((t: { externalId: string }) => t.externalId)).toEqual(['br-open']);
    const done = await (await call('/tickets?status=RESOLVED', support.token)).json();
    expect(done.map((t: { externalId: string }) => t.externalId)).toEqual(['br-done']);

    const manager = await user('sol@example.com', 'MANAGER');
    expect((await (await call('/tickets', manager.token)).json()).length).toBe(2);
  });
});

describe('demo personas', () => {
  const withPersonas = async (fn: () => Promise<void>) => {
    process.env.DEMO_PERSONAS = 'true';
    try {
      await fn();
    } finally {
      delete process.env.DEMO_PERSONAS;
    }
  };

  it('do not exist outside the demo', async () => {
    await seedPersonas(prisma);
    const someone = await prisma.user.findFirstOrThrow({ where: { isPersona: true } });
    expect((await call('/auth/personas')).status).toBe(404);
    expect((await post('/auth/persona', { id: someone.id })).status).toBe(404);
  });

  it('a visitor picks a role and sees exactly what that role sees, without a password', async () => {
    await withPersonas(async () => {
      await seedPersonas(prisma);
      await seedPersonas(prisma); // idempotent
      const list = await (await call('/auth/personas')).json();
      expect(list).toHaveLength(PERSONAS.length);
      expect(list.some((p: { role: string }) => p.role === 'ADMIN')).toBe(false);

      const logistics = list.find((p: { name: string }) => p.name === 'Logistics');
      const res = await post('/auth/persona', { id: logistics.id });
      expect(res.status).toBe(200);
      const { token, user: me } = await res.json();
      expect(me).toMatchObject({ isPersona: true, role: 'STAFF', sector: 'LOGISTICS' });

      expect((await (await call('/incidents', token)).json()).scope.sector).toBe('LOGISTICS');
      expect((await call('/tickets', token)).status).toBe(403);
      expect((await call('/users', token)).status).toBe(403);
    });
  });

  it('the picker never opens a real account, nor a persona turned admin', async () => {
    await withPersonas(async () => {
      await seedPersonas(prisma);
      const real = await user('real@example.com', 'MANAGER');
      expect((await post('/auth/persona', { id: real.id })).status).toBe(404);

      const persona = await prisma.user.findFirstOrThrow({ where: { isPersona: true } });
      await prisma.user.update({ where: { id: persona.id }, data: { role: 'ADMIN', sector: null } });
      expect((await post('/auth/persona', { id: persona.id })).status).toBe(404);
      expect((await post('/auth/persona', {})).status).toBe(404);
    });
  });
});

describe('rate limit on sign-in', () => {
  it('lets a person through and stops a script with 429', async () => {
    const { RateLimiter } = await import('../src/common/rate-limit.ts');
    const limiter = new RateLimiter(3, 60_000);
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) limiter.hit('1.2.3.4', t);
    expect(() => limiter.hit('1.2.3.4', t)).toThrow('too many attempts');
    expect(() => limiter.hit('5.6.7.8', t)).not.toThrow(); // another client is not affected
    expect(() => limiter.hit('1.2.3.4', t + 60_000)).not.toThrow(); // the window resets
  });
});
