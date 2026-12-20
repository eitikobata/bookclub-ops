import { Injectable } from '@nestjs/common';
import { Prisma, Sector, TicketStatus } from '../generated/prisma/client.ts';
import { DAY } from '../common/dates.ts';
import { fxToUsd, MetricsService } from '../metrics/metrics.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import type { Scope } from '../auth/session.guard.ts';

type Relation = 'ORIGINATED' | 'SURFACED' | 'BOTH';

/**
 * What each person sees at work. A sector sees two things about operational problems: the ones
 * it caused (to fix them) and the ones that landed on it (to know who to talk to). Markets
 * restrict every record. ADMIN and MANAGER see every sector.
 */
@Injectable()
export class WorkspaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
  ) {}

  async incidents(scope: Scope, range: { from?: Date; to?: Date }, sectorFilter?: Sector) {
    const to = range.to ?? (await this.metrics.today());
    const from = range.from ?? new Date(to.getTime() - 30 * DAY);
    const sector = scope.sector ?? sectorFilter ?? null; // STAFF can never widen their own sector

    const where: Prisma.IncidentWhereInput = {
      at: { gte: from, lt: to },
      market: scope.markets ? { code: { in: scope.markets } } : undefined,
      OR: sector ? [{ originSector: sector }, { surfacedIn: sector }] : undefined,
    };
    const rows = await this.prisma.incident.findMany({
      where,
      orderBy: [{ at: 'desc' }, { id: 'asc' }],
      include: { market: { select: { code: true } } },
    });

    const relation = (r: { originSector: Sector; surfacedIn: Sector }): Relation | null => {
      if (!sector) return null;
      if (r.originSector === sector && r.surfacedIn === sector) return 'BOTH';
      return r.originSector === sector ? 'ORIGINATED' : 'SURFACED';
    };

    const usd = (r: { costCents: number; currency: string }) => Math.round(r.costCents * fxToUsd(r.currency));

    const byCause = new Map<string, { cause: string; relation: Relation | null; originSector: Sector; count: number; costCents: Record<string, number>; costUsdCents: number }>();
    // Where problems start and where they land, as pairs: the data behind the flow diagram.
    const flows = new Map<string, { from: Sector; to: Sector; count: number; costUsdCents: number }>();
    for (const r of rows) {
      const rel = relation(r);
      const key = `${r.causeCode}|${rel}`;
      const acc = byCause.get(key) ?? { cause: r.causeCode, relation: rel, originSector: r.originSector, count: 0, costCents: {}, costUsdCents: 0 };
      acc.count++;
      acc.costCents[r.currency] = (acc.costCents[r.currency] ?? 0) + r.costCents;
      acc.costUsdCents += usd(r);
      byCause.set(key, acc);

      const fkey = `${r.originSector}>${r.surfacedIn}`;
      const flow = flows.get(fkey) ?? { from: r.originSector, to: r.surfacedIn, count: 0, costUsdCents: 0 };
      flow.count++;
      flow.costUsdCents += usd(r);
      flows.set(fkey, flow);
    }

    return {
      scope: { sector, markets: scope.markets },
      period: { from: from.toISOString(), to: to.toISOString() },
      total: rows.length,
      byCause: [...byCause.values()].sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause)),
      flows: [...flows.values()].sort((a, b) => b.costUsdCents - a.costUsdCents || a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
      recent: rows.slice(0, 50).map((r) => ({
        id: r.id,
        at: r.at,
        market: r.market.code,
        kind: r.kind,
        cause: r.causeCode,
        originSector: r.originSector,
        surfacedIn: r.surfacedIn,
        relation: relation(r),
        costCents: r.costCents,
        currency: r.currency,
        refId: r.refId,
      })),
    };
  }

  causes() {
    return this.prisma.cause.findMany({ orderBy: { code: 'asc' }, select: { code: true, description: true, originSector: true } });
  }

  /** The support queue: unresolved first by default, newest first, with what we know of the cause. */
  async tickets(scope: Scope, status?: TicketStatus, limit = 50) {
    const rows = await this.prisma.ticket.findMany({
      where: {
        status: status ?? { not: 'RESOLVED' },
        market: scope.markets ? { code: { in: scope.markets } } : undefined,
      },
      orderBy: [{ openedAt: 'desc' }, { id: 'asc' }],
      take: Math.min(Math.max(limit, 1), 200),
      include: { market: { select: { code: true } }, customer: { select: { email: true, name: true } }, cause: true },
    });
    return rows.map((t) => ({
      id: t.id,
      market: t.market.code,
      provider: t.provider,
      externalId: t.externalId,
      channel: t.channel,
      status: t.status,
      reason: t.reason,
      subject: t.subject,
      openedAt: t.openedAt,
      firstResponseAt: t.firstResponseAt,
      reopenedCount: t.reopenedCount,
      customer: t.customer,
      cause: t.cause ? { code: t.cause.code, originSector: t.cause.originSector, classifiedBy: t.classifiedBy } : null,
    }));
  }
}
