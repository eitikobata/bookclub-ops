import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { SimulatorService, simulatorEnabled } from '../simulator/simulator.service.ts';
import { clock } from '../common/clock.ts';
import { startOfUtcDay } from '../common/dates.ts';
import { WeeklyReportService } from '../reports/weekly-report.service.ts';
import { AlertsService } from '../integrations/slack/alerts.service.ts';
import { CalendarService } from './calendar.service.ts';
import { FulfillmentService } from './fulfillment.service.ts';

export const FULFILLMENT_QUEUE = 'fulfillment';

export type FulfillmentJob =
  | { name: 'open-cycle'; data: { cycleId: string; titleId?: string } }
  | { name: 'create-batch'; data: { cycleId: string } }
  | { name: 'dispatch-batch'; data: { batchId: string } }
  | { name: 'simulate'; data: { days: number } }
  | { name: 'calendar'; data: Record<string, never> }
  | { name: 'weekly-report'; data: Record<string, never> }
  | { name: 'alerts'; data: Record<string, never> };

const SIMULATOR_SCHEDULER = 'simulator-tick';
const CALENDAR_SCHEDULER = 'calendar-tick';
/** 09:00 UTC (06:00 in Brazil): before the warehouse day starts in either market. */
export const CALENDAR_CRON = '0 9 * * *';
const REPORT_SCHEDULER = 'weekly-report';
/** Mondays 11:00 UTC (08:00 in Brazil): in the manager's channel before the weekly meeting. */
export const REPORT_CRON = '0 11 * * 1';
const ALERTS_SCHEDULER = 'slack-alerts';
const ALERTS_EVERY_MS = 15 * 60_000;

/** One boot run per day: instances that start the same day share it (BullMQ ignores a duplicate jobId). */
export const calendarBootJobId = (now = new Date()) => `calendar-boot-${now.toISOString().slice(0, 10)}`;

/**
 * The boot run waits a minute: during a rolling deploy the previous container is still running
 * and consumes the same queue; an older version that does not know the job would fail it.
 */
export const calendarBootDelayMs = () => Number(process.env.CALENDAR_BOOT_DELAY_MS ?? 60_000);

/** Producer: the only place jobs are added, with retry and cleanup policy in one spot. */
@Injectable()
export class FulfillmentQueue implements OnModuleInit {
  private readonly logger = new Logger(FulfillmentQueue.name);

  constructor(@InjectQueue(FULFILLMENT_QUEUE) private readonly queue: Queue) {}

  /**
   * Demo: SIMULATOR_EVERY_MINUTES=N advances the company one simulated day every N minutes
   * (unset removes the schedule); the simulator keeps its own calendar.
   * Live (SIMULATOR_ENABLED=false): the catalog calendar runs daily on the real date, and once
   * at boot so a fresh deployment is never behind.
   */
  async onModuleInit() {
    const live = !simulatorEnabled();
    try {
      if (live) {
        await this.queue.upsertJobScheduler(CALENDAR_SCHEDULER, { pattern: CALENDAR_CRON, tz: 'UTC' }, { name: 'calendar', data: {} });
        const bootId = calendarBootJobId();
        const previous = await this.queue.getJob(bootId);
        if (previous && (await previous.isFailed())) await previous.remove(); // a failed run must not block today's retry
        await this.add({ name: 'calendar', data: {} }, { jobId: bootId, delay: calendarBootDelayMs() });
      } else {
        await this.queue.removeJobScheduler(CALENDAR_SCHEDULER);
      }
      // The report goes out only where someone set a channel for it.
      if (process.env.SLACK_WEBHOOK_URL) {
        await this.queue.upsertJobScheduler(REPORT_SCHEDULER, { pattern: REPORT_CRON, tz: 'UTC' }, { name: 'weekly-report', data: {} });
      } else {
        await this.queue.removeJobScheduler(REPORT_SCHEDULER);
      }
      if (process.env.SLACK_WEBHOOK_URL && process.env.SLACK_ALERTS !== 'off') {
        await this.queue.upsertJobScheduler(ALERTS_SCHEDULER, { every: ALERTS_EVERY_MS }, { name: 'alerts', data: {} });
      } else {
        await this.queue.removeJobScheduler(ALERTS_SCHEDULER);
      }
    } catch (e) {
      this.logger.error(`could not update the calendar schedule: ${(e as Error).message}`);
    }

    const minutes = live ? 0 : Number(process.env.SIMULATOR_EVERY_MINUTES);
    try {
      if (minutes > 0) {
        await this.queue.upsertJobScheduler(SIMULATOR_SCHEDULER, { every: minutes * 60_000 }, { name: 'simulate', data: { days: 1 } });
        this.logger.log(`simulator scheduled every ${minutes} min`);
      } else {
        await this.queue.removeJobScheduler(SIMULATOR_SCHEDULER);
      }
    } catch (e) {
      // Redis down at boot: the API still starts; the schedule is applied on the next boot.
      this.logger.error(`could not update the simulator schedule: ${(e as Error).message}`);
    }
  }

  async add(job: FulfillmentJob, opts: { jobId?: string; delay?: number } = {}) {
    const added = await this.queue.add(job.name, job.data, {
      ...opts,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
      removeOnFail: { age: 30 * 24 * 3600 },
    });
    return { jobId: added.id!, name: job.name };
  }

  /** Ids of the recurring jobs registered in this deployment's queue. */
  async schedulers(): Promise<string[]> {
    const list = await this.queue.getJobSchedulers();
    return list.map((j) => j.key ?? j.id ?? j.name).sort();
  }

  async status(jobId: string) {
    const job = await this.queue.getJob(jobId);
    if (!job) return null;
    return {
      jobId: job.id,
      name: job.name,
      state: await job.getState(),
      attemptsMade: job.attemptsMade,
      result: job.returnvalue ?? null,
      error: job.failedReason ?? null,
    };
  }
}

/** Consumer. Every handler is safe to retry: the service methods are idempotent. */
@Processor(FULFILLMENT_QUEUE)
export class FulfillmentProcessor extends WorkerHost {
  private readonly logger = new Logger(FulfillmentProcessor.name);

  constructor(
    private readonly fulfillment: FulfillmentService,
    private readonly simulator: SimulatorService,
    private readonly calendar: CalendarService,
    private readonly report: WeeklyReportService,
    private readonly alerts: AlertsService,
  ) {
    super();
  }

  async process(job: Job) {
    this.logger.log(`${job.name} ${JSON.stringify(job.data)} (attempt ${job.attemptsMade + 1})`);
    switch (job.name) {
      case 'open-cycle': {
        const { cycleId, titleId } = job.data as { cycleId: string; titleId?: string };
        const assigned = titleId ? await this.fulfillment.assignTitle(cycleId, titleId) : [];
        const granted = await this.fulfillment.grantCycle(cycleId);
        return { assigned: assigned.length, granted: granted.granted };
      }
      case 'create-batch':
        return this.fulfillment.createBatch((job.data as { cycleId: string }).cycleId);
      case 'dispatch-batch':
        return this.fulfillment.dispatchBatch((job.data as { batchId: string }).batchId);
      case 'simulate': {
        const reports = await this.simulator.run((job.data as { days: number }).days);
        return { days: reports.length, last: reports.at(-1) ?? null };
      }
      case 'calendar':
        // Live only: no title chooser, curation stays with a person.
        return this.calendar.run(startOfUtcDay(clock.now()));
      case 'weekly-report': {
        const r = await this.report.send();
        return { sent: r.sent, reason: 'reason' in r ? r.reason : undefined };
      }
      case 'alerts':
        return this.alerts.check();
      default:
        throw new Error(`Unknown job: ${job.name}`);
    }
  }
}
