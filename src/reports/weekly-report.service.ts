import { Injectable, Logger } from '@nestjs/common';
import { fxToUsd, MetricsService } from '../metrics/metrics.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { addDays } from '../common/dates.ts';

const SECTOR_NAME: Record<string, string> = {
  SUPPORT: 'Support',
  LOGISTICS: 'Logistics',
  FINANCE: 'Finance',
  COMMERCIAL: 'Commercial',
  REGISTRATION: 'Registration',
  EXTERNAL: 'Third parties',
};

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(cents / 100);

/**
 * The Monday message to the general manager: one screen of text that says which sector is
 * costing the most and what is still waiting, so the meeting starts from facts. Sent to a Slack
 * incoming webhook when SLACK_WEBHOOK_URL is set; otherwise only built (dry run).
 */
@Injectable()
export class WeeklyReportService {
  private readonly logger = new Logger(WeeklyReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
  ) {}

  async build() {
    const to = await this.metrics.today();
    const from = addDays(to, -7);
    const before = addDays(from, -7);

    const [now, prev] = await Promise.all([this.costBySector(from, to), this.costBySector(before, from)]);
    const total = sum(now.values());
    const prevTotal = sum(prev.values());
    const ranked = [...now.entries()].filter(([s]) => s !== 'EXTERNAL').sort((a, b) => b[1] - a[1]);

    const open = await this.prisma.incident.groupBy({ by: ['ownerSector'], where: { status: { not: 'RESOLVED' } }, _count: true });
    const lateAsks = await this.prisma.handoff.groupBy({ by: ['toSector'], where: { status: 'OPEN', sandbox: null, dueAt: { lt: to } }, _count: true });
    const overview = await this.metrics.overview({ from, to });

    const lines: string[] = [];
    lines.push(`*Week ${from.toISOString().slice(0, 10)} to ${addDays(to, -1).toISOString().slice(0, 10)}*`);
    lines.push(
      `Problems cost ${money(total, 'USD')} this week${prevTotal ? ` (${trend(total, prevTotal)} against the week before)` : ''}.`,
    );
    if (ranked[0]) {
      const [sector, cost] = ranked[0];
      const p = prev.get(sector) ?? 0;
      lines.push(`The biggest internal source is *${SECTOR_NAME[sector]}*: ${money(cost, 'USD')}${p ? `, ${trend(cost, p)}` : ''}.`);
    }
    for (const [sector, cost] of ranked.slice(1, 4)) lines.push(`• ${SECTOR_NAME[sector]}: ${money(cost, 'USD')}`);
    if (now.get('EXTERNAL')) lines.push(`• Third parties (carriers, card networks): ${money(now.get('EXTERNAL')!, 'USD')}`);

    const waiting = open.filter((o) => o._count > 0).sort((a, b) => b._count - a._count);
    if (waiting.length) lines.push(`Still open: ${waiting.map((o) => `${SECTOR_NAME[o.ownerSector]} ${o._count}`).join(', ')}.`);
    if (lateAsks.length) lines.push(`Late asks between teams: ${lateAsks.map((a) => `${SECTOR_NAME[a.toSector]} ${a._count}`).join(', ')}.`);

    for (const [code, m] of Object.entries(overview.markets as Record<string, { currency: string; revenueCents: number; subscriptions: { new: number; canceled: number } }>)) {
      lines.push(`${code}: ${money(m.revenueCents, m.currency)} collected, ${m.subscriptions.new} new and ${m.subscriptions.canceled} canceled subscriptions.`);
    }
    return { from, to, text: lines.join('\n') };
  }

  /** Builds the report and posts it when a webhook is configured. */
  async send() {
    const report = await this.build();
    const url = process.env.SLACK_WEBHOOK_URL;
    if (!url) return { ...report, sent: false, reason: 'SLACK_WEBHOOK_URL is not set' };
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: report.text }) });
    if (!res.ok) {
      this.logger.error(`Slack answered ${res.status}`);
      return { ...report, sent: false, reason: `Slack answered ${res.status}` };
    }
    return { ...report, sent: true };
  }

  /** Cost in USD cents by origin sector for [from, to). */
  private async costBySector(from: Date, to: Date) {
    const rows = await this.prisma.incident.groupBy({ by: ['originSector', 'currency'], where: { at: { gte: from, lt: to } }, _sum: { costCents: true } });
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.originSector, (out.get(r.originSector) ?? 0) + Math.round((r._sum.costCents ?? 0) * fxToUsd(r.currency)));
    return out;
  }
}

function sum(xs: Iterable<number>) {
  let n = 0;
  for (const x of xs) n += x;
  return n;
}

function trend(now: number, before: number) {
  const change = Math.round(((now - before) / before) * 100);
  return change === 0 ? 'the same' : change > 0 ? `up ${change}%` : `down ${-change}%`;
}
