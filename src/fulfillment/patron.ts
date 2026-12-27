import { Prisma } from '../generated/prisma/client.ts';

type Tx = Prisma.TransactionClient;

/**
 * Patron plan, as the demo company sells it (to be confirmed against the real offer): a yearly
 * plan at a higher price that comes with a pack of books the club already released (the plan's
 * BONUS benefits) and every cycle's add-on included, the extra book other members buy on top.
 */

/** The patron pack: the plan's BONUS titles, granted once per subscription (renewals do not repeat it). */
export async function grantPatronPack(tx: Tx, subscriptionId: string): Promise<string[]> {
  const sub = await tx.subscription.findUniqueOrThrow({
    where: { id: subscriptionId },
    include: { planVersion: { include: { benefits: { orderBy: { title: { sku: 'asc' } } } } } },
  });
  const titleIds = sub.planVersion.benefits.filter((b) => b.kind === 'BONUS' && b.titleId).map((b) => b.titleId!);
  if (!titleIds.length) return [];
  const already = await tx.entitlement.count({ where: { source: 'BONUS', sourceId: sub.id, cycleId: null } });
  if (already) return [];
  const rows = await tx.entitlement.createManyAndReturn({
    data: titleIds.map((titleId) => ({ customerId: sub.customerId, source: 'BONUS' as const, sourceId: sub.id, titleId })),
  });
  return rows.map((r) => r.id);
}

/**
 * The cycle's add-on for every patron subscription that receives the cycle. Safe to run again:
 * one add-on per subscription per cycle.
 */
export async function grantPatronAddOns(tx: Tx, cycleId: string): Promise<string[]> {
  const cycle = await tx.cycle.findUniqueOrThrow({ where: { id: cycleId } });
  if (!cycle.addOnTitleId) return [];
  const receiving = await tx.entitlement.findMany({
    where: { cycleId, source: 'SUBSCRIPTION', status: { not: 'CANCELED' } },
    select: { sourceId: true },
  });
  if (!receiving.length) return [];
  const patrons = await tx.subscription.findMany({
    where: { id: { in: receiving.map((r) => r.sourceId) }, planVersion: { plan: { tier: 'PATRON' } } },
    orderBy: [{ startedAt: 'asc' }, { externalId: 'asc' }],
    select: { id: true, customerId: true },
  });
  if (!patrons.length) return [];
  const rows = await tx.entitlement.createManyAndReturn({
    data: patrons.map((s) => ({ customerId: s.customerId, source: 'BONUS' as const, sourceId: s.id, cycleId, titleId: cycle.addOnTitleId })),
    skipDuplicates: true,
  });
  return rows.map((r) => r.id);
}
