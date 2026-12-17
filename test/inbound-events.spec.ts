import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { makeServices, resetDb } from './helpers.ts';

const { prisma, inbound } = makeServices();

beforeEach(() => resetDb(prisma));
afterAll(() => prisma.$disconnect());

const evt = (id = 'evt_123') => ({
  provider: 'STRIPE' as const,
  externalId: id,
  type: 'invoice.paid',
  payload: { amount: 2900 },
});

describe('idempotent webhook ingestion', () => {
  it('processes a new event once', async () => {
    let calls = 0;
    const res = await inbound.ingest(evt(), async () => {
      calls++;
    });

    expect(res.status).toBe('PROCESSED');
    expect(calls).toBe(1);
    expect((await prisma.inboundEvent.findFirstOrThrow()).processedAt).not.toBeNull();
  });

  it('a redelivered event does not run the handler again', async () => {
    let calls = 0;
    const handler = async () => {
      calls++;
    };

    await inbound.ingest(evt(), handler);
    const second = await inbound.ingest(evt(), handler);

    expect(second.status).toBe('DUPLICATE');
    expect(calls).toBe(1);
  });

  it('5 concurrent deliveries of the same event: the handler runs exactly once', async () => {
    let calls = 0;
    const handler = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
    };

    const results = await Promise.all(Array.from({ length: 5 }, () => inbound.ingest(evt(), handler)));

    expect(calls).toBe(1);
    expect(results.filter((r) => r.status === 'PROCESSED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'DUPLICATE')).toHaveLength(4);
    expect(await prisma.inboundEvent.count()).toBe(1);
  });

  it('a failed event keeps its error and is reprocessed on redelivery', async () => {
    const failed = await inbound.ingest(evt(), async () => {
      throw new Error('customer not found');
    });
    expect(failed).toMatchObject({ status: 'FAILED', error: 'customer not found' });

    let calls = 0;
    const retried = await inbound.ingest(evt(), async () => {
      calls++;
    });

    expect(retried.status).toBe('PROCESSED');
    expect(calls).toBe(1);
    const row = await prisma.inboundEvent.findFirstOrThrow();
    expect(row.error).toBeNull();
    expect(row.processedAt).not.toBeNull();
  });

  it('the same id from different providers is a different event', async () => {
    await inbound.ingest(evt('abc'), async () => {});
    const guru = await inbound.ingest({ ...evt('abc'), provider: 'GURU' }, async () => {});

    expect(guru.status).toBe('PROCESSED');
    expect(await prisma.inboundEvent.count()).toBe(2);
  });
});
