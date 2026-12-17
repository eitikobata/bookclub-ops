import type { PostalAddress } from '../customers/address.ts';
import { Provider } from '../generated/prisma/client.ts';

/**
 * Provider-agnostic billing facts. Each adapter (Stripe, Guru) translates its own
 * payloads into these shapes; the billing core never sees provider formats.
 */
export interface BillingCustomer {
  externalId: string;
  email: string;
  name: string | null;
  shippingAddress: PostalAddress | null;
}

export interface InvoiceFacts {
  provider: Provider;
  invoiceExternalId: string;
  subscriptionExternalId: string;
  priceExternalId: string;
  customer: BillingCustomer;
  amountCents: number;
  currency: string; // ISO 4217, upper case
  periodStart: Date;
  periodEnd: Date;
}

export interface CancellationFacts {
  provider: Provider;
  subscriptionExternalId: string;
  canceledAt: Date;
  causeCode: string; // Cause.code
}

/** The event references a price we have not mapped to a plan version yet. */
export class UnknownPriceError extends Error {
  constructor(provider: Provider, priceId: string) {
    super(`No plan version mapped to ${provider} price ${priceId}`);
  }
}
