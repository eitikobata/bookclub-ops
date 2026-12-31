import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { scopeOf } from '../auth/session.guard.ts';
import { planLabel } from '../common/plans.ts';
import { ContactReason } from '../generated/prisma/client.ts';
import { type Actor } from '../incidents/incident-workflow.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { SITUATIONS, type Situation } from './support-content.ts';

const OWED = ['PENDING', 'RESERVED', 'BACKORDER'] as const;
const day = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

/** What the records say about the customer, as the reply and the checks need it. */
export interface Facts {
  firstName: string | null;
  club: string | null;
  plan: string | null;
  subscriptionStatus: string | null;
  paidThrough: Date | null;
  lastPayment: { status: string; at: Date } | null;
  shipment: { status: string; carrier: string | null; tracking: string | null; shippedOn: Date | null; deliveredOn: Date | null; replacementTracking: string | null; books: string[] } | null;
  owed: { title: string | null; status: string }[];
  addressValid: boolean | null;
  heldByAddress: boolean;
  openProblems: string[];
}

/**
 * The support queue: one conversation at a time, with what the agent needs to answer it in
 * one screen. The customer's message, the facts from billing, fulfillment and the open
 * problems, a reply drafted from the playbook for the situation the facts point to (in one of
 * three wordings), the policies that apply, and what to check before sending.
 *
 * It drafts; a person reads, edits and sends. Nothing here writes to the customer.
 */
@Injectable()
export class AssistService {
  constructor(private readonly prisma: PrismaService) {}

  private can(actor: Actor) {
    return actor.user.role !== 'STAFF' || actor.user.sector === 'SUPPORT';
  }

  /** The oldest open conversation in the agent's markets, minus the ones skipped this session. */
  async next(actor: Actor, skip: string[]) {
    if (!this.can(actor)) throw new ForbiddenException('the support queue is for support');
    const where = {
      status: 'OPEN' as const,
      id: { notIn: skip },
      market: this.marketFilter(actor),
    };
    const [ticket, open] = await Promise.all([
      this.prisma.ticket.findFirst({ where, orderBy: [{ openedAt: 'asc' }, { id: 'asc' }] }),
      this.prisma.ticket.count({ where: { status: 'OPEN', market: this.marketFilter(actor) } }),
    ]);
    if (!ticket) return { done: true, open };
    return { done: false, open, ...(await this.prepare(actor, ticket.id)) };
  }

  /** Everything for one conversation. `variant` picks the wording (it cycles). */
  async prepare(actor: Actor, ticketId: string, variant?: number) {
    if (!this.can(actor)) throw new ForbiddenException('the support queue is for support');
    const t = await this.prisma.ticket.findFirst({
      where: { id: ticketId, market: this.marketFilter(actor) },
      include: { customer: true, cause: true, market: true },
    });
    if (!t) throw new NotFoundException('conversation not found');

    const facts = t.customerId ? await this.facts(t.customerId) : null;
    const situation = situationOf(t.reason, facts);
    const template = await this.prisma.replyTemplate.findUnique({ where: { key: situation } });
    const variants = template?.variants ?? [];
    const n = variants.length || 1;
    const index = (((variant ?? hash(t.id)) % n) + n) % n;
    const filled = fill(variants[index] ?? '', facts);
    const rules = await this.prisma.policyRule.findMany({ where: { tags: { has: situation } }, orderBy: { code: 'asc' } });

    return {
      ticket: {
        id: t.id,
        reason: t.reason,
        channel: t.channel,
        provider: t.provider,
        openedAt: t.openedAt,
        subject: t.subject,
        message: t.lastMessage,
        cause: t.cause?.description ?? null,
        market: t.market.code,
      },
      customer: t.customer ? { id: t.customer.id, name: t.customer.name, email: t.customer.email } : null,
      facts: facts ? factLines(facts) : [],
      situation: { key: situation, title: SITUATIONS[situation] },
      draft: { text: filled.text, missing: filled.missing, variant: index, variants: n },
      rules: rules.map((r) => ({ code: r.code, title: r.title, body: r.body })),
      checks: checksFor(situation, facts),
    };
  }

  /** Free search over the playbook, for the question the draft did not see coming. */
  async search(actor: Actor, q: string) {
    if (!this.can(actor)) throw new ForbiddenException('the support queue is for support');
    const text = q.trim();
    if (!text) return { rules: [], templates: [] };
    const like = { contains: text, mode: 'insensitive' as const };
    const [rules, templates] = await Promise.all([
      this.prisma.policyRule.findMany({ where: { OR: [{ title: like }, { body: like }, { tags: { has: text.toLowerCase() } }] }, take: 10 }),
      this.prisma.replyTemplate.findMany({ where: { OR: [{ title: like }, { key: like }] }, take: 10 }),
    ]);
    return {
      rules: rules.map((r) => ({ code: r.code, title: r.title, body: r.body })),
      templates: templates.map((t) => ({ key: t.key, title: t.title, text: t.variants[0] ?? '' })),
    };
  }

  // ───────────── Facts ─────────────

  async facts(customerId: string): Promise<Facts> {
    const c = await this.prisma.customer.findUniqueOrThrow({
      where: { id: customerId },
      include: {
        subscriptions: { include: { planVersion: { include: { plan: { include: { club: true } } } } }, orderBy: { startedAt: 'desc' } },
        payments: { orderBy: { at: 'desc' }, take: 1 },
        addresses: { orderBy: { createdAt: 'desc' }, take: 1 },
        shipments: {
          where: { status: { not: 'CANCELED' } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: {
            events: { orderBy: { at: 'asc' } },
            items: { include: { entitlement: { include: { title: true } } } },
            reshipsFrom: { include: { replacement: true }, orderBy: { createdAt: 'desc' }, take: 1 },
          },
        },
        entitlements: { where: { status: { in: [...OWED] } }, include: { title: true }, orderBy: { seq: 'asc' } },
        incidents: { where: { status: { not: 'RESOLVED' } }, include: { cause: true }, orderBy: { at: 'desc' }, take: 5 },
      },
    });
    const sub = c.subscriptions.find((s) => s.status === 'ACTIVE') ?? c.subscriptions[0] ?? null;
    const s = c.shipments[0] ?? null;
    const at = (status: string) => s?.events.find((e) => e.status === status)?.at ?? null;
    return {
      firstName: c.name?.split(' ')[0] ?? null,
      club: sub?.planVersion.plan.club.name ?? null,
      plan: sub ? planLabel(sub.planVersion.interval, sub.planVersion.plan.tier) : null,
      subscriptionStatus: sub?.status ?? null,
      paidThrough: sub?.paidThrough ?? null,
      lastPayment: c.payments[0] ? { status: c.payments[0].status, at: c.payments[0].at } : null,
      shipment: s
        ? {
            status: s.status,
            carrier: s.carrier,
            tracking: s.tracking,
            shippedOn: at('IN_TRANSIT'),
            deliveredOn: at('DELIVERED'),
            replacementTracking: s.reshipsFrom[0]?.replacement?.tracking ?? null,
            books: s.items.map((i) => i.entitlement.title?.name ?? 'title to be announced'),
          }
        : null,
      owed: c.entitlements.map((e) => ({ title: e.title?.name ?? null, status: e.status })),
      addressValid: c.addresses[0]?.valid ?? null,
      heldByAddress: c.incidents.some((i) => i.kind === 'FULFILLMENT_BLOCKED'),
      openProblems: c.incidents.map((i) => i.cause.description),
    };
  }

  private marketFilter(actor: Actor) {
    const scope = scopeOf(actor.user);
    return scope.markets ? { code: { in: scope.markets } } : undefined;
  }
}

// ───────────── Deciding and drafting (pure, tested on their own) ─────────────

/** The situation the records point to, which picks the reply. The facts win over the tag. */
export function situationOf(reason: ContactReason, f: Facts | null): Situation {
  switch (reason) {
    case 'WHERE_IS_MY_ORDER': {
      if (!f) return 'generic';
      if (f.heldByAddress) return 'address-needed';
      const s = f.shipment;
      if (s && (s.status === 'LOST' || s.status === 'RETURNED')) return s.replacementTracking ? 'wismo-replaced' : 'wismo-lost';
      if (f.owed.some((o) => o.status === 'BACKORDER')) return 'stock-delay';
      if (s?.status === 'IN_TRANSIT' || s?.status === 'LABEL_CREATED') return 'wismo-in-transit';
      if (f.owed.some((o) => o.status === 'RESERVED' || o.status === 'PENDING')) return 'wismo-not-yet';
      if (s?.status === 'DELIVERED') return 'wismo-delivered';
      return 'generic';
    }
    case 'DAMAGED':
      return 'damaged';
    case 'WRONG_ITEM':
      return 'wrong-item';
    case 'BILLING':
      return f?.lastPayment?.status === 'FAILED' ? 'billing-failed' : 'billing-explain';
    case 'CANCEL_REQUEST':
      return 'cancel';
    case 'ADDRESS_CHANGE':
      return 'address-change';
    case 'PRODUCT_QUESTION':
      return 'product';
    default:
      return 'generic';
  }
}

/** Fills {placeholders}; one the records cannot fill becomes [check: name] and is reported. */
export function fill(template: string, f: Facts | null) {
  const owedBook = f?.owed.find((o) => o.status === 'BACKORDER')?.title ?? f?.owed.find((o) => o.title)?.title ?? null;
  const values: Record<string, string | null> = {
    first_name: f?.firstName ?? null,
    club: f?.club ?? null,
    plan: f?.plan ?? null,
    paid_through: f?.paidThrough ? day(f.paidThrough) : null,
    carrier: f?.shipment?.carrier ?? null,
    tracking: f?.shipment?.tracking ?? null,
    shipped_on: f?.shipment?.shippedOn ? day(f.shipment.shippedOn) : null,
    delivered_on: f?.shipment?.deliveredOn ? day(f.shipment.deliveredOn) : null,
    replacement_tracking: f?.shipment?.replacementTracking ?? null,
    book: owedBook ?? f?.shipment?.books[0] ?? null,
  };
  const missing = new Set<string>();
  const text = template.replace(/\{([a-z_]+)\}/g, (_, key: string) => {
    const v = values[key];
    if (v) return v;
    if (key === 'first_name') return 'there'; // "Hi there" reads fine; no check needed
    missing.add(key);
    return `[check: ${key.replace(/_/g, ' ')}]`;
  });
  return { text, missing: [...missing] };
}

/** What to confirm before sending, from the situation and the records. */
export function checksFor(situation: Situation, f: Facts | null): string[] {
  const checks: string[] = [];
  if (!f) checks.push('No customer matches this e-mail: find them by name or tracking code before answering.');
  if (f && f.addressValid === false) checks.push('The address on file is incomplete: fix it on Details before anything ships.');
  if (situation === 'wismo-delivered' && f?.shipment?.deliveredOn) checks.push('Compare the delivery address on the package with Details.');
  if (situation === 'wismo-lost') checks.push('Send it again from Shipments (Send again, cause: lost by the carrier) before replying.');
  if (situation === 'damaged' || situation === 'wrong-item') checks.push('Send the book from Shipments (Send again) and pick only the affected book.');
  if (situation === 'stock-delay' || situation === 'wismo-not-yet') checks.push('Do not promise a date; if other books are waiting, send them now (New package).');
  if (situation === 'cancel') checks.push('Cancel in the billing provider first; the reply confirms what was done.');
  if (situation === 'address-change' || situation === 'address-needed') checks.push('If a box is already packed, ask Logistics to change the label (4-hour deadline).');
  if (f && f.openProblems.length) checks.push(`Open problems on this customer: ${[...new Set(f.openProblems)].join('; ')}.`);
  return checks;
}

function factLines(f: Facts) {
  const lines: { label: string; value: string }[] = [];
  if (f.club) lines.push({ label: 'Plan', value: `${f.club}, ${f.plan} (${f.subscriptionStatus?.toLowerCase()})${f.paidThrough ? `, paid through ${day(f.paidThrough)}` : ''}` });
  if (f.lastPayment) lines.push({ label: 'Last payment', value: `${f.lastPayment.status.toLowerCase()} on ${day(f.lastPayment.at)}` });
  if (f.shipment) {
    const s = f.shipment;
    const when = s.deliveredOn ? `delivered ${day(s.deliveredOn)}` : s.shippedOn ? `shipped ${day(s.shippedOn)}` : 'being packed';
    lines.push({ label: 'Last package', value: `${s.books.join(', ')}: ${s.status.toLowerCase().replace('_', ' ')}, ${when}${s.tracking ? `, ${s.carrier} ${s.tracking}` : ''}` });
    if (s.replacementTracking) lines.push({ label: 'Replacement', value: s.replacementTracking });
  }
  if (f.owed.length) lines.push({ label: 'Still owed', value: f.owed.map((o) => `${o.title ?? 'title to be announced'} (${o.status.toLowerCase()})`).join(', ') });
  if (f.addressValid === false) lines.push({ label: 'Address', value: 'incomplete' });
  return lines;
}

/** A stable small number from an id, so the same conversation starts on the same wording. */
function hash(id: string) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return Math.abs(h);
}
