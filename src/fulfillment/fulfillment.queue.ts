import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { FulfillmentService } from './fulfillment.service.ts';

export const FULFILLMENT_QUEUE = 'fulfillment';

export type FulfillmentJob =
  | { name: 'open-cycle'; data: { cycleId: string; titleId?: string } }
  | { name: 'create-batch'; data: { cycleId: string } }
  | { name: 'dispatch-batch'; data: { batchId: string } };

/** Producer: the only place jobs are added, with retry and cleanup policy in one spot. */
@Injectable()
export class FulfillmentQueue {
  constructor(@InjectQueue(FULFILLMENT_QUEUE) private readonly queue: Queue) {}

  async add(job: FulfillmentJob) {
    const added = await this.queue.add(job.name, job.data, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
      removeOnFail: { age: 30 * 24 * 3600 },
    });
    return { jobId: added.id!, name: job.name };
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

  constructor(private readonly fulfillment: FulfillmentService) {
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
      default:
        throw new Error(`Unknown job: ${job.name}`);
    }
  }
}
