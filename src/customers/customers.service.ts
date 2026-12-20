import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { scopeOf } from '../auth/session.guard.ts';
import { type Actor, IncidentWorkflowService } from '../incidents/incident-workflow.service.ts';
import { isShippable, type PostalAddress, recordAddress } from './address.ts';

const SEARCH_MIN = 2;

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
        OR: [{ email: { contains: term, mode: 'insensitive' } }, { name: { contains: term, mode: 'insensitive' } }],
      },
      include: { market: { select: { code: true } } },
      orderBy: { email: 'asc' },
      take: 20,
    });
    return rows.map((c) => ({ id: c.id, name: c.name, email: c.email, market: c.market.code }));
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
