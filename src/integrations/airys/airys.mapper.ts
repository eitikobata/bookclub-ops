import { Channel, TicketStatus } from '../../generated/prisma/client.ts';
import { causeFromTags, reasonFromTags } from '../../support/helpdesk-tags.ts';
import type { TicketFacts } from '../../support/support.types.ts';

/**
 * Inbound contract for the Brazilian helpdesk (Airys). Airys configures webhooks per contract
 * and publishes no fixed payload, so this system defines the contract and the helpdesk is set
 * up to send it. Every delivery carries the full conversation (a snapshot):
 *
 *   {
 *     "type": "conversation.updated",
 *     "conversation": {
 *       "id": "c_123", "status": "open" | "pending" | "resolved",
 *       "channel": "chat" | "email" | "instagram" | "facebook",
 *       "subject": "...", "tags": ["wismo", "cause:batch_late"],
 *       "created_at": ISO-8601, "updated_at": ISO-8601,
 *       "first_response_at": ISO-8601 | null, "resolved_at": ISO-8601 | null,
 *       "contact": { "id": "k_9", "email": "...", "name": "...", "phone": "..." }
 *     }
 *   }
 */
export interface AirysPayload {
  type: string;
  conversation: {
    id: string;
    status: string;
    channel?: string | null;
    subject?: string | null;
    tags?: string[] | null;
    created_at: string;
    updated_at: string;
    first_response_at?: string | null;
    resolved_at?: string | null;
    contact?: { id?: string | null; email?: string | null; name?: string | null; phone?: string | null } | null;
  };
}

const STATUS: Record<string, TicketStatus> = { open: 'OPEN', pending: 'PENDING', resolved: 'RESOLVED' };
/** WhatsApp is not a channel we serve; anything unexpected is recorded as web chat. */
const CHANNEL: Record<string, Channel> = { instagram: 'INSTAGRAM', email: 'EMAIL', chat: 'CHAT', facebook: 'FACEBOOK' };

const date = (v: string | null | undefined) => (v ? new Date(v) : null);

/** Validates the contract; throws with a message the controller returns as 400. */
export function airysPayloadFrom(body: unknown): AirysPayload {
  const p = body as AirysPayload;
  const c = p?.conversation;
  if (!c?.id || !c.created_at || !c.updated_at) throw new Error('conversation.id, created_at and updated_at are required');
  if (!STATUS[c.status]) throw new Error(`unknown conversation.status: ${c.status}`);
  for (const [field, value] of [['created_at', c.created_at], ['updated_at', c.updated_at]] as const) {
    if (Number.isNaN(new Date(value).getTime())) throw new Error(`invalid ${field}`);
  }
  return p;
}

export function airysToFacts(p: AirysPayload): TicketFacts {
  const c = p.conversation;
  const tags = c.tags ?? [];
  return {
    provider: 'AIRYS',
    externalId: c.id,
    marketCode: 'BR',
    customer: { externalId: c.contact?.id ?? null, email: c.contact?.email ?? null, name: c.contact?.name ?? null },
    channel: CHANNEL[(c.channel ?? '').toLowerCase()] ?? 'CHAT',
    reason: reasonFromTags(tags),
    status: STATUS[c.status],
    subject: c.subject ?? null,
    openedAt: new Date(c.created_at),
    respondedAt: date(c.first_response_at),
    resolvedAt: date(c.resolved_at),
    causeOverride: causeFromTags(tags),
    sourceUpdatedAt: new Date(c.updated_at),
  };
}
