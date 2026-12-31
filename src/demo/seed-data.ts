import { PrismaClient, Sector } from '../generated/prisma/client.ts';
import { seedSupportContent } from '../support/support-content.ts';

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
  await seedSupportContent(prisma);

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
          data: { titleId: t.id, qty: i === 3 ? 2 : 200, reason: 'RECEIVED', note: 'initial load (seed)' },
        });
      }
    }
  }

  // Books the club released before these cycles (the patron pack) and extras sold as add-ons.
  // Other SKU prefixes on purpose: curation picks cycle titles from the CLUB-nnn series only.
  const backlist: Record<string, string[]> = {};
  const extras: Record<string, string[]> = {};
  for (const club of clubs) {
    backlist[club.slug] = [];
    extras[club.slug] = [];
    for (const [list, prefix, label, count] of [
      [backlist, 'BL', 'backlist', 3],
      [extras, 'EX', 'extra', 3],
    ] as const) {
      for (let i = 1; i <= count; i++) {
        const sku = `${prefix}-${club.slug.toUpperCase()}-${String(i).padStart(2, '0')}`;
        const t = await prisma.title.upsert({ where: { sku }, update: {}, create: { sku, name: `${club.slug} ${label} ${i}` } });
        list[club.slug].push(t.id);
        if (!(await prisma.inventoryMovement.count({ where: { titleId: t.id } }))) {
          // backlist 2 is nearly out of print: some patron packs have to go out in two parts
          const qty = prefix === 'BL' && i === 2 ? 1 : prefix === 'BL' ? 60 : 100;
          await prisma.inventoryMovement.create({ data: { titleId: t.id, qty, reason: 'RECEIVED', note: 'initial load (seed)' } });
        }
      }
    }
  }
  const addOnPrice: Record<'US' | 'BR', number> = { US: 1900, BR: 5990 };

  // Terms per market: longer prepaid terms cost less per month. Patron is the supporter plan:
  // yearly, pricier, with the club's released books as a pack and every add-on included.
  type Offer = { key: string; interval: 'MONTH' | 'YEAR' | 'TWO_YEARS' | 'THREE_YEARS'; tier: 'STANDARD' | 'PATRON'; priceCents: number };
  const offers: Record<'US' | 'BR', Offer[]> = {
    US: [
      { key: 'month', interval: 'MONTH', tier: 'STANDARD', priceCents: 2900 },
      { key: 'year', interval: 'YEAR', tier: 'STANDARD', priceCents: 29900 },
      { key: 'two_years', interval: 'TWO_YEARS', tier: 'STANDARD', priceCents: 54900 },
      { key: 'three_years', interval: 'THREE_YEARS', tier: 'STANDARD', priceCents: 77900 },
      { key: 'patron', interval: 'YEAR', tier: 'PATRON', priceCents: 59900 },
    ],
    BR: [
      { key: 'month', interval: 'MONTH', tier: 'STANDARD', priceCents: 8990 },
      { key: 'year', interval: 'YEAR', tier: 'STANDARD', priceCents: 89900 },
      { key: 'patron', interval: 'YEAR', tier: 'PATRON', priceCents: 179900 },
    ],
  };
  for (const club of clubs) {
    for (const market of [us, br]) {
      for (const offer of offers[market.code]) {
        const { interval } = offer;
        // Monthly and yearly keep the names they were first seeded with (agora-us-month).
        const name = `${club.slug}-${market.code}-${offer.key}`.toLowerCase().replace(/_/g, '-');
        let plan = await prisma.plan.findFirst({ where: { clubId: club.id, marketId: market.id, name } });
        plan ??= await prisma.plan.create({ data: { clubId: club.id, marketId: market.id, name, tier: offer.tier } });
        const version = await prisma.planVersion.upsert({
          where: { planId_version: { planId: plan.id, version: 1 } },
          update: {},
          create: {
            planId: plan.id,
            version: 1,
            priceCents: offer.priceCents,
            interval,
            validFrom: new Date('2026-01-01T00:00:00Z'),
            benefits: { create: [{ kind: 'CYCLE' }] },
          },
        });
        if (offer.tier === 'PATRON' && !(await prisma.planBenefit.count({ where: { planVersionId: version.id, kind: 'BONUS' } }))) {
          await prisma.planBenefit.createMany({ data: backlist[club.slug].map((titleId) => ({ planVersionId: version.id, kind: 'BONUS' as const, titleId })) });
        }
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
            addOnTitleId: extras[club.slug][(n - 1) % extras[club.slug].length],
            addOnPriceCents: addOnPrice[market.code],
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
