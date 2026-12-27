import { INestApplication } from '@nestjs/common';
import { createServer, Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { PERSONAS, seedPersonas } from '../src/demo/personas.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { Provider } from '../src/generated/prisma/client.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let fake: Server;
let calls: { method: string; url: string; auth: string; body: Record<string, unknown> }[] = [];
let fakeStatus = 200;

beforeAll(async () => {
  // A stand-in for Re:amaze's API: records every request.
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization ?? '', body: raw ? JSON.parse(raw) : {} });
      res.writeHead(fakeStatus, { 'content-type': 'application/json' }).end(fakeStatus === 200 ? '{}' : '{"error":"slug not found"}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  ({ app, prisma, baseUrl } = await createTestApp());
});
afterAll(async () => {
  await app.close();
  fake.close();
});
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  calls = [];
  fakeStatus = 200;
  process.env.REAMAZE_API_BASE = `http://127.0.0.1:${(fake.address() as { port: number }).port}/api/v1`;
  process.env.REAMAZE_LOGIN_EMAIL = 'agent@example.com';
  process.env.REAMAZE_API_TOKEN = 'token-123';
});
afterEach(() => {
  delete process.env.REAMAZE_API_BASE;
  delete process.env.REAMAZE_LOGIN_EMAIL;
  delete process.env.REAMAZE_API_TOKEN;
});

async function staff(email: string, sector: 'SUPPORT' | 'FINANCE') {
  const auth = app.get(AuthService);
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role: 'STAFF', sector, markets: [] });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword('correct horse battery staple'), mustChangePassword: false } });
  return (await auth.login(email, 'correct horse battery staple')).token;
}
async function ticket(provider: Provider = 'REAMAZE', externalId = 'conv-123') {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: provider === 'AIRYS' ? 'BR' : 'US' } });
  const at = new Date('2027-01-10T10:00:00Z');
  return prisma.ticket.create({ data: { marketId: m.id, provider, externalId, channel: 'EMAIL', openedAt: at, sourceUpdatedAt: at } });
}
const post = (path: string, body: unknown, t: string) =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(body) });

describe('replying from the console', () => {
  it('a reply goes to the Re:amaze conversation as the agent, and "done" closes it there and here', async () => {
    const t = await staff('ana@example.com', 'SUPPORT');
    const tk = await ticket();
    const res = await post(`/conversations/${tk.id}/replies`, { body: 'Your replacement left today.', resolve: true }, t);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ applied: true, delivery: 'SENT', kind: 'REPLY', by: 'ana' });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/v1/conversations/conv-123/messages', 'PUT /api/v1/conversations/conv-123']);
    expect(calls[0].auth).toBe(`Basic ${Buffer.from('agent@example.com:token-123').toString('base64')}`);
    expect(calls[0].body).toMatchObject({ message: { body: 'Your replacement left today.', visibility: 0 } });
    expect((calls[0].body.message as { origin_id: string }).origin_id).toBeTruthy();
    expect(calls[1].body).toEqual({ conversation: { status: 2 } });
    const after = await prisma.ticket.findUniqueOrThrow({ where: { id: tk.id } });
    expect(after.status).toBe('RESOLVED');
    expect(after.firstResponseAt).not.toBeNull();
  });

  it('an internal note is visibility 1 and does not count as answering the customer', async () => {
    const t = await staff('ana@example.com', 'SUPPORT');
    const tk = await ticket();
    await post(`/conversations/${tk.id}/replies`, { kind: 'NOTE', body: 'Logistics confirmed the box left.' }, t);
    expect(calls[0].body).toMatchObject({ message: { visibility: 1 } });
    expect(await prisma.ticket.findUniqueOrThrow({ where: { id: tk.id } })).toMatchObject({ status: 'OPEN', firstResponseAt: null });
  });

  it('when Re:amaze refuses, the reply is kept as failed with the reason and the ticket does not move', async () => {
    const t = await staff('ana@example.com', 'SUPPORT');
    const tk = await ticket();
    fakeStatus = 422;
    const out = await (await post(`/conversations/${tk.id}/replies`, { body: 'Hello' }, t)).json();
    expect(out).toMatchObject({ delivery: 'FAILED' });
    expect(out.error).toContain('422');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: tk.id } })).status).toBe('OPEN');
  });

  it('kept here, never sent: Airys (no API), a simulated conversation, or Re:amaze not connected', async () => {
    const t = await staff('ana@example.com', 'SUPPORT');
    const airys = await ticket('AIRYS', 'airys-1');
    expect(await (await post(`/conversations/${airys.id}/replies`, { body: 'Oi' }, t)).json()).toMatchObject({ delivery: 'KEPT' });
    const sim = await ticket('REAMAZE', 'sim_tk_2027-01-10_x');
    expect(await (await post(`/conversations/${sim.id}/replies`, { body: 'Hi' }, t)).json()).toMatchObject({ delivery: 'KEPT' });
    delete process.env.REAMAZE_API_TOKEN;
    const real = await ticket('REAMAZE', 'conv-9');
    expect(await (await post(`/conversations/${real.id}/replies`, { body: 'Hi' }, t)).json()).toMatchObject({ delivery: 'KEPT' });
    expect(calls).toEqual([]);
  });

  it('only support answers; a demo guest sees the outcome and nothing is sent or stored', async () => {
    const finance = await staff('fin@example.com', 'FINANCE');
    const tk = await ticket();
    expect((await post(`/conversations/${tk.id}/replies`, { body: 'Hi' }, finance)).status).toBe(403);

    process.env.DEMO_PERSONAS = 'true';
    try {
      await seedPersonas(prisma);
      const persona = await prisma.user.findFirstOrThrow({ where: { email: PERSONAS.find((p) => p.name === 'Support (US)')!.email } });
      const { token } = await (await post('/auth/persona', { id: persona.id }, '')).json();
      expect(await (await post(`/conversations/${tk.id}/replies`, { body: 'Hi' }, token)).json()).toMatchObject({ applied: false, delivery: 'SENT' });
      expect(calls).toEqual([]);
      expect(await prisma.ticketReply.count()).toBe(0);
    } finally {
      delete process.env.DEMO_PERSONAS;
    }
  });
});
