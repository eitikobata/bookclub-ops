import { InvoiceFacts } from '../../billing/billing.types.ts';
import type { GuruSubscriptionPayload } from './guru.mapper.ts';

/**
 * Builds a Guru subscription delivery the way Guru documents it, from billing facts. The demo's
 * simulator sends these through the Guru adapter for the Brazilian market, and the tests sign
 * them, so the adapter is exercised by the same shape a real account would send.
 */
const guruDate = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

export function guruSubscriptionDelivery(
  facts: InvoiceFacts,
  status: 'active' | 'pastdue',
  opts: { productId?: string } = {},
): GuruSubscriptionPayload & { api_token: string } {
  const a = facts.customer.shippingAddress;
  const [street, number] = a?.line1 ? splitStreet(a.line1) : [null, null];
  return {
    webhook_type: 'subscription',
    api_token: 'sample-token-not-stored',
    id: facts.subscriptionExternalId,
    subscription_code: facts.subscriptionExternalId,
    last_status: status,
    cancel_reason: null,
    product: { id: opts.productId ?? 'book-club', offer: { id: facts.priceExternalId } },
    subscriber: {
      id: facts.customer.externalId,
      name: facts.customer.name,
      email: facts.customer.email,
      address: street,
      address_number: number,
      address_comp: a?.line2 ?? null,
      address_city: a?.city ?? null,
      address_state: a?.region ?? null,
      address_zip_code: a?.postalCode ?? null,
      address_country: a?.country ?? null,
    },
    current_invoice: {
      value: facts.amountCents / 100,
      status: status === 'active' ? 'paid' : 'unpaid',
      period_start: guruDate(facts.periodStart),
      period_end: guruDate(facts.periodEnd),
    },
    last_transaction: { id: facts.invoiceExternalId, status: status === 'active' ? 'approved' : 'refused' },
    dates: { last_status_at: guruDate(facts.periodStart) },
  };
}

export function guruCancellationDelivery(subscriptionId: string, canceledAt: Date, reason: string | null, expired = false) {
  return {
    webhook_type: 'subscription',
    api_token: 'sample-token-not-stored',
    id: subscriptionId,
    last_status: expired ? 'expired' : 'canceled',
    cancel_reason: reason,
    product: { id: 'book-club', offer: { id: 'unknown' } },
    subscriber: { id: 'unknown', email: 'unknown@example.com' },
    dates: { canceled_at: guruDate(canceledAt) },
  };
}

/** "Rua das Flores, 2401" -> ["Rua das Flores", "2401"]. */
function splitStreet(line1: string): [string, string | null] {
  const i = line1.lastIndexOf(', ');
  return i > 0 ? [line1.slice(0, i), line1.slice(i + 2)] : [line1, null];
}
