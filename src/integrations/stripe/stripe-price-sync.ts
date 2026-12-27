import { PrismaClient } from '../../generated/prisma/client.ts';
import { INTERVAL_MONTHS, planLabel } from '../../common/plans.ts';

/** The slice of the Stripe SDK the sync uses, so tests can pass a fake. */
export interface StripePricesApi {
  products: {
    retrieve(id: string): Promise<{ id: string }>;
    create(params: { id: string; name: string }): Promise<{ id: string }>;
  };
  prices: {
    list(params: { lookup_keys: string[]; limit: number }): Promise<{ data: { id: string }[] }>;
    create(params: {
      product: string;
      unit_amount: number;
      currency: string;
      recurring: { interval: 'month' | 'year'; interval_count?: number };
      lookup_key: string;
    }): Promise<{ id: string }>;
  };
}

export interface SyncReport {
  linked: { plan: string; priceId: string; created: boolean }[];
}

/** This is a demo company: refuse to touch a live Stripe account. */
export function assertTestKey(key: string | undefined): string {
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  if (!key.startsWith('sk_test_') && !key.startsWith('rk_test_')) {
    throw new Error('Refusing to run with a live Stripe key: use a test-mode key (sk_test_...)');
  }
  return key;
}

const isNotFound = (e: unknown) =>
  typeof e === 'object' && e !== null && 'statusCode' in e && (e as { statusCode: number }).statusCode === 404;

/**
 * Creates (or finds) a Stripe product and price for every US plan version and maps them.
 * Idempotent: products use our own ids and prices use a lookup key, so reruns create nothing new.
 */
export async function syncStripePrices(prisma: PrismaClient, stripe: StripePricesApi): Promise<SyncReport> {
  const versions = await prisma.planVersion.findMany({
    where: { plan: { market: { code: 'US' } }, priceCents: { gt: 0 } },
    include: { plan: { include: { market: true, club: true } } },
    orderBy: [{ plan: { name: 'asc' } }, { version: 'asc' }],
  });

  const report: SyncReport = { linked: [] };
  for (const v of versions) {
    const productId = `bookclub_${v.plan.name.replace(/[^a-z0-9]+/gi, '_')}`;
    try {
      await stripe.products.retrieve(productId);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      await stripe.products.create({ id: productId, name: `${v.plan.club.name} (${planLabel(v.interval, v.plan.tier)})` });
    }

    const lookupKey = `${v.plan.name}-v${v.version}`;
    const existing = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1 });
    const price =
      existing.data[0] ??
      (await stripe.prices.create({
        product: productId,
        unit_amount: v.priceCents,
        currency: v.plan.market.currency.toLowerCase(),
        recurring: v.interval === 'MONTH' ? { interval: 'month' } : { interval: 'year', interval_count: INTERVAL_MONTHS[v.interval] / 12 },
        lookup_key: lookupKey,
      }));

    await prisma.externalPrice.upsert({
      where: { provider_externalId: { provider: 'STRIPE', externalId: price.id } },
      create: { provider: 'STRIPE', externalId: price.id, planVersionId: v.id },
      update: { planVersionId: v.id },
    });
    report.linked.push({ plan: lookupKey, priceId: price.id, created: !existing.data[0] });
  }
  return report;
}
