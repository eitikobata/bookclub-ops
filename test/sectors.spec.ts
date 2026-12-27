import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service.ts';
import { hashPassword } from '../src/auth/password.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { MarketCode, Role, Sector } from '../src/generated/prisma/client.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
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
  const { user } = await auth.createUser({ email, name: email, role, sector, markets });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword('correct horse battery staple'), mustChangePassword: false } });
  return (await auth.login(email, 'correct horse battery staple')).token;
}
const get = (path: string, t: string) => fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${t}` } });

async function customer(market: MarketCode, email: string) {
  const m = await prisma.market.findUniqueOrThrow({ where: { code: market } });
  return prisma.customer.create({ data: { marketId: m.id, email, name: email } });
}

describe('sector numbers', () => {
  it('logistics: stock lowest first, flags low titles and counts who waits for stock; packages per market', async () => {
    const log = await token('log@example.com', 'STAFF', 'LOGISTICS', ['US']);
    const low = await prisma.title.create({ data: { sku: 'LOW-1', name: 'Low' } });
    const plenty = await prisma.title.create({ data: { sku: 'MANY-1', name: 'Many' } });
    await prisma.inventoryMovement.createMany({ data: [{ titleId: low.id, qty: 1, reason: 'RECEIVED' }, { titleId: plenty.id, qty: 80, reason: 'RECEIVED' }] });
    const c = await customer('US', 'reader@example.com');
    await prisma.entitlement.create({ data: { customerId: c.id, source: 'PURCHASE', sourceId: 'o1', titleId: low.id, status: 'BACKORDER' } });
    await prisma.entitlement.create({ data: { customerId: c.id, source: 'PURCHASE', sourceId: 'o2', titleId: plenty.id, status: 'RESERVED' } });
    await prisma.shipment.createMany({
      data: [
        { customerId: c.id, status: 'DELIVERED', addressSnapshot: {} },
        { customerId: c.id, status: 'LOST', addressSnapshot: {} },
        { customerId: c.id, status: 'IN_TRANSIT', addressSnapshot: {}, createdAt: new Date('2000-01-01') },
      ],
    });

    const body = await (await get('/sectors/logistics', log)).json();
    const mine = body.stock.filter((s: { sku: string }) => ['LOW-1', 'MANY-1'].includes(s.sku));
    expect(mine.map((s: { sku: string }) => s.sku)).toEqual(['LOW-1', 'MANY-1']);
    expect(mine[0]).toMatchObject({ available: 1, waitingForStock: 1, low: true });
    expect(mine[1]).toMatchObject({ onHand: 80, reserved: 1, available: 79, low: false });
    expect(body.stock[0].sku).toBe('LOW-1'); // the most urgent title comes first
    expect(body.deliveries).toEqual([
      // the 2000 package is outside the 30 days but still counted as stuck
      { market: 'US', shipped: 2, delivered: 1, inTransit: 0, lost: 1, returned: 0, stuckInTransit: 1, failureRate: 50 },
    ]);
  });

  it('finance: money at risk from overdue subscriptions, monthly equivalent for yearly plans', async () => {
    const fin = await token('fin@example.com', 'STAFF', 'FINANCE', ['US']);
    const c = await customer('US', 'reader@example.com');
    const plans = await prisma.planVersion.findMany({ where: { plan: { market: { code: 'US' } } }, orderBy: { priceCents: 'asc' } });
    const month = plans.find((p) => p.interval === 'MONTH')!;
    const year = plans.find((p) => p.interval === 'YEAR')!;
    for (const pv of [month, year]) {
      await prisma.subscription.create({ data: { customerId: c.id, planVersionId: pv.id, provider: 'STRIPE', externalId: `sub-${pv.id}`, status: 'PAST_DUE' } });
    }
    const body = await (await get('/sectors/finance', fin)).json();
    expect(body.markets).toHaveLength(1);
    expect(body.markets[0]).toMatchObject({ market: 'US', atRiskMonthlyCents: month.priceCents + Math.round(year.priceCents / 12), recoveryRate: null });
    expect(body.markets[0].pastDue).toHaveLength(2);
  });

  it('each sector sees its own numbers; management sees both', async () => {
    const log = await token('log@example.com', 'STAFF', 'LOGISTICS');
    const mgr = await token('mgr@example.com', 'MANAGER');
    expect((await get('/sectors/finance', log)).status).toBe(403);
    expect((await get('/sectors/logistics', mgr)).status).toBe(200);
    expect((await get('/sectors/finance', mgr)).status).toBe(200);
  });
});
