import type { Market, Role, Sector } from './api';

export const SECTOR: Record<Sector, string> = {
  COMMERCIAL: 'Commercial',
  LOGISTICS: 'Logistics',
  SUPPORT: 'Support',
  FINANCE: 'Finance',
  REGISTRATION: 'Registration',
  EXTERNAL: 'Third parties',
};

/** What a persona will see, in one line, for the picker. */
export function personaScope(p: { role: Role; sector: Sector | null; markets: Market[] }): string {
  const where = p.markets.length ? (p.markets.length === 1 ? MARKET[p.markets[0]] : 'both markets') : 'both markets';
  if (p.role !== 'STAFF') return 'The whole company: every sector, both markets, the overview';
  const extra = p.sector === 'SUPPORT' ? ' and the ticket queue' : '';
  return `What ${SECTOR[p.sector!].toLowerCase()} caused or received in ${where}${extra}`;
}

export const MARKET: Record<Market, string> = { US: 'the US', BR: 'Brazil' };

export const REASON: Record<string, string> = {
  WHERE_IS_MY_ORDER: 'Where is my order',
  DAMAGED: 'Damaged book',
  WRONG_ITEM: 'Wrong book',
  BILLING: 'Billing',
  CANCEL_REQUEST: 'Cancellation',
  ADDRESS_CHANGE: 'Address change',
  PRODUCT_QUESTION: 'Question about a book',
  OTHER: 'Other',
};

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat(currency === 'BRL' ? 'pt-BR' : 'en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(cents / 100);
export const usd = (cents: number) => money(cents, 'USD');
export const amount = money;
export const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
/** "Feb 8, 2027": always with the year, since records span more than one (prepaid terms run to 3 years). */
export const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "3 hours", "2 days": how long something has waited, against the business clock's today. */
export function age(fromIso: string, toIso: string): string {
  const h = Math.max(0, (new Date(toIso).getTime() - new Date(fromIso).getTime()) / 3_600_000);
  if (h < 1) return 'under an hour';
  if (h < 48) return `${Math.round(h)} hours`;
  return `${Math.round(h / 24)} days`;
}

export const STATUS: Record<string, string> = { OPEN: 'Open', IN_PROGRESS: 'In progress', RESOLVED: 'Resolved' };

/** What kind of record a problem is attached to, in words. */
export const KIND: Record<string, string> = {
  OVERSELL: 'Copy sold without stock',
  TICKET: 'Customer contact',
  REFUND: 'Refund',
  RESHIP: 'Package sent again',
  CANCELLATION: 'Cancellation',
  PAYMENT_FAILURE: 'Declined charge',
  FULFILLMENT_BLOCKED: 'Shipment on hold',
  LATE_DISPATCH: 'Late batch',
};

export const ACTION: Record<string, string> = {
  START: 'Started working on it',
  RESOLVE: 'Resolved',
  REOPEN: 'Reopened',
  NOTE: 'Note',
};

export const when = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

export const hoursOrDays = (h: number | null) => (h === null ? 'none yet' : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`);

/**
 * The usual steps per cause, offered as one-click notes. Picking one fills the note; the person
 * can still edit it. It keeps notes comparable across people, which makes them countable later.
 */
export const COMMON_STEPS: Record<string, string[]> = {
  ADDRESS_INVALID: ['Customer confirmed the address by e-mail', 'Address completed from the order form', 'Asked the customer for the missing details'],
  CARRIER_LOST: ['Claim filed with the carrier', 'Replacement shipped; claim filed'],
  CARRIER_DAMAGED: ['Damage claim filed with the carrier', 'Packaging changed to a padded mailer'],
  WRONG_ITEM: ['Picking list checked; label swap found and fixed', 'Second check added at packing'],
  BATCH_LATE: ['Packing moved one day earlier for this club', 'Extra packer booked for the next batch'],
  OVERSELL: ['Purchase order raised with the supplier', 'Stock cap lowered for the next cycle'],
  PAYMENT_FAILED: ['Customer asked to update the card', 'Retry scheduled for the next business day', 'Customer updated the card'],
  WRONG_INFO: ['Reply macro corrected', 'Agent briefed on the cycle dates'],
  CUSTOMER_CHOICE: ['Cancellation reason reviewed', 'Win-back offer sent'],
};

/** Price per term, in words: "$29 a month", "$549 every 2 years". */
export const PER: Record<string, string> = { MONTH: 'a month', YEAR: 'a year', TWO_YEARS: 'every 2 years', THREE_YEARS: 'every 3 years' };

export const CHANNEL: Record<string, string> = { EMAIL: 'E-mail', CHAT: 'Chat', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook' };
