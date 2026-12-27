import { Injectable } from '@nestjs/common';
import { clock } from '../common/clock.ts';
import { MarketCode, Sector } from '../generated/prisma/client.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

const DAY = 24 * 3600 * 1000;

/** Demo exchange rate, only to rank sectors across markets. Per-market figures stay in their own currency. */
export const fxToUsd = (currency: string) =>
  currency === 'BRL' ? Number(process.env.FX_BRL_USD ?? 0.18) : 1;

const rate = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 10000) / 10000 : null);
const num = (v: bigint | number | null | undefined) => Number(v ?? 0);

export interface SectorCost {
  sector: Sector;
  count: number;
  costUsdCents: number;
  costByCurrency: Record<string, number>;
}

/**
 * Operational metrics for a period [from, to). Every figure comes from business timestamps
 * (payments, incidents, shipment events), so a period means the same thing for real and
 * simulated data. The heart of it is the incident cost by ORIGIN sector next to the cost
 * by the sector where it SURFACED: that is what tells a manager where to act.
 */
@Injectable()
export class MetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  /** Business "today": the simulated date when the demo simulator runs, the real date otherwise. */
  async today(): Promise<Date> {
    const sim = await this.prisma.simulationState.findUnique({ where: { id: 1 } });
    const now = sim ? new Date(sim.startDate.getTime() + sim.day * DAY) : clock.now();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }

  async overview(range?: { from?: Date; to?: Date }) {
    const to = range?.to ?? (await this.today());
    const from = range?.from ?? new Date(to.getTime() - 30 * DAY);
    if (!(from < to)) throw new RangeError('from must be before to');

    const [markets, fulfillment, support, stock, incidents] = await Promise.all([
      this.markets(from, to),
      this.fulfillment(from, to),
      this.support(from, to),
      this.stock(),
      this.incidentCosts(from, to),
    ]);
    return {
      period: { from: from.toISOString(), to: to.toISOString() },
      fx: { BRL_USD: fxToUsd('BRL'), note: 'demo rate, used only for cross-market totals' },
      markets,
      fulfillment,
      support,
      stock,
      incidents: incidents.summary,
      focus: this.focus(incidents.summary.byOrigin, incidents.allCauses),
    };
  }

  // ───────────── Revenue & subscriptions, per market ─────────────

  private async markets(from: Date, to: Date) {
    const result: Partial<Record<MarketCode, unknown>> = {};
    const markets = await this.prisma.market.findMany({ orderBy: { code: 'asc' } });
    for (const m of markets) {
      const [subs] = await this.prisma.$queryRaw<
        { active_start: bigint; active_end: bigint; new: bigint; canceled: bigint; mrr: bigint }[]
      >`
        SELECT
          COUNT(*) FILTER (WHERE s."startedAt" < ${from} AND (s."canceledAt" IS NULL OR s."canceledAt" >= ${from})) AS active_start,
          COUNT(*) FILTER (WHERE s."startedAt" < ${to} AND (s."canceledAt" IS NULL OR s."canceledAt" >= ${to})) AS active_end,
          COUNT(*) FILTER (WHERE s."startedAt" >= ${from} AND s."startedAt" < ${to}) AS new,
          COUNT(*) FILTER (WHERE s."canceledAt" >= ${from} AND s."canceledAt" < ${to}) AS canceled,
          COALESCE(SUM(v."priceCents" / CASE v.interval WHEN 'YEAR' THEN 12.0 WHEN 'TWO_YEARS' THEN 24.0 WHEN 'THREE_YEARS' THEN 36.0 ELSE 1.0 END)
            FILTER (WHERE s."startedAt" < ${to} AND (s."canceledAt" IS NULL OR s."canceledAt" >= ${to})), 0)::bigint AS mrr
        FROM "Subscription" s
        JOIN "Customer" c ON c.id = s."customerId"
        JOIN "PlanVersion" v ON v.id = s."planVersionId"
        WHERE c."marketId" = ${m.id}`;

      const [pay] = await this.prisma.$queryRaw<{ revenue: bigint; succeeded: bigint }[]>`
        SELECT COALESCE(SUM(p."amountCents"), 0)::bigint AS revenue, COUNT(*) AS succeeded
        FROM "Payment" p JOIN "Customer" c ON c.id = p."customerId"
        WHERE c."marketId" = ${m.id} AND p.kind = 'CHARGE' AND p.status = 'SUCCEEDED'
          AND p.at >= ${from} AND p.at < ${to}`;

      // Every failed attempt raised an incident, including the ones paid later.
      const failed = await this.prisma.incident.count({
        where: { marketId: m.id, kind: 'PAYMENT_FAILURE', at: { gte: from, lt: to } },
      });

      result[m.code] = {
        currency: m.currency,
        revenueCents: num(pay.revenue),
        mrrCents: num(subs.mrr),
        subscriptions: {
          activeAtStart: num(subs.active_start),
          activeAtEnd: num(subs.active_end),
          new: num(subs.new),
          canceled: num(subs.canceled),
          churnRate: rate(num(subs.canceled), num(subs.active_start)),
        },
        charges: {
          succeeded: num(pay.succeeded),
          failedAttempts: failed,
          failureRate: rate(failed, failed + num(pay.succeeded)),
        },
      };
    }
    return result;
  }

  // ───────────── Fulfillment ─────────────

  private async fulfillment(from: Date, to: Date) {
    const events = await this.prisma.shipmentEvent.groupBy({
      by: ['status'],
      where: { at: { gte: from, lt: to } },
      _count: true,
    });
    const ev = (s: string) => events.find((e) => e.status === s)?._count ?? 0;
    const [batches, late, reships] = await Promise.all([
      this.prisma.batch.count({ where: { dispatchedAt: { gte: from, lt: to } } }),
      this.prisma.incident.count({ where: { kind: 'LATE_DISPATCH', at: { gte: from, lt: to } } }),
      this.prisma.incident.count({ where: { kind: 'RESHIP', at: { gte: from, lt: to } } }),
    ]);
    const dispatched = ev('IN_TRANSIT');
    return {
      packagesDispatched: dispatched,
      delivered: ev('DELIVERED'),
      lost: ev('LOST'),
      returned: ev('RETURNED'),
      reships,
      batchesDispatched: batches,
      lateBatches: late,
      onTimeBatchRate: batches ? rate(batches - late, batches) : null,
      lossRate: rate(ev('LOST') + ev('RETURNED'), dispatched),
    };
  }

  // ───────────── Support ─────────────

  /**
   * Tickets opened in the period. The point is the split by cause: support receives every
   * contact, but most of the volume is created by failures elsewhere (or by no failure at all).
   */
  private async support(from: Date, to: Date) {
    const perMarket = await this.prisma.$queryRaw<
      { code: MarketCode; opened: bigint; reopened: bigint; first_response_h: number | null; resolution_h: number | null }[]
    >`
      SELECT m.code,
        COUNT(*) AS opened,
        COUNT(*) FILTER (WHERE t."reopenedCount" > 0) AS reopened,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM t."firstResponseAt" - t."openedAt") / 3600)
          FILTER (WHERE t."firstResponseAt" IS NOT NULL) AS first_response_h,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM t."resolvedAt" - t."openedAt") / 3600)
          FILTER (WHERE t."resolvedAt" IS NOT NULL) AS resolution_h
      FROM "Ticket" t JOIN "Market" m ON m.id = t."marketId"
      WHERE t."openedAt" >= ${from} AND t."openedAt" < ${to}
      GROUP BY m.code ORDER BY m.code`;

    const where = { openedAt: { gte: from, lt: to } };
    const [byReason, byCause, causes] = await Promise.all([
      this.prisma.ticket.groupBy({ by: ['reason'], where, _count: true }),
      this.prisma.ticket.groupBy({ by: ['causeCode'], where, _count: true }),
      this.prisma.cause.findMany(),
    ]);
    const sectorOf = new Map(causes.map((c) => [c.code, c.originSector]));
    const opened = perMarket.reduce((n, m) => n + num(m.opened), 0);

    const bySector = new Map<string, number>();
    for (const row of byCause) {
      const key = row.causeCode ? sectorOf.get(row.causeCode)! : 'NO_FAILURE';
      bySector.set(key, (bySector.get(key) ?? 0) + row._count);
    }
    const causedBy = [...bySector.entries()]
      .map(([sector, count]) => ({ sector, count, share: rate(count, opened) }))
      .sort((a, b) => b.count - a.count || a.sector.localeCompare(b.sector));
    const internal = causedBy.filter((c) => c.sector !== 'NO_FAILURE' && c.sector !== 'EXTERNAL').reduce((n, c) => n + c.count, 0);
    const round1 = (h: number | null) => (h === null ? null : Math.round(h * 10) / 10);

    return {
      opened,
      // Share of support volume created by a failure in some internal sector.
      shareCausedByInternalFailures: rate(internal, opened),
      causedBy,
      byReason: byReason
        .map((r) => ({ reason: r.reason, count: r._count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
      byMarket: Object.fromEntries(
        perMarket.map((m) => [
          m.code,
          {
            opened: num(m.opened),
            medianFirstResponseHours: round1(m.first_response_h),
            medianResolutionHours: round1(m.resolution_h),
            reopenRate: rate(num(m.reopened), num(m.opened)),
          },
        ]),
      ),
    };
  }

  /** Current stock position per title, lowest availability first. */
  private async stock() {
    const titles = await this.prisma.title.findMany({ orderBy: { sku: 'asc' } });
    const rows = [];
    for (const t of titles) {
      const p = await this.inventory.position(t.id);
      const backorders = await this.prisma.entitlement.count({ where: { titleId: t.id, status: 'BACKORDER' } });
      rows.push({ sku: t.sku, onHand: p.onHand, reserved: p.reserved, available: p.available, backorders });
    }
    return rows.sort((a, b) => a.available - b.available || a.sku.localeCompare(b.sku));
  }

  // ───────────── Where the cost comes from ─────────────

  private async incidentCosts(from: Date, to: Date) {
    const where = { at: { gte: from, lt: to } };
    const [byOrigin, bySurfaced, byCause, causes] = await Promise.all([
      this.prisma.incident.groupBy({ by: ['originSector', 'currency'], where, _count: true, _sum: { costCents: true } }),
      this.prisma.incident.groupBy({ by: ['surfacedIn', 'currency'], where, _count: true, _sum: { costCents: true } }),
      this.prisma.incident.groupBy({ by: ['causeCode', 'currency'], where, _count: true, _sum: { costCents: true } }),
      this.prisma.cause.findMany(),
    ]);

    const fold = (rows: { key: string; currency: string; count: number; cost: number }[]) => {
      const map = new Map<string, { count: number; costUsdCents: number; costByCurrency: Record<string, number> }>();
      for (const r of rows) {
        const acc = map.get(r.key) ?? { count: 0, costUsdCents: 0, costByCurrency: {} };
        acc.count += r.count;
        acc.costUsdCents += Math.round(r.cost * fxToUsd(r.currency));
        acc.costByCurrency[r.currency] = (acc.costByCurrency[r.currency] ?? 0) + r.cost;
        map.set(r.key, acc);
      }
      return [...map.entries()]
        .map(([key, v]) => ({ key, ...v }))
        .sort((a, b) => b.costUsdCents - a.costUsdCents || b.count - a.count || a.key.localeCompare(b.key));
    };

    const origin = fold(byOrigin.map((r) => ({ key: r.originSector, currency: r.currency, count: r._count, cost: r._sum.costCents ?? 0 })));
    const surfaced = fold(bySurfaced.map((r) => ({ key: r.surfacedIn, currency: r.currency, count: r._count, cost: r._sum.costCents ?? 0 })));
    const cause = fold(byCause.map((r) => ({ key: r.causeCode, currency: r.currency, count: r._count, cost: r._sum.costCents ?? 0 })));
    const sectorOf = new Map(causes.map((c) => [c.code, c.originSector]));

    const allCauses = cause.map(({ key, ...v }) => ({ cause: key, originSector: sectorOf.get(key)!, ...v }));
    return {
      summary: {
        totalUsdCents: origin.reduce((s, r) => s + r.costUsdCents, 0),
        byOrigin: origin.map(({ key, ...v }) => ({ sector: key as Sector, ...v })),
        bySurfaced: surfaced.map(({ key, ...v }) => ({ sector: key as Sector, ...v })),
        topCauses: allCauses.slice(0, 5),
      },
      allCauses,
    };
  }

  /** The internal sector generating the most cost, and its main cause. External causes are not actionable. */
  private focus(byOrigin: SectorCost[], topCauses: { cause: string; originSector: Sector; costUsdCents: number }[]) {
    const internal = byOrigin.filter((s) => s.sector !== 'EXTERNAL' && s.costUsdCents > 0);
    if (!internal.length) return null;
    const top = internal[0];
    const internalTotal = internal.reduce((s, r) => s + r.costUsdCents, 0);
    return {
      sector: top.sector,
      costUsdCents: top.costUsdCents,
      shareOfInternalCost: rate(top.costUsdCents, internalTotal),
      mainCause: topCauses.find((c) => c.originSector === top.sector)?.cause ?? null,
    };
  }
}
