import type { BillingInterval } from '../generated/prisma/client.ts';

/** How many monthly cycles one payment of each term covers. */
export const INTERVAL_MONTHS: Record<BillingInterval, number> = {
  MONTH: 1,
  YEAR: 12,
  TWO_YEARS: 24,
  THREE_YEARS: 36,
};

/** The monthly equivalent of a price, for recurring-revenue numbers. */
export const monthlyCents = (priceCents: number, interval: BillingInterval) => Math.round(priceCents / INTERVAL_MONTHS[interval]);

const TERM: Record<BillingInterval, string> = { MONTH: 'monthly', YEAR: 'yearly', TWO_YEARS: 'every 2 years', THREE_YEARS: 'every 3 years' };

/** "monthly", "every 2 years", "patron, yearly". */
export function planLabel(interval: BillingInterval, tier: 'STANDARD' | 'PATRON' = 'STANDARD') {
  return tier === 'PATRON' ? `patron, ${TERM[interval]}` : TERM[interval];
}
