import { Channel, TicketStatus } from '../../generated/prisma/client.ts';
import { causeFromTags, reasonFromTags } from '../../support/helpdesk-tags.ts';
import type { TicketFacts } from '../../support/support.types.ts';

/** The fields of a Re:amaze conversation this adapter reads. Everything else is ignored. */
export interface ReamazeConversation {
  slug: string;
  subject?: string | null;
  status?: number | null;
  created_at: string;
  updated_at?: string | null;
  tag_list?: string[] | null;
  category?: { slug?: string | null; name?: string | null } | null;
  author?: { id?: string | number | null; email?: string | null; name?: string | null } | null;
}

/**
 * Re:amaze conversation statuses: 0 Open, 1 Responded, 2 Done, 3 Spam, 4 Archived, 5 On Hold,
 * 6 Auto-Done. Spam is not a ticket. Unknown (newer) statuses count as open.
 */
const STATUS: Record<number, TicketStatus | 'SPAM'> = {
  0: 'OPEN',
  1: 'PENDING',
  2: 'RESOLVED',
  3: 'SPAM',
  4: 'RESOLVED',
  5: 'PENDING',
  6: 'RESOLVED',
};

function channelFrom(category: ReamazeConversation['category']): Channel {
  const label = `${category?.slug ?? ''} ${category?.name ?? ''}`.toLowerCase();
  if (label.includes('whatsapp')) return 'WHATSAPP';
  if (label.includes('instagram')) return 'INSTAGRAM';
  if (label.includes('facebook') || label.includes('messenger')) return 'FACEBOOK';
  if (label.includes('chat')) return 'CHAT';
  return 'EMAIL';
}

/** The webhook body is the conversation, sometimes wrapped as { conversation: {...} }. */
export function conversationFrom(payload: unknown): ReamazeConversation {
  const p = payload as { conversation?: ReamazeConversation } & ReamazeConversation;
  const c = p?.conversation ?? p;
  if (!c?.slug || !c.created_at) throw new Error('Re:amaze payload without conversation slug or created_at');
  return c;
}

/** Ticket facts for one conversation snapshot, or null for spam. */
export function conversationToFacts(c: ReamazeConversation): TicketFacts | null {
  const status = STATUS[c.status ?? 0] ?? 'OPEN';
  if (status === 'SPAM') return null;

  const tags = c.tag_list ?? [];
  const authorId = c.author?.id;

  return {
    provider: 'REAMAZE',
    externalId: c.slug,
    marketCode: 'US', // Re:amaze serves the US brand; Airys serves Brazil
    customer: {
      externalId: authorId === undefined || authorId === null ? null : String(authorId),
      email: c.author?.email ?? null,
      name: c.author?.name ?? null,
    },
    channel: channelFrom(c.category),
    reason: reasonFromTags(tags),
    status,
    subject: c.subject ?? null,
    openedAt: new Date(c.created_at),
    causeOverride: causeFromTags(tags),
    sourceUpdatedAt: new Date(c.updated_at ?? c.created_at),
  };
}

/** Delivery id for idempotency: one snapshot = one conversation version. */
export const snapshotId = (c: ReamazeConversation) => `${c.slug}@${c.updated_at ?? c.created_at}`;
