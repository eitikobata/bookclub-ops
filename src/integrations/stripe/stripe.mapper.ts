import type Stripe from 'stripe';
import { CancellationFacts, InvoiceFacts } from '../../billing/billing.types.ts';

/**
 * Translates Stripe payloads (API version 2026-11-18) into provider-agnostic billing facts.
 * Nothing outside this folder knows what a Stripe invoice looks like.
 */

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  v == null ? null : typeof v === 'string' ? v : v.id;

export class StripeMappingError extends Error {}

export function invoiceToFacts(invoice: Stripe.Invoice): InvoiceFacts {
  const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription);
  if (!subscriptionId) throw new StripeMappingError(`Invoice ${invoice.id} is not a subscription invoice`);

  // A subscription invoice for one plan has one line with the price we sell.
  const line = invoice.lines.data.find((l) => l.pricing?.price_details?.price);
  const priceId = idOf(line?.pricing?.price_details?.price);
  if (!line || !priceId) throw new StripeMappingError(`Invoice ${invoice.id} has no priced line`);

  const customerId = idOf(invoice.customer);
  if (!customerId || !invoice.customer_email) {
    throw new StripeMappingError(`Invoice ${invoice.id} has no customer or customer email`);
  }

  return {
    provider: 'STRIPE',
    invoiceExternalId: invoice.id!,
    subscriptionExternalId: subscriptionId,
    priceExternalId: priceId,
    customer: { externalId: customerId, email: invoice.customer_email, name: invoice.customer_name },
    amountCents: invoice.status === 'paid' ? invoice.amount_paid : invoice.amount_due,
    currency: invoice.currency.toUpperCase(),
    periodStart: new Date(line.period.start * 1000),
    periodEnd: new Date(line.period.end * 1000),
  };
}

export function subscriptionToCancellation(sub: Stripe.Subscription): CancellationFacts {
  const reason = sub.cancellation_details?.reason;
  const causeCode = reason === 'payment_failed' || reason === 'payment_disputed' ? 'PAYMENT_FAILED' : 'CUSTOMER_CHOICE';
  const at = sub.ended_at ?? sub.canceled_at ?? Math.floor(Date.now() / 1000);
  return {
    provider: 'STRIPE',
    subscriptionExternalId: sub.id,
    canceledAt: new Date(at * 1000),
    causeCode,
  };
}
