import { CancellationFacts, InvoiceFacts } from '../../billing/billing.types.ts';
import type { PostalAddress } from '../../customers/address.ts';

/**
 * Digital Manager Guru subscription webhooks (webhook_type "subscription"), as documented at
 * api.docs.digitalmanager.guru/webhooks-assinaturas. Only the fields we read are typed.
 *
 * Built from the public documentation, not yet from a live account. Hypotheses, each kept in
 * one place so a real delivery can correct it:
 *  - money values are decimal reais (89.9), converted in `cents`;
 *  - `last_status` values: active, pastdue, canceled, expired (others are stored, not acted on);
 *  - a paid cycle is `active` with `last_transaction.status` "approved";
 *  - the cancellation reason is the text of a reason list the club configures; it is matched to
 *    our causes by code or description (`cancelCauseFrom`).
 */
export interface GuruSubscriptionPayload {
  webhook_type: string;
  id: string;
  subscription_code?: string;
  last_status: string;
  cancel_reason?: string | null;
  product: { id: string; name?: string; offer: { id: string; name?: string } };
  subscriber: {
    id: string;
    name?: string | null;
    email: string;
    address?: string | null;
    address_number?: string | null;
    address_comp?: string | null;
    address_district?: string | null;
    address_city?: string | null;
    address_state?: string | null;
    address_zip_code?: string | null;
    address_country?: string | null;
  };
  current_invoice?: { id?: string; value: number | string; status?: string; cycle?: number; period_start: string; period_end: string } | null;
  last_transaction?: { id: string; status: string } | null;
  dates?: { canceled_at?: string | null; last_status_at?: string | null } | null;
}

export class GuruMappingError extends Error {}

export type GuruAction =
  | { kind: 'PAID'; facts: InvoiceFacts }
  | { kind: 'FAILED'; facts: InvoiceFacts }
  | { kind: 'CANCELED'; facts: Omit<CancellationFacts, 'causeCode'>; reason: string | null; afterFailedCharge: boolean }
  | { kind: 'IGNORED'; why: string };

/** Validates the shape we depend on; anything else is a 400 (not retried by Guru as a 4xx). */
export function guruPayloadFrom(body: unknown): GuruSubscriptionPayload {
  const p = body as Partial<GuruSubscriptionPayload> | null;
  if (!p || typeof p !== 'object') throw new GuruMappingError('body is not an object');
  if (typeof p.webhook_type !== 'string') throw new GuruMappingError('webhook_type is missing');
  if (p.webhook_type !== 'subscription') return p as GuruSubscriptionPayload; // other types are stored only
  if (typeof p.id !== 'string' || typeof p.last_status !== 'string') throw new GuruMappingError('subscription id or last_status is missing');
  if (!p.product?.offer?.id) throw new GuruMappingError('product.offer.id is missing');
  if (!p.subscriber?.email || !p.subscriber.id) throw new GuruMappingError('subscriber id or email is missing');
  return p as GuruSubscriptionPayload;
}

export function guruToAction(p: GuruSubscriptionPayload): GuruAction {
  if (p.webhook_type !== 'subscription') return { kind: 'IGNORED', why: `webhook_type ${p.webhook_type}` };
  const status = p.last_status.toLowerCase();

  if (status === 'canceled' || status === 'cancelled' || status === 'expired') {
    const at = p.dates?.canceled_at ?? p.dates?.last_status_at;
    return {
      kind: 'CANCELED',
      facts: { provider: 'GURU', subscriptionExternalId: p.id, canceledAt: at ? dateOf(at) : new Date() },
      reason: p.cancel_reason ?? null,
      // An expired subscription is one whose charge never went through.
      afterFailedCharge: status === 'expired',
    };
  }

  if (status === 'active' && p.last_transaction?.status === 'approved') return { kind: 'PAID', facts: invoiceFacts(p) };
  if (status === 'pastdue') return { kind: 'FAILED', facts: invoiceFacts(p) };
  return { kind: 'IGNORED', why: `status ${p.last_status}${p.last_transaction ? ` / transaction ${p.last_transaction.status}` : ''}` };
}

/** The cause a cancellation is charged to: a configured reason (code or description), else none given. */
export function cancelCauseFrom(reason: string | null, afterFailedCharge: boolean, causes: { code: string; description: string }[]) {
  if (afterFailedCharge) return 'PAYMENT_FAILED';
  const text = reason?.trim().toLowerCase();
  if (!text) return 'CUSTOMER_CHOICE';
  const hit = causes.find((c) => c.code.toLowerCase() === text || c.description.toLowerCase() === text);
  return hit?.code ?? 'CUSTOMER_CHOICE';
}

function invoiceFacts(p: GuruSubscriptionPayload): InvoiceFacts {
  const inv = p.current_invoice;
  if (!inv) throw new GuruMappingError(`subscription ${p.id} has no current_invoice`);
  const invoiceId = p.last_transaction?.id ?? inv.id ?? `${p.id}:${inv.cycle ?? inv.period_start}`;
  return {
    provider: 'GURU',
    invoiceExternalId: invoiceId,
    subscriptionExternalId: p.id,
    priceExternalId: p.product.offer.id,
    customer: {
      externalId: p.subscriber.id,
      email: p.subscriber.email,
      name: p.subscriber.name ?? null,
      shippingAddress: addressOf(p.subscriber),
    },
    amountCents: cents(inv.value),
    currency: 'BRL', // Guru sells in reais
    periodStart: dateOf(inv.period_start),
    periodEnd: dateOf(inv.period_end),
  };
}

/** Guru splits the street and the number; we keep them on one line, as carriers print it. */
function addressOf(s: GuruSubscriptionPayload['subscriber']): PostalAddress | null {
  if (!s.address && !s.address_city && !s.address_zip_code) return null;
  const street = [s.address, s.address_number].filter(Boolean).join(', ');
  return {
    line1: street || null,
    line2: [s.address_comp, s.address_district].filter(Boolean).join(', ') || null,
    city: s.address_city ?? null,
    region: s.address_state ?? null,
    postalCode: s.address_zip_code ?? null,
    country: (s.address_country ?? 'BR').toUpperCase(),
  };
}

export function cents(value: number | string): number {
  const n = typeof value === 'string' ? Number(value.replace(',', '.')) : value;
  if (!Number.isFinite(n)) throw new GuruMappingError(`invalid amount ${value}`);
  return Math.round(n * 100);
}

/** "2027-01-05" or "2027-01-05 10:00:00" (Guru's format), read as UTC. */
function dateOf(v: string): Date {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : /^\d{4}-\d{2}-\d{2} \d/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new GuruMappingError(`invalid date ${v}`);
  return d;
}
