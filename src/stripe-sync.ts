/** Creates the Stripe test-mode products and prices for our plans and maps them. */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import Stripe from 'stripe';
import { PrismaClient } from './generated/prisma/client.ts';
import { assertTestKey, syncStripePrices } from './integrations/stripe/stripe-price-sync.ts';

async function main() {
  const stripe = new Stripe(assertTestKey(process.env.STRIPE_SECRET_KEY));
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });
  try {
    const report = await syncStripePrices(prisma, stripe);
    for (const l of report.linked) console.log(`${l.created ? 'created' : 'exists '} ${l.plan} -> ${l.priceId}`);
    console.log(`stripe sync done: ${report.linked.length} prices linked`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
