import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Sector, User } from '../generated/prisma/client.ts';
import type { Actor } from '../incidents/incident-workflow.service.ts';
import { SANDBOX_TTL_MS } from '../incidents/incident-workflow.service.ts';
import { scopeOf } from '../auth/session.guard.ts';
import { addDays } from '../common/dates.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { MetricsService } from '../metrics/metrics.service.ts';
import { FulfillmentService } from '../fulfillment/fulfillment.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { monthlyCents } from '../common/plans.ts';

/** A copy count at or under this is worth a purchase order before the next cycle. */
export const LOW_STOCK = 10;
/** A package in transit for longer than this is late enough to chase the carrier. */
export const STUCK_IN_TRANSIT_DAYS = 10;
/** A declined charge stays "at risk" this long: after it the subscription is lost or recovered. */
const AT_RISK_DAYS = 30;

/**
 * The numbers each operational sector checks every morning, next to its work list:
 * logistics looks at stock and packages, finance at the money at risk.
 */
@Injectable()
export class SectorViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly metrics: MetricsService,
    private readonly fulfillment: FulfillmentService,
  ) {}

  async logistics(user: User) {
    this.allow(user, 'LOGISTICS');
    const scope = scopeOf(user);
    const now = await this.metrics.today();

    // Titles that matter: ones a cycle uses or someone is waiting for.
    const titles = await this.prisma.title.findMany({
      where: { OR: [{ cycles: { some: {} } }, { entitlements: { some: { status: { in: ['RESERVED', 'BACKORDER', 'PENDING'] } } } }] },
      orderBy: { sku: 'asc' },
    });
    const stock = await Promise.all(
      titles.map(async (t) => {
        const [pos, waiting] = await Promise.all([
          this.inventory.position(t.id),
          this.prisma.entitlement.count({ where: { titleId: t.id, status: 'BACKORDER' } }),
        ]);
        return { sku: t.sku, title: t.name, onHand: pos.onHand, reserved: pos.reserved, available: pos.available, waitingForStock: waiting, low: pos.available <= LOW_STOCK };
      }),
    );

    const markets = await this.prisma.market.findMany({ where: scope.markets ? { code: { in: scope.markets } } : {}, orderBy: { code: 'asc' } });
    const since = addDays(now, -30);
    const deliveries = await Promise.all(
      markets.map(async (m) => {
        const where = { customer: { marketId: m.id }, createdAt: { gte: since } };
        const grouped = await this.prisma.shipment.groupBy({ by: ['status'], where, _count: true });
        const count = (s: string) => grouped.find((g) => g.status === s)?._count ?? 0;
        const shipped = grouped.reduce((n, g) => n + g._count, 0);
        const stuck = await this.prisma.shipment.count({
          where: { customer: { marketId: m.id }, status: 'IN_TRANSIT', createdAt: { lt: addDays(now, -STUCK_IN_TRANSIT_DAYS) } },
        });
        const lost = count('LOST');
        const returned = count('RETURNED');
        return {
          market: m.code,
          shipped,
          delivered: count('DELIVERED'),
          inTransit: count('IN_TRANSIT') + count('LABEL_CREATED'),
          lost,
          returned,
          stuckInTransit: stuck,
          failureRate: shipped ? Math.round(((lost + returned) / shipped) * 1000) / 10 : 0,
        };
      }),
    );

    return {
      now,
      lowStockThreshold: LOW_STOCK,
      stuckAfterDays: STUCK_IN_TRANSIT_DAYS,
      stock: stock.sort((a, b) => a.available - b.available || a.sku.localeCompare(b.sku)),
      deliveries,
    };
  }

  async finance(user: User) {
    this.allow(user, 'FINANCE');
    const scope = scopeOf(user);
    const now = await this.metrics.today();
    const since = addDays(now, -AT_RISK_DAYS);
    const markets = await this.prisma.market.findMany({ where: scope.markets ? { code: { in: scope.markets } } : {}, orderBy: { code: 'asc' } });

    const byMarket = await Promise.all(
      markets.map(async (m) => {
        const inMarket = { customer: { marketId: m.id } };
        const pastDue = await this.prisma.subscription.findMany({
          where: { ...inMarket, status: 'PAST_DUE' },
          include: { planVersion: true, customer: { select: { id: true, email: true, name: true } } },
          orderBy: { paidThrough: 'asc' },
        });
        const [failed, recovered, collected] = await Promise.all([
          this.prisma.payment.aggregate({ where: { ...inMarket, kind: 'CHARGE', status: 'FAILED', at: { gte: since } }, _sum: { amountCents: true }, _count: true }),
          this.prisma.incident.count({ where: { marketId: m.id, kind: 'PAYMENT_FAILURE', at: { gte: since }, actions: { some: { kind: 'RESOLVE', note: 'A later charge went through', sandbox: null } } } }),
          this.prisma.payment.aggregate({ where: { ...inMarket, kind: 'CHARGE', status: 'SUCCEEDED', at: { gte: since } }, _sum: { amountCents: true } }),
        ]);
        const failures = await this.prisma.incident.count({ where: { marketId: m.id, kind: 'PAYMENT_FAILURE', at: { gte: since } } });
        return {
          market: m.code,
          currency: m.currency,
          collectedCents: collected._sum.amountCents ?? 0,
          declinedCents: failed._sum.amountCents ?? 0,
          declinedCharges: failed._count,
          recoveredCharges: recovered,
          recoveryRate: failures ? Math.round((recovered / failures) * 1000) / 10 : null,
          // What the company stops receiving every month if these subscriptions are lost.
          atRiskMonthlyCents: pastDue.reduce((n, s) => n + monthlyCents(s.planVersion.priceCents, s.planVersion.interval), 0),
          pastDue: pastDue.map((s) => ({
            subscriptionId: s.id,
            customer: s.customer,
            priceCents: s.planVersion.priceCents,
            interval: s.planVersion.interval,
            paidThrough: s.paidThrough,
          })),
        };
      }),
    );
    return { now, periodDays: AT_RISK_DAYS, markets: byMarket };
  }

  /**
   * Commercial: what goes out next (and what still needs a title), who is subscribed, why people
   * leave (split into what a team can act on and what it cannot), and where recurring revenue
   * is heading if the last 30 days repeat.
   */
  async commercial(actor: Actor) {
    const user = actor.user;
    this.allow(user, 'COMMERCIAL');
    const scope = scopeOf(user);
    const now = await this.metrics.today();
    const since = addDays(now, -30);
    const markets = await this.prisma.market.findMany({ where: scope.markets ? { code: { in: scope.markets } } : {}, orderBy: { code: 'asc' } });
    const marketIds = markets.map((m) => m.id);

    const cycles = await this.prisma.cycle.findMany({
      where: { marketId: { in: marketIds }, endsAt: { gte: now }, startsAt: { lte: addDays(now, 60) } },
      include: { club: true, market: true, title: true, _count: { select: { entitlements: { where: { status: { not: 'PENDING' } } } } } },
      orderBy: [{ startsAt: 'asc' }, { club: { slug: 'asc' } }, { market: { code: 'asc' } }],
    });
    const picks = actor.sandbox
      ? await this.prisma.curationChoice.findMany({
          where: { sandbox: actor.sandbox, cycleId: { in: cycles.map((c) => c.id) }, createdAt: { gt: new Date(Date.now() - SANDBOX_TTL_MS) } },
          include: { title: true },
        })
      : [];
    const titles = await this.prisma.title.findMany({ orderBy: { sku: 'asc' } });

    const upcoming = cycles.map((c) => {
      const pick = picks.find((p) => p.cycleId === c.id);
      const prefix = `${c.club.slug.toUpperCase()}-`;
      return {
        id: c.id,
        club: c.club.name,
        market: c.market.code,
        number: c.number,
        startsAt: c.startsAt,
        title: pick ? pick.title.name : (c.title?.name ?? null),
        pickedByYou: !!pick,
        opened: c._count.entitlements > 0,
        // A title can be picked until copies start being set aside (yearly members already
        // hold a pending place in future cycles; that does not lock the pick).
        canPick: c._count.entitlements === 0 && (user.role !== 'STAFF' || user.sector === 'COMMERCIAL'),
        candidates: c._count.entitlements === 0 ? titles.filter((t) => t.sku.startsWith(prefix)).map((t) => ({ id: t.id, name: t.name })) : [],
      };
    });

    const subscribers = await Promise.all(
      markets.map(async (m) => {
        const active = await this.prisma.subscription.groupBy({ by: ['planVersionId'], where: { status: { in: ['ACTIVE', 'PAST_DUE'] }, customer: { marketId: m.id } }, _count: true });
        const versions = await this.prisma.planVersion.findMany({ where: { id: { in: active.map((a) => a.planVersionId) } }, include: { plan: { include: { club: true } } } });
        const byClub = new Map<string, number>();
        for (const a of active) {
          const club = versions.find((v) => v.id === a.planVersionId)!.plan.club.name;
          byClub.set(club, (byClub.get(club) ?? 0) + a._count);
        }
        const [started, ended] = await Promise.all([
          this.prisma.subscription.count({ where: { customer: { marketId: m.id }, startedAt: { gte: since } } }),
          this.prisma.subscription.count({ where: { customer: { marketId: m.id }, canceledAt: { gte: since } } }),
        ]);
        const total = [...byClub.values()].reduce((n, x) => n + x, 0);
        return { market: m.code, currency: m.currency, total, started, ended, byClub: [...byClub.entries()].map(([club, count]) => ({ club, count })).sort((a, b) => b.count - a.count) };
      }),
    );

    const canceled = await this.prisma.subscription.groupBy({
      by: ['cancelCause'],
      where: { customer: { marketId: { in: marketIds } }, canceledAt: { gte: since } },
      _count: true,
    });
    const causes = await this.prisma.cause.findMany({ where: { code: { in: canceled.map((c) => c.cancelCause).filter((c): c is string => !!c) } } });
    const reasons = canceled
      .map((c) => {
        const cause = causes.find((x) => x.code === c.cancelCause);
        return { cause: c.cancelCause ?? 'UNKNOWN', description: cause?.description ?? 'Unknown', originSector: cause?.originSector ?? 'EXTERNAL', count: c._count };
      })
      .sort((a, b) => b.count - a.count);

    const metrics = await this.metrics.overview();
    const projection = markets.map((m) => {
      const s = subscribers.find((x) => x.market === m.code)!;
      const mrr = (metrics.markets as Record<string, { mrrCents: number }>)[m.code]?.mrrCents ?? 0;
      const net = s.total ? (s.started - s.ended) / s.total : 0;
      return { market: m.code, currency: m.currency, mrrCents: mrr, netChange: Math.round(net * 1000) / 10, projectedMrrCents: Math.round(mrr * (1 + net)) };
    });

    return { now, upcoming, subscribers, reasons, projection };
  }

  /**
   * Picks the title of a cycle that has not opened yet. On live it is the calendar's input; in
   * the demo it is kept for the visitor only, like every other demo change.
   */
  async pickTitle(actor: Actor, cycleId: string, titleId: unknown) {
    const user = actor.user;
    if (user.role === 'STAFF' && user.sector !== 'COMMERCIAL') throw new ForbiddenException('commercial picks the titles');
    if (typeof titleId !== 'string') throw new BadRequestException('titleId is required');
    const scope = scopeOf(user);
    const cycle = await this.prisma.cycle.findFirst({
      where: { id: cycleId, market: scope.markets ? { code: { in: scope.markets } } : undefined },
      include: { club: true, _count: { select: { entitlements: { where: { status: { not: 'PENDING' } } } } } },
    });
    if (!cycle) throw new NotFoundException('cycle not found');
    if (cycle._count.entitlements > 0) throw new ConflictException('this cycle is already open; its copies are being set aside');
    const title = await this.prisma.title.findUnique({ where: { id: titleId } });
    if (!title || !title.sku.startsWith(`${cycle.club.slug.toUpperCase()}-`)) throw new BadRequestException(`pick a title of ${cycle.club.name}`);

    if (actor.sandbox) {
      await this.prisma.curationChoice.upsert({
        where: { cycleId_sandbox: { cycleId, sandbox: actor.sandbox } },
        create: { cycleId, titleId, sandbox: actor.sandbox, chosenBy: user.name },
        update: { titleId, chosenBy: user.name, createdAt: new Date() },
      });
      await this.prisma.curationChoice.deleteMany({ where: { createdAt: { lte: new Date(Date.now() - SANDBOX_TTL_MS) } } });
      return { cycleId, title: title.name, sandbox: true };
    }
    // Same path as the calendar: the cycle gets the title and waiting members get their copy.
    await this.fulfillment.assignTitle(cycleId, titleId);
    return { cycleId, title: title.name, sandbox: false };
  }

  /** Each sector's numbers are for that sector and for management. */
  private allow(user: User, sector: Sector) {
    if (user.role === 'STAFF' && user.sector !== sector) throw new ForbiddenException(`${sector.toLowerCase()} and management only`);
  }
}
