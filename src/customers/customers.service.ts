import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { scopeOf } from '../auth/session.guard.ts';
import { type Actor, IncidentWorkflowService } from '../incidents/incident-workflow.service.ts';
import { isShippable, type PostalAddress, recordAddress } from './address.ts';
import { planLabel } from '../common/plans.ts';

const SEARCH_MIN = 2;

const EVENT: Record<string, string> = {
  IN_TRANSIT: 'On the way with the carrier',
  DELIVERED: 'Delivered',
  RETURNED: 'Returned to us',
  LOST: 'Lost by the carrier',
  CANCELED: 'Canceled',
};

/**
 * The customer card: everything the company knows about one customer on one screen, so nobody
 * has to open the billing tool, the helpdesk and the logistics system to answer one question.
 */
@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workflow: IncidentWorkflowService,
  ) {}

  async search(actor: Actor, q: string) {
    const term = q.trim();
    if (term.length < SEARCH_MIN) throw new BadRequestException(`type at least ${SEARCH_MIN} characters`);
    const scope = scopeOf(actor.user);
    const rows = await this.prisma.customer.findMany({
      where: {
        market: scope.markets ? { code: { in: scope.markets } } : undefined,
        // What an agent has at hand: e-mail, name, a tracking code, or an id from Stripe or the helpdesk.
        OR: [
          { email: { contains: term, mode: 'insensitive' } },
          { name: { contains: term, mode: 'insensitive' } },
          { shipments: { some: { tracking: { equals: term, mode: 'insensitive' } } } },
          { refs: { some: { externalId: term } } },
          { subscriptions: { some: { externalId: term } } },
        ],
      },
      include: {
        market: { select: { code: true } },
        subscriptions: { where: { status: { not: 'CANCELED' } }, include: { planVersion: { include: { plan: { include: { club: true } } } } } },
      },
      orderBy: { email: 'asc' },
      take: 20,
    });
    return rows.map((c) => ({
      id: c.id,
      name: c.name,
      email: c.email,
      market: c.market.code,
      clubs: c.subscriptions.map((s) => `${s.planVersion.plan.club.name}, ${planLabel(s.planVersion.interval, s.planVersion.plan.tier)}`),
    }));
  }

  async card(actor: Actor, id: string) {
    const c = await this.find(actor, id);
    const [addresses, subscriptions, payments, shipments, entitlements, tickets, problems] = await Promise.all([
      this.prisma.address.findMany({ where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: 5 }),
      this.prisma.subscription.findMany({
        where: { customerId: id },
        include: { planVersion: { include: { plan: { include: { club: true } } } } },
        orderBy: { startedAt: 'desc' },
      }),
      this.prisma.payment.findMany({ where: { customerId: id }, orderBy: { at: 'desc' }, take: 12 }),
      this.prisma.shipment.findMany({
        where: { customerId: id },
        include: { events: { orderBy: { at: 'desc' }, take: 1 }, items: { include: { entitlement: { include: { title: true } } } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.prisma.entitlement.findMany({
        where: { customerId: id, status: { in: ['PENDING', 'RESERVED', 'BACKORDER'] } },
        include: { title: true, cycle: { include: { club: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.ticket.findMany({ where: { customerId: id }, include: { cause: true }, orderBy: { openedAt: 'desc' }, take: 10 }),
      this.workflow.forCustomer(actor, id),
    ]);

    const shippable = addresses.find((a) => a.valid) ?? null;
    return {
      id: c.id,
      name: c.name,
      email: c.email,
      market: c.market.code,
      currency: c.market.currency,
      // On the business calendar: the first subscription (the row's own timestamp is wall-clock).
      since: subscriptions.at(-1)?.startedAt ?? null,
      address: {
        latest: addresses[0] ? addressView(addresses[0]) : null,
        shippable: shippable ? addressView(shippable) : null,
      },
      subscriptions: subscriptions.map((s) => ({
        id: s.id,
        club: s.planVersion.plan.club.name,
        interval: s.planVersion.interval,
        tier: s.planVersion.plan.tier,
        plan: planLabel(s.planVersion.interval, s.planVersion.plan.tier),
        priceCents: s.planVersion.priceCents,
        status: s.status,
        startedAt: s.startedAt,
        paidThrough: s.paidThrough,
        canceledAt: s.canceledAt,
        cancelCause: s.cancelCause,
      })),
      payments: payments.map((p) => ({ id: p.id, kind: p.kind, status: p.status, amountCents: p.amountCents, currency: p.currency, at: p.at })),
      shipments: shipments.map((s) => ({
        id: s.id,
        status: s.status,
        carrier: s.carrier,
        tracking: s.tracking,
        createdAt: s.createdAt,
        lastEventAt: s.events[0]?.at ?? null,
        reship: s.batchId === null,
        titles: s.items.map((i) => i.entitlement.title?.name).filter(Boolean),
      })),
      waiting: entitlements.map((e) => ({
        id: e.id,
        status: e.status,
        title: e.title?.name ?? null,
        club: e.cycle?.club.name ?? null,
        cycle: e.cycle?.number ?? null,
      })),
      tickets: tickets.map((t) => ({
        id: t.id,
        status: t.status,
        channel: t.channel,
        reason: t.reason,
        subject: t.subject,
        openedAt: t.openedAt,
        cause: t.cause ? { code: t.cause.code, originSector: t.cause.originSector } : null,
      })),
      problems,
      can: { editAddress: this.canEditAddress(actor) },
    };
  }

  /** Every charge and refund, newest first. */
  async payments(actor: Actor, id: string) {
    const c = await this.find(actor, id);
    const rows = await this.prisma.payment.findMany({ where: { customerId: id }, orderBy: { at: 'desc' }, take: 500 });
    // A one-off purchase is the source of the book it bought; anything else is the subscription.
    const bought = await this.prisma.entitlement.findMany({
      where: { customerId: id, source: 'PURCHASE', sourceId: { in: rows.map((p) => p.id) } },
      include: { title: true },
    });
    const what = (p: (typeof rows)[number]) => {
      if (p.kind === 'REFUND') return 'Refund';
      const book = bought.find((b) => b.sourceId === p.id);
      return book ? `One-off: ${book.title?.name ?? 'add-on'}` : 'Subscription';
    };
    return {
      currency: c.market.currency,
      items: rows.map((p) => ({ id: p.id, kind: p.kind, what: what(p), status: p.status, amountCents: p.amountCents, currency: p.currency, at: p.at, provider: p.provider, reference: p.externalId })),
    };
  }

  /**
   * Every book the customer is owed or got, and why: their subscription's cycle, a bonus, or a
   * one-off purchase. "Shipped" and "delivered" come from the package that carried it.
   */
  async books(actor: Actor, id: string) {
    await this.find(actor, id);
    const rows = await this.prisma.entitlement.findMany({
      where: { customerId: id },
      include: {
        title: true,
        cycle: { include: { club: true } },
        shipmentItems: { include: { shipment: { include: { events: { orderBy: { at: 'asc' } } } } } },
        changes: { orderBy: { at: 'asc' } },
      },
      orderBy: [{ createdAt: 'desc' }, { seq: 'desc' }],
    });
    const titleIds = rows.flatMap((e) => e.changes.map((ch) => ch.fromTitleId)).filter((t): t is string => !!t);
    const names = new Map((await this.prisma.title.findMany({ where: { id: { in: titleIds } } })).map((t) => [t.id, t.name]));
    return rows.map((e) => {
      const packages = e.shipmentItems.map((i) => i.shipment).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const last = packages.at(-1);
      return {
        id: e.id,
        source: e.source,
        title: e.title?.name ?? null,
        club: e.cycle?.club.name ?? null,
        cycle: e.cycle ? { number: e.cycle.number, startsAt: e.cycle.startsAt } : null,
        why: whyOwed(e),
        swaps: e.changes.map((ch) => ({ from: ch.fromTitleId ? names.get(ch.fromTitleId) ?? null : null, by: ch.byName, reason: ch.reason, at: ch.at })),
        open: ['PENDING', 'RESERVED', 'BACKORDER'].includes(e.status),
        status: e.status,
        since: e.createdAt,
        shippedAt: packages[0]?.createdAt ?? null,
        deliveredAt: last?.events.find((ev) => ev.status === 'DELIVERED')?.at ?? null,
        packages: packages.length,
        lastShipmentId: last?.id ?? null,
      };
    });
  }

  /**
   * Packages, newest first, each with its full story: the batch it left in (opened, closed,
   * handed to the carrier), then every carrier update, and any replacement sent for it.
   */
  async shipments(actor: Actor, id: string) {
    await this.find(actor, id);
    const rows = await this.prisma.shipment.findMany({
      where: { customerId: id },
      include: {
        batch: { include: { cycle: { include: { club: true } } } },
        events: { orderBy: { at: 'asc' } },
        items: { include: { entitlement: { include: { title: true } } } },
        reshipsFrom: { include: { cause: true } },
        reshipsTo: { include: { cause: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((s) => {
      const steps: { at: Date; what: string; detail?: string }[] = [];
      if (s.batch) {
        const label = `${s.batch.cycle.club.name}, cycle ${s.batch.cycle.number}`;
        steps.push({ at: s.batch.createdAt, what: 'Batch opened', detail: label });
        if (s.batch.closedAt) steps.push({ at: s.batch.closedAt, what: 'Batch closed for packing' });
        if (s.batch.dispatchedAt) steps.push({ at: s.batch.dispatchedAt, what: 'Batch handed to the carrier' });
      }
      for (const r of s.reshipsTo) {
        steps.push({ at: r.createdAt, what: r.byName ? `Sent again by ${r.byName}` : 'Sent again to replace a package', detail: [r.cause.description, r.note].filter(Boolean).join(': ') });
      }
      if (s.origin === 'MANUAL') steps.push({ at: s.createdAt, what: `Created by ${s.createdByName ?? 'hand'}`, detail: s.note ?? undefined });
      steps.push({ at: s.createdAt, what: 'Label created', detail: [s.carrier, s.tracking].filter(Boolean).join(' ') || undefined });
      for (const ev of s.events) if (ev.status !== 'LABEL_CREATED') steps.push({ at: ev.at, what: EVENT[ev.status] ?? ev.status });
      for (const r of s.reshipsFrom) steps.push({ at: r.createdAt, what: 'Replacement sent', detail: [r.cause.description, r.byName && `by ${r.byName}`].filter(Boolean).join(', ') });
      steps.sort((a, b) => a.at.getTime() - b.at.getTime());
      const address = s.addressSnapshot as Record<string, string | null>;
      return {
        id: s.id,
        status: s.status,
        carrier: s.carrier,
        tracking: s.tracking,
        createdAt: s.createdAt,
        kind: s.batch ? 'CYCLE' : s.origin === 'MANUAL' ? 'MANUAL' : 'REPLACEMENT',
        replacedBy: s.reshipsFrom.length,
        cycle: s.batch ? `${s.batch.cycle.club.name}, cycle ${s.batch.cycle.number}` : null,
        titles: s.items.map((i) => ({ id: i.entitlementId, title: i.entitlement.title?.name ?? 'Title to be announced', source: i.entitlement.source })),
        address: [address.line1, address.city, address.region, address.postalCode].filter(Boolean).join(', '),
        steps,
      };
    });
  }

  /**
   * Registration (or support, on the customer's request) corrects the address. On live it is
   * stored and closes the customer's problems caused by the bad address. In the demo it stays in
   * the visitor's sandbox: those problems are resolved for them, the shared data is not touched.
   */
  async fixAddress(actor: Actor, id: string, body: unknown) {
    if (!this.canEditAddress(actor)) throw new ForbiddenException('registration or support can change addresses');
    const c = await this.find(actor, id);
    const a = parseAddress(body, c.market.code);
    if (!isShippable(a)) throw new BadRequestException(missingFor(a));

    const line = [a.line1, a.city, a.region, a.postalCode].filter(Boolean).join(', ');
    if (actor.sandbox) {
      const blocked = (await this.workflow.forCustomer(actor, id)).filter((p) => p.cause === 'ADDRESS_INVALID' && p.status !== 'RESOLVED');
      const resolved = await this.workflow.resolveInSandbox(
        { ...actor, sandbox: actor.sandbox },
        blocked.map((p) => p.id),
        `Address corrected: ${line}`,
      );
      return { saved: false, sandbox: true, resolved };
    }
    const open = { customerId: id, causeCode: 'ADDRESS_INVALID', status: { not: 'RESOLVED' as const } };
    const before = await this.prisma.incident.count({ where: open });
    await this.prisma.$transaction((tx) => recordAddress(tx, id, a, actor.user.name));
    const after = await this.prisma.incident.count({ where: open });
    return { saved: true, sandbox: false, resolved: before - after };
  }

  private canEditAddress(actor: Actor) {
    const u = actor.user;
    return u.role !== 'STAFF' || u.sector === 'REGISTRATION' || u.sector === 'SUPPORT';
  }

  private async find(actor: Actor, id: string) {
    const scope = scopeOf(actor.user);
    const where: Prisma.CustomerWhereInput = { id, market: scope.markets ? { code: { in: scope.markets } } : undefined };
    const c = await this.prisma.customer.findFirst({ where, include: { market: true } });
    if (!c) throw new NotFoundException('customer not found');
    return c;
  }
}

/** Why the customer gets this book, in the words an agent would use with them. */
function whyOwed(e: { source: string; sourceId: string; cycleId: string | null; cycle: { number: number; club: { name: string } } | null }) {
  const where = e.cycle ? `${e.cycle.club.name}, cycle ${e.cycle.number}` : null;
  if (e.source === 'SUBSCRIPTION') return where ?? 'Subscription';
  if (e.source === 'PURCHASE') return `Add-on bought for ${where ?? 'a cycle'}`;
  if (e.sourceId.startsWith('support:')) return 'Courtesy copy sent by support';
  return e.cycleId ? `Add-on included in the patron plan (${where})` : 'Patron pack: a book the club already released';
}

function addressView(a: { line1: string; line2: string | null; city: string; region: string; postalCode: string; country: string; valid: boolean; createdAt: Date }) {
  return { line1: a.line1, line2: a.line2, city: a.city, region: a.region, postalCode: a.postalCode, country: a.country, valid: a.valid, since: a.createdAt };
}

function parseAddress(body: unknown, marketCode: string): PostalAddress {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) || null : null);
  return {
    line1: str(b.line1),
    line2: str(b.line2),
    city: str(b.city, 80),
    region: str(b.region, 80),
    postalCode: str(b.postalCode, 20),
    country: str(b.country, 2)?.toUpperCase() ?? marketCode, // the market's country unless said otherwise
  };
}

function missingFor(a: PostalAddress) {
  const missing = [
    !a.line1 && 'street',
    !a.city && 'city',
    !a.postalCode && 'postal code',
    a.country === 'US' && !a.region && 'state',
  ].filter(Boolean);
  return `a carrier needs: ${missing.join(', ')}`;
}
