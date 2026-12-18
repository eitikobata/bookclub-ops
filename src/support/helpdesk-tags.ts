import { ContactReason } from '../generated/prisma/client.ts';

/**
 * The tag vocabulary agents use in every helpdesk (Re:amaze, Airys), so both feed the same
 * classifier. Reason tags are in priority order: when a conversation carries several, the one
 * that points to a failure wins over a plain question.
 */
export const REASON_TAGS: [ContactReason, string[]][] = [
  ['DAMAGED', ['damaged', 'damage']],
  ['WRONG_ITEM', ['wrong-item', 'wrong-book']],
  ['WHERE_IS_MY_ORDER', ['wismo', 'where-is-my-order', 'tracking', 'delivery']],
  ['BILLING', ['billing', 'payment', 'charge', 'refund']],
  ['CANCEL_REQUEST', ['cancel', 'cancellation']],
  ['ADDRESS_CHANGE', ['address', 'address-change']],
  ['PRODUCT_QUESTION', ['product', 'book-question', 'catalog']],
];

/** An agent sets the root cause by hand with a tag like "cause:wrong_item" (or "cause:none"). */
const CAUSE_TAG = /^cause:\s*([a-z_]+)$/i;

const norm = (t: string) => t.trim().toLowerCase().replace(/[\s_]+/g, '-');

export function reasonFromTags(tags: string[]): ContactReason {
  const set = new Set(tags.filter((t) => !CAUSE_TAG.test(t.trim())).map(norm));
  for (const [reason, names] of REASON_TAGS) {
    if (names.some((n) => set.has(n))) return reason;
  }
  return 'OTHER';
}

/** The cause code from a "cause:" tag, or undefined when the agent set none. */
export function causeFromTags(tags: string[]): string | undefined {
  for (const t of tags) {
    const m = CAUSE_TAG.exec(t.trim());
    if (m) return m[1];
  }
  return undefined;
}
