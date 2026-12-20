import { ForbiddenException, Injectable } from '@nestjs/common';
import { Sector, User } from '../generated/prisma/client.ts';
import { scopeOf } from '../auth/session.guard.ts';
import { addDays } from '../common/dates.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { MetricsService } from '../metrics/metrics.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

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
          atRiskMonthlyCents: pastDue.reduce((n, s) => n + (s.planVersion.interval === 'YEAR' ? Math.round(s.planVersion.priceCents / 12) : s.planVersion.priceCents), 0),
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

  /** Each sector's numbers are for that sector and for management. */
  private allow(user: User, sector: Sector) {
    if (user.role === 'STAFF' && user.sector !== sector) throw new ForbiddenException(`${sector.toLowerCase()} and management only`);
  }
}
