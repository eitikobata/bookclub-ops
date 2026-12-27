import { INestApplication } from '@nestjs/common';
import { createServer, Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { PERSONAS, seedPersonas } from '../src/demo/personas.ts';
import { IncidentsService } from '../src/incidents/incidents.service.ts';
import { AlertsService } from '../src/integrations/slack/alerts.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { WeeklyReportService } from '../src/reports/weekly-report.service.ts';
import { createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let slack: Server;
let slackUrl: string;
let received: string[] = [];
let slackStatus = 200;

beforeAll(async () => {
  // A stand-in for Slack's incoming webhook: records each message.
  slack = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (slackStatus === 200) received.push(JSON.parse(body).text);
      res.writeHead(slackStatus).end(slackStatus === 200 ? 'ok' : 'error');
    });
  });
  await new Promise<void>((r) => slack.listen(0, '127.0.0.1', r));
  slackUrl = `http://127.0.0.1:${(slack.address() as { port: number }).port}/hook`;
  ({ app, prisma, baseUrl } = await createTestApp());
});
afterAll(async () => {
  await app.close();
  slack.close();
});
beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
  received = [];
  slackStatus = 200;
  process.env.SLACK_WEBHOOK_URL = slackUrl;
  process.env.APP_URL = 'https://ops.example.com';
});
afterEach(() => {
  delete process.env.SLACK_WEBHOOK_URL;
  delete process.env.SLACK_ALERTS;
  delete process.env.APP_URL;
});

async function token(email: string, sector: 'SUPPORT' | 'LOGISTICS') {
  const auth = app.get(AuthService);
  const { user } = await auth.createUser({ email, name: email.split('@')[0], role: 'STAFF', sector, markets: [] });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword('correct horse battery staple'), mustChangePassword: false } });
  return (await auth.login(email, 'correct horse battery staple')).token;
}
const ask = async (t: string, body: object) =>
  fetch(`${baseUrl}/handoffs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(body) });
async function customer() {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
  return prisma.customer.create({ data: { marketId: m.id, email: 'reader@example.com', name: 'Reader' } });
}

describe('Slack', () => {
  it('an urgent ask pings the channel the moment it is made; a normal one waits for the work list', async () => {
    const t = await token('ana@example.com', 'SUPPORT');
    const c = await customer();
    await ask(t, { toSector: 'LOGISTICS', ask: 'Confirm the replacement left today', dueHours: 24, customerId: c.id });
    expect(received).toEqual([]);
    await ask(t, { toSector: 'LOGISTICS', ask: 'Box is missing a book, customer is on the phone', dueHours: 4, customerId: c.id });
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('Urgent ask for Logistics');
    expect(received[0]).toContain('ana (Support)');
  });

  it('a demo guest\'s urgent ask stays in their sandbox and never reaches Slack', async () => {
    process.env.DEMO_PERSONAS = 'true';
    try {
      await seedPersonas(prisma);
      const persona = await prisma.user.findFirstOrThrow({ where: { email: PERSONAS.find((p) => p.name === 'Support (US)')!.email } });
      const res = await fetch(`${baseUrl}/auth/persona`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: persona.id }) });
      const { token: t } = await res.json();
      const c = await customer();
      expect((await ask(t, { toSector: 'LOGISTICS', ask: 'Box is missing a book', dueHours: 4, customerId: c.id })).status).toBe(201);
      expect(received).toEqual([]);
    } finally {
      delete process.env.DEMO_PERSONAS;
    }
  });

  it('late asks and costly problems go out once, with links into the console', async () => {
    const t = await token('ana@example.com', 'SUPPORT');
    const c = await customer();
    await ask(t, { toSector: 'LOGISTICS', ask: 'Where is the replacement?', dueHours: 24, customerId: c.id });
    await prisma.handoff.updateMany({ data: { dueAt: new Date(Date.now() - 3600_000) } });
    const m = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
    const inc = app.get(IncidentsService);
    const big = await inc.record({ marketId: m.id, kind: 'RESHIP', refId: 'r1', surfacedIn: 'LOGISTICS', causeCode: 'CARRIER_LOST', costCents: 9000, currency: 'USD' });
    await inc.record({ marketId: m.id, kind: 'RESHIP', refId: 'r2', surfacedIn: 'LOGISTICS', causeCode: 'CARRIER_LOST', costCents: 1500, currency: 'USD' });

    const alerts = app.get(AlertsService);
    expect(await alerts.check()).toMatchObject({ late: 1, costly: 1, sent: true });
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('1 ask is past the deadline');
    expect(received[0]).toContain(`<https://ops.example.com/app/#/problem/${big.id}|Lost by the carrier>: $90`);
    expect(received[0]).toContain(`<https://ops.example.com/app/#/customer/${c.id}|Reader>`);

    expect(await alerts.check()).toMatchObject({ late: 0, costly: 0, sent: false });
    expect(received).toHaveLength(1);
  });

  it('when Slack is down nothing is marked, so the next run tries again', async () => {
    const m = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
    await app.get(IncidentsService).record({ marketId: m.id, kind: 'RESHIP', refId: 'r1', surfacedIn: 'LOGISTICS', causeCode: 'CARRIER_LOST', costCents: 9000, currency: 'USD' });
    slackStatus = 500;
    expect(await app.get(AlertsService).check()).toMatchObject({ costly: 1, sent: false });
    slackStatus = 200;
    expect(await app.get(AlertsService).check()).toMatchObject({ costly: 1, sent: true });
  });

  it('SLACK_ALERTS=off keeps the channel quiet but the weekly report still goes', async () => {
    process.env.SLACK_ALERTS = 'off';
    const m = await prisma.market.findUniqueOrThrow({ where: { code: 'US' } });
    await app.get(IncidentsService).record({ marketId: m.id, kind: 'RESHIP', refId: 'r1', surfacedIn: 'LOGISTICS', causeCode: 'CARRIER_LOST', costCents: 9000, currency: 'USD' });
    expect(await app.get(AlertsService).check()).toMatchObject({ sent: false });
    expect(await app.get(WeeklyReportService).send()).toMatchObject({ sent: true });
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('*Week ');
  });
});
