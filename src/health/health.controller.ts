import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get } from '@nestjs/common';
import { Queue } from 'bullmq';
import { FULFILLMENT_QUEUE } from '../fulfillment/fulfillment.queue.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(FULFILLMENT_QUEUE) private readonly queue: Queue,
  ) {}

  /**
   * Always 200 while the process is up, so the container is not restarted for a dependency
   * it cannot fix. The body says which dependency is down.
   */
  @Get()
  async check() {
    const db = await withTimeout(this.prisma.$queryRaw`SELECT 1`, 2000).then(() => 'ok', () => 'down');
    const redis = await withTimeout(this.queue.getVersion(), 1000).then(() => 'ok', () => 'down'); // any Redis round trip
    return { status: db === 'ok' && redis === 'ok' ? 'ok' : 'degraded', db, redis };
  }
}
