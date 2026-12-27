import { Injectable } from '@nestjs/common';
import { fxToUsd } from '../../metrics/metrics.service.ts';
import { IncidentWorkflowService } from '../../incidents/incident-workflow.service.ts';
import { PrismaService } from '../../prisma/prisma.service.ts';
import { SlackService } from './slack.service.ts';

const SECTOR: Record<string, string> = {
  SUPPORT: 'Support',
  LOGISTICS: 'Logistics',
  FINANCE: 'Finance',
  COMMERCIAL: 'Commercial',
  REGISTRATION: 'Registration',
  EXTERNAL: 'Third parties',
};
/** A problem worth a ping on its own: US$50 or more (converted). Below that it waits for the work list. */
export const COSTLY_USD_CENTS = 5000;
const SHOW = 5;
const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(cents / 100);

/**
 * The few things worth interrupting someone for, posted to Slack. Everything else stays in the
 * teams' work lists. Each alert goes out once: the row remembers it was announced.
 *  - an urgent ask (4 hours) between teams, the moment it is made;
 *  - an ask that passed its deadline;
 *  - a costly problem from the last day.
 * Demo visitors' asks (sandbox) never reach Slack.
 */
@Injectable()
export class AlertsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slack: SlackService,
    private readonly workflow: IncidentWorkflowService,
  ) {}

  async urgentAsk(h: { id: string; toSector: string; fromSector: string | null; askedByName: string; ask: string; sandbox: string | null }) {
    if (h.sandbox || !this.slack.alertsOn()) return { sent: false };
    const from = h.fromSector ? SECTOR[h.fromSector] : 'Management';
    return this.slack.post(`:rotating_light: *Urgent ask for ${SECTOR[h.toSector]}* from ${h.askedByName} (${from}), due in 4 hours:\n>${h.ask.slice(0, 300)}`);
  }

  /** Late asks and costly problems not announced yet. Runs every 15 minutes. */
  async check() {
    if (!this.slack.alertsOn()) return { late: 0, costly: 0, sent: false };
    const now = await this.workflow.now();
    const lines: string[] = [];

    const late = await this.prisma.handoff.findMany({
      where: { status: 'OPEN', sandbox: null, dueAt: { lt: now }, lateAlertedAt: null },
      include: { customer: true },
      orderBy: { dueAt: 'asc' },
    });
    if (late.length) {
      lines.push(`:hourglass: *${late.length} ${late.length === 1 ? 'ask is' : 'asks are'} past the deadline*`);
      for (const h of late.slice(0, SHOW)) {
        const who = h.customer ? ` about ${this.slack.link(`customer/${h.customerId}`, h.customer.name ?? h.customer.email)}` : '';
        lines.push(`• ${SECTOR[h.toSector]}${who}: ${h.ask.slice(0, 120)}`);
      }
      if (late.length > SHOW) lines.push(`…and ${late.length - SHOW} more in their work lists.`);
    }

    const recent = await this.prisma.incident.findMany({
      where: { alertedAt: null, status: { not: 'RESOLVED' }, costCents: { gt: 0 }, at: { gte: new Date(now.getTime() - 24 * 3600_000) } },
      include: { cause: true },
    });
    const costly = recent
      .filter((i) => Math.round(i.costCents * fxToUsd(i.currency)) >= COSTLY_USD_CENTS)
      .sort((a, b) => b.costCents * fxToUsd(b.currency) - a.costCents * fxToUsd(a.currency));
    if (costly.length) {
      lines.push(`:moneybag: *${costly.length} costly ${costly.length === 1 ? 'problem' : 'problems'} in the last day*`);
      for (const i of costly.slice(0, SHOW)) {
        lines.push(`• ${this.slack.link(`problem/${i.id}`, i.cause.description)}: ${money(i.costCents, i.currency)}, ${SECTOR[i.ownerSector]} to fix`);
      }
      if (costly.length > SHOW) lines.push(`…and ${costly.length - SHOW} more.`);
    }

    if (!lines.length) return { late: 0, costly: 0, sent: false };
    const res = await this.slack.post(lines.join('\n'));
    if (res.sent) {
      // Marked only once Slack has them, so an outage means the next run tries again.
      await this.prisma.handoff.updateMany({ where: { id: { in: late.map((h) => h.id) } }, data: { lateAlertedAt: now } });
      await this.prisma.incident.updateMany({ where: { id: { in: costly.map((i) => i.id) } }, data: { alertedAt: now } });
    }
    return { late: late.length, costly: costly.length, sent: res.sent };
  }
}
