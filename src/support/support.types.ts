import { Channel, ContactReason, MarketCode, Provider, TicketStatus } from '../generated/prisma/client.ts';

/**
 * A helpdesk conversation as the adapters see it, independent of the helpdesk (Re:amaze, Airys).
 * Each delivery is a full snapshot: the service applies it only if it is newer than the last one.
 */
export interface TicketFacts {
  provider: Provider;
  externalId: string;
  marketCode: MarketCode;
  customer: { externalId?: string | null; email?: string | null; name?: string | null };
  channel: Channel;
  reason: ContactReason;
  status: TicketStatus;
  subject?: string | null;
  /** The customer's latest message, when the helpdesk sends it. */
  lastMessage?: string | null;
  openedAt: Date;
  /** First agent answer, when the helpdesk reports it; otherwise the first non-open snapshot is used. */
  respondedAt?: Date | null;
  resolvedAt?: Date | null;
  /**
   * Root cause set by an agent (a cause code, or 'NONE' for "no internal failure").
   * Undefined when the agent set nothing; the rule classifier decides then.
   */
  causeOverride?: string;
  sourceUpdatedAt: Date;
}

export const NO_CAUSE = 'NONE';
