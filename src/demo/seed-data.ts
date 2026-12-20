import { PrismaClient, Sector } from '../generated/prisma/client.ts';

export const CAUSES: { code: string; originSector: Sector; description: string }[] = [
  { code: 'OVERSELL', originSector: 'COMMERCIAL', description: 'Entitlement granted without available stock' },
  { code: 'PLAN_MISMATCH', originSector: 'COMMERCIAL', description: 'Granted entitlements differ from what the plan promised' },
  { code: 'ADDRESS_INVALID', originSector: 'REGISTRATION', description: 'Incomplete or invalid address on file' },
  { code: 'BATCH_LATE', originSector: 'LOGISTICS', description: 'Batch dispatched after the cycle window' },
  { code: 'WRONG_ITEM', originSector: 'LOGISTICS', description: 'Wrong title in the package' },
  { code: 'STOCK_DRIFT', originSector: 'LOGISTICS', description: 'System balance differs from physical count' },
  { code: 'PAYMENT_FAILED', originSector: 'FINANCE', description: 'Charge declined' },
  { code: 'WRONG_INFO', originSector: 'SUPPORT', description: 'Customer was given wrong information' },
  { code: 'CUSTOMS', originSector: 'EXTERNAL', description: 'Held at customs' },
  { code: 'CARRIER_LOST', originSector: 'EXTERNAL', description: 'Lost by the carrier' },
  { code: 'CARRIER_DAMAGED', originSector: 'EXTERNAL', description: 'Damaged in transit by the carrier' },
  { code: 'CUSTOMER_CHOICE', originSector: 'EXTERNAL', description: 'Canceled without saying why' },
  // Why members leave, as they say it. Only some of it is something a team can act on.
  { code: 'CANCEL_PRICE', originSector: 'COMMERCIAL', description: 'Canceled: too expensive' },
  { code: 'CANCEL_CURATION', originSector: 'COMMERCIAL', description: 'Canceled: did not like the book picks' },
  { code: 'CANCEL_BACKLOG', originSector: 'COMMERCIAL', description: 'Canceled: books piling up unread' },
  { code: 'CANCEL_DELIVERY', originSector: 'LOGISTICS', description: 'Canceled: deliveries late or unreliable' },
  { code: 'CANCEL_LIFE_EVENT', originSector: 'EXTERNAL', description: 'Canceled: personal circumstances' },
];

/** Fictional company: 2 markets, 3 clubs, plans, cycles, stock and the cause catalog. Idempotent. */
export async function seedDemo(prisma: PrismaClient) {
  for (const c of CAUSES) {
    await prisma.cause.upsert({ where: { code: c.code }, update: c, create: c });
  }

  const us = await prisma.market.upsert({
    where: { code: 'US' },
    update: {},
    create: { code: 'US', currency: 'USD', timezone: 'America/New_York' },
  });
  const br = await prisma.market.upsert({
    where: { code: 'BR' },
    update: {},
    create: { code: 'BR', currency: 'BRL', timezone: 'America/Sao_Paulo' },
  });

  const clubs = await Promise.all(
    [
      { slug: 'agora', name: 'Agora: philosophy classics' },
      { slug: 'longitude', name: 'Longitude: travel and adventure' },
      { slug: 'nocturne', name: 'Nocturne: mystery and suspense' },
    ].map((c) => prisma.club.upsert({ where: { slug: c.slug }, update: { name: c.name }, create: c })),
  );

  const titles: Record<string, string[]> = {};
  for (const club of clubs) {
    titles[club.slug] = [];
    for (let i = 1; i <= 4; i++) {
      const sku = `${club.slug.toUpperCase()}-${String(i).padStart(3, '0')}`;
      const t = await prisma.title.upsert({
        where: { sku },
        update: {},
        create: { sku, name: `${club.slug} vol. ${i}` },
      });
      titles[club.slug].push(t.id);
      const hasStock = await prisma.inventoryMovement.count({ where: { titleId: t.id } });
      if (!hasStock) {
        // vol. 3 starts with low stock so the demo produces oversells
        await prisma.inventoryMovement.create({
          data: { titleId: t.id, qty: i === 3 ? 5 : 200, reason: 'RECEIVED', note: 'initial load (seed)' },
        });
      }
    }
  }

  // Monthly plans in both markets, yearly only in US.
  const prices = { US: { MONTH: 2900, YEAR: 29900 }, BR: { MONTH: 8990, YEAR: 0 } } as const;
  for (const club of clubs) {
    for (const market of [us, br]) {
      const intervals = market.code === 'US' ? (['MONTH', 'YEAR'] as const) : (['MONTH'] as const);
      for (const interval of intervals) {
        const name = `${club.slug}-${market.code}-${interval}`.toLowerCase();
        let plan = await prisma.plan.findFirst({ where: { clubId: club.id, marketId: market.id, name } });
        plan ??= await prisma.plan.create({ data: { clubId: club.id, marketId: market.id, name } });
        await prisma.planVersion.upsert({
          where: { planId_version: { planId: plan.id, version: 1 } },
          update: {},
          create: {
            planId: plan.id,
            version: 1,
            priceCents: prices[market.code][interval],
            interval,
            validFrom: new Date('2026-01-01T00:00:00Z'),
            benefits: { create: [{ kind: 'CYCLE' }] },
          },
        });
      }

      // Cycles 1-3 (Jan-Mar 2027); cycle 3 title is still to be announced.
      for (let n = 1; n <= 3; n++) {
        const startsAt = new Date(Date.UTC(2027, n - 1, 1));
        const endsAt = new Date(Date.UTC(2027, n, 0, 23, 59, 59));
        await prisma.cycle.upsert({
          where: { clubId_marketId_number: { clubId: club.id, marketId: market.id, number: n } },
          update: {},
          create: {
            clubId: club.id,
            marketId: market.id,
            number: n,
            startsAt,
            endsAt,
            titleId: n < 3 ? titles[club.slug][n] : null,
          },
        });
      }
    }
  }

  return {
    markets: await prisma.market.count(),
    clubs: await prisma.club.count(),
    titles: await prisma.title.count(),
    plans: await prisma.plan.count(),
    cycles: await prisma.cycle.count(),
    causes: await prisma.cause.count(),
  };
}
