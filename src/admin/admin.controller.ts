import { AlertsService } from '../integrations/slack/alerts.service.ts';
import { SlackService } from '../integrations/slack/slack.service.ts';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Query, UseGuards, ForbiddenException } from '@nestjs/common';
import { ShipmentStatus } from '../generated/prisma/client.ts';
import { FulfillmentQueue } from '../fulfillment/fulfillment.queue.ts';
import { FulfillmentService } from '../fulfillment/fulfillment.service.ts';
import { WeeklyReportService } from '../reports/weekly-report.service.ts';
import { MetricsService } from '../metrics/metrics.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { SimulatorService, simulatorEnabled } from '../simulator/simulator.service.ts';
import { AdminGuard } from './admin.guard.ts';
import { clock } from '../common/clock.ts';

const CARRIER_STATUSES: ShipmentStatus[] = ['IN_TRANSIT', 'DELIVERED', 'RETURNED', 'LOST'];

/** Operations console API. Heavy work goes through the fulfillment queue. */
@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: FulfillmentQueue,
    private readonly fulfillment: FulfillmentService,
    private readonly simulator: SimulatorService,
    private readonly metrics: MetricsService,
    private readonly report: WeeklyReportService,
    private readonly alerts: AlertsService,
    private readonly slack: SlackService,
  ) {}

  /** Setup check: one message to the configured Slack channel. */
  @Post('slack/test')
  slackTest() {
    return this.slack.post(':wave: bookclub-ops is connected to this channel.');
  }

  /** Runs the alert check now (it also runs every 15 minutes when Slack is configured). */
  @Post('alerts/check')
  alertsCheck() {
    return this.alerts.check();
  }

  /** The weekly report as text; ?send=true posts it to Slack when a webhook is configured. */
  @Post('report/weekly')
  weeklyReport(@Query('send') send?: string) {
    return send === 'true' ? this.report.send() : this.report.build();
  }

  /** Operational metrics for [from, to). Dates as YYYY-MM-DD; default: the 30 days before business today. */
  @Get('metrics')
  overview(@Query('from') from?: string, @Query('to') to?: string) {
    const parse = (v: string | undefined, name: string) => {
      if (v === undefined) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequestException(`${name} must be YYYY-MM-DD`);
      const d = new Date(`${v}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) throw new BadRequestException(`${name} is not a valid date`);
      return d;
    };
    const range = { from: parse(from, 'from'), to: parse(to, 'to') };
    if (range.from && range.to && !(range.from < range.to)) throw new BadRequestException('from must be before to');
    return this.metrics.overview(range).catch((e) => {
      if (e instanceof RangeError) throw new BadRequestException(e.message);
      throw e;
    });
  }

  @Get('cycles')
  listCycles(@Query('club') club?: string, @Query('market') market?: string) {
    return this.prisma.cycle.findMany({
      where: {
        club: club ? { slug: club } : undefined,
        market: market ? { code: market.toUpperCase() as 'US' | 'BR' } : undefined,
      },
      orderBy: [{ club: { slug: 'asc' } }, { market: { code: 'asc' } }, { number: 'asc' }],
      select: {
        id: true,
        number: true,
        startsAt: true,
        endsAt: true,
        club: { select: { slug: true } },
        market: { select: { code: true } },
        title: { select: { id: true, sku: true } },
      },
    });
  }

  @Get('cycles/:id')
  cycleSummary(@Param('id') id: string) {
    return this.fulfillment.cycleSummary(id);
  }

  @Post('cycles/:id/open')
  openCycle(@Param('id') cycleId: string, @Body() body: { titleId?: string } = {}) {
    return this.queue.add({ name: 'open-cycle', data: { cycleId, titleId: body?.titleId } });
  }

  @Post('cycles/:id/batches')
  createBatch(@Param('id') cycleId: string) {
    return this.queue.add({ name: 'create-batch', data: { cycleId } });
  }

  @Post('batches/:id/dispatch')
  dispatch(@Param('id') batchId: string) {
    return this.queue.add({ name: 'dispatch-batch', data: { batchId } });
  }

  @Get('jobs/:id')
  async job(@Param('id') id: string) {
    const status = await this.queue.status(id);
    if (!status) throw new NotFoundException(`Job not found: ${id}`);
    return status;
  }

  /** Carrier status update (the demo has no real carrier, so it is posted here). */
  @Post('shipments/:id/events')
  shipmentEvent(@Param('id') id: string, @Body() body: { status?: string; at?: string }) {
    const status = body?.status as ShipmentStatus;
    if (!CARRIER_STATUSES.includes(status)) {
      throw new BadRequestException(`status must be one of ${CARRIER_STATUSES.join(', ')}`);
    }
    const at = body.at ? new Date(body.at) : clock.now();
    if (Number.isNaN(at.getTime())) throw new BadRequestException('at must be an ISO date');
    return this.fulfillment.recordShipmentEvent(id, status, at);
  }

  @Post('titles/:id/stock')
  receiveStock(@Param('id') titleId: string, @Body() body: { qty?: number }) {
    const qty = Number(body?.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException('qty must be a positive integer');
    return this.fulfillment.receiveStock(titleId, qty);
  }

  /** Runs the catalog calendar now (live: also runs daily). */
  @Post('calendar/run')
  runCalendar() {
    if (simulatorEnabled()) throw new ForbiddenException('the demo calendar is driven by the simulator');
    return this.queue.add({ name: 'calendar', data: {} });
  }

  @Get('schedulers')
  schedulers() {
    return this.queue.schedulers();
  }

  @Get('simulator')
  async simulatorState() {
    return { enabled: simulatorEnabled(), ...((await this.simulator.state()) ?? { started: false }) };
  }

  /** Advances the demo company N simulated days (in the background). */
  @Post('simulator/run')
  runSimulator(@Body() body: { days?: number }) {
    if (!simulatorEnabled()) throw new ForbiddenException('the simulator is disabled in this environment');
    const days = Number(body?.days ?? 1);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new BadRequestException('days must be 1 to 365');
    return this.queue.add({ name: 'simulate', data: { days } });
  }

  @Post('shipments/:id/reship')
  reship(@Param('id') id: string, @Body() body: { causeCode?: string }) {
    if (!body?.causeCode) throw new BadRequestException('causeCode is required');
    return this.fulfillment.reship(id, body.causeCode);
  }
}
