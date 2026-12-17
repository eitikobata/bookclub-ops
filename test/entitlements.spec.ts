import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { makeServices, resetDb, scenario } from './helpers.ts';

const { prisma, entitlements, inventory } = makeServices();

beforeEach(() => resetDb(prisma));
afterAll(() => prisma.$disconnect());

describe('entitlement reservation', () => {
  it('reserves when in stock and lowers availability', async () => {
    const s = await scenario(prisma, 2);
    const ent = await s.newEntitlement();

    const res = await entitlements.reserve(ent.id);

    expect(res).toEqual({ outcome: 'RESERVED', available: 1 });
    expect(await inventory.position(s.title.id)).toMatchObject({ onHand: 2, reserved: 1, available: 1 });
    expect(await prisma.incident.count()).toBe(0);
  });

  it('out of stock: BACKORDER plus an OVERSELL incident originating in COMMERCIAL', async () => {
    const s = await scenario(prisma, 0);
    const ent = await s.newEntitlement();

    const res = await entitlements.reserve(ent.id);

    expect(res.outcome).toBe('BACKORDER');
    const incident = await prisma.incident.findFirstOrThrow();
    expect(incident).toMatchObject({
      kind: 'OVERSELL',
      refId: ent.id,
      surfacedIn: 'LOGISTICS',
      originSector: 'COMMERCIAL',
      classifiedBy: 'RULE',
      currency: 'USD',
    });
    expect((await prisma.entitlement.findUniqueOrThrow({ where: { id: ent.id } })).status).toBe('BACKORDER');
  });

  it('never reserves the same entitlement twice', async () => {
    const s = await scenario(prisma, 5);
    const ent = await s.newEntitlement();

    await entitlements.reserve(ent.id);
    const again = await entitlements.reserve(ent.id);

    expect(again).toEqual({ outcome: 'SKIPPED', reason: 'status RESERVED' });
    expect((await inventory.position(s.title.id)).reserved).toBe(1);
  });

  it('skips an entitlement whose title is not defined yet', async () => {
    const s = await scenario(prisma, 5);
    const ent = await prisma.entitlement.create({
      data: { customerId: s.customer.id, source: 'SUBSCRIPTION', sourceId: 'sub-1' },
    });

    expect(await entitlements.reserve(ent.id)).toEqual({ outcome: 'SKIPPED', reason: 'title not defined' });
    expect(await prisma.incident.count()).toBe(0);
  });

  it('race for the last copies: 10 concurrent reservations, 3 in stock -> 3 RESERVED, 7 BACKORDER', async () => {
    const s = await scenario(prisma, 3);
    const ents = await Promise.all(Array.from({ length: 10 }, () => s.newEntitlement()));

    const results = await Promise.all(ents.map((e) => entitlements.reserve(e.id)));

    const reserved = results.filter((r) => r.outcome === 'RESERVED').length;
    const backorder = results.filter((r) => r.outcome === 'BACKORDER').length;
    expect({ reserved, backorder }).toEqual({ reserved: 3, backorder: 7 });
    expect(await inventory.position(s.title.id)).toMatchObject({ onHand: 3, reserved: 3, available: 0 });
    expect(await prisma.incident.count({ where: { kind: 'OVERSELL' } })).toBe(7);
  });
});
