import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../src/demo/seed-data.ts';
import { assertTestKey, StripePricesApi, syncStripePrices } from '../src/integrations/stripe/stripe-price-sync.ts';
import { makeServices, resetDb } from './helpers.ts';

const { prisma } = makeServices();

beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma);
});
afterAll(() => prisma.$disconnect());

/** In-memory stand-in for the Stripe API, with Stripe's not-found behavior. */
function fakeStripe() {
  const products = new Map<string, { id: string; name: string }>();
  const prices: { id: string; lookup_key: string; product: string; unit_amount: number; currency: string; interval: string }[] = [];
  const api: StripePricesApi = {
    products: {
      async retrieve(id) {
        const p = products.get(id);
        if (!p) throw Object.assign(new Error('No such product'), { statusCode: 404 });
        return p;
      },
      async create(params) {
        products.set(params.id, params);
        return params;
      },
    },
    prices: {
      async list({ lookup_keys }) {
        return { data: prices.filter((p) => lookup_keys.includes(p.lookup_key)) };
      },
      async create(params) {
        const price = { id: `price_${prices.length + 1}`, ...params, interval: params.recurring.interval };
        prices.push(price);
        return price;
      },
    },
  };
  return { api, products, prices };
}

describe('Stripe price sync', () => {
  it('creates one product and price per US plan and maps them', async () => {
    const fake = fakeStripe();

    const report = await syncStripePrices(prisma, fake.api);

    // 3 clubs x (monthly, yearly, 2 years, 3 years, patron) in the US; BR is billed by another provider
    expect(report.linked).toHaveLength(15);
    expect(fake.products.size).toBe(15);
    expect(fake.prices).toHaveLength(15);
    expect(fake.prices.find((p) => p.lookup_key === 'agora-us-year-v1')).toMatchObject({
      unit_amount: 29900,
      currency: 'usd',
      interval: 'year',
    });
    // a three-year term is a yearly price that renews every 3 years
    expect(fake.prices.find((p) => p.lookup_key === 'agora-us-three-years-v1')).toMatchObject({ unit_amount: 77900, interval: 'year', recurring: { interval_count: 3 } });
    expect(await prisma.externalPrice.count({ where: { provider: 'STRIPE' } })).toBe(15);
  });

  it('is idempotent: a second run creates nothing in Stripe and nothing in the database', async () => {
    const fake = fakeStripe();
    await syncStripePrices(prisma, fake.api);

    const second = await syncStripePrices(prisma, fake.api);

    expect(second.linked.every((l) => !l.created)).toBe(true);
    expect(fake.prices).toHaveLength(15);
    expect(await prisma.externalPrice.count()).toBe(15);
  });

  it('refuses live keys', () => {
    expect(() => assertTestKey('sk_live_abc')).toThrow(/live/);
    expect(() => assertTestKey(undefined)).toThrow(/not set/);
    expect(assertTestKey('sk_test_abc')).toBe('sk_test_abc');
  });
});
