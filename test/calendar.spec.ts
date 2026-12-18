import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BillingService } from '../src/billing/billing.service.ts';
import { seedDemo } from '../src/demo/seed-data.ts';
import { CalendarService } from '../src/fulfillment/calendar.service.ts';
import { calendarBootJobId, FULFILLMENT_QUEUE, FulfillmentQueue } from '../src/fulfillment/fulfillment.queue.ts';
import { FulfillmentService } from '../src/fulfillment/fulfillment.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';
import { ADMIN_KEY, createTestApp } from './app.ts';
import { resetDb } from './helpers.ts';

let app: INestApplication;
let prisma: PrismaService;
let baseUrl: string;
let calendar: CalendarService;

beforeAll(async () => {
  ({ app, prisma, baseUrl } = await createTestApp());
  calendar = app.get(CalendarService);
});
afterAll(() => app.close());

beforeEach(async () => {
  await resetDb(prisma);
  await seedDemo(prisma); // cycles 1-3: Jan–Mar 2027 for every club and market
});

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const agoraUs = () =>
  prisma.cycle.findMany({ where: { club: { slug: 'agora' }, market: { code: 'US' } }, orderBy: { number: 'asc' } });

describe('catalog calendar', () => {
  it('keeps two months of monthly cycles ahead, contiguous, and a second run changes nothing', async () => {
    const first = await calendar.run(d('2027-02-15'));
    expect(first.created).toBe(2 * 6); // Apr and May for 3 clubs x 2 markets

    const cycles = await agoraUs();
    expect(cycles.map((c) => c.startsAt.toISOString().slice(0, 10))).toEqual(['2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01']);
    for (let i = 1; i < cycles.length; i++) {
      expect(cycles[i].number).toBe(cycles[i - 1].number + 1);
      expect(cycles[i - 1].endsAt.getTime()).toBe(cycles[i].startsAt.getTime() - 1000);
    }

    expect(await calendar.run(d('2027-02-15'))).toMatchObject({ created: 0 });
  });

  it('opens an upcoming cycle to yearly subscribers but leaves the title to curation when no chooser is given', async () => {
    const v = await prisma.planVersion.findFirstOrThrow({ where: { plan: { name: 'agora-us-year' }, version: 1 } });
    await prisma.externalPrice.create({ data: { provider: 'STRIPE', externalId: 'price_y', planVersionId: v.id } });
    await app.get(BillingService).recordPaidInvoice({
      provider: 'STRIPE',
      invoiceExternalId: 'in_y',
      subscriptionExternalId: 'sub_y',
      priceExternalId: 'price_y',
      customer: { externalId: 'cus_y', email: 'yearly@example.com', name: 'Yearly', shippingAddress: { line1: '1 A St', line2: null, city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } },
      amountCents: 29900,
      currency: 'USD',
      periodStart: d('2027-01-15'),
      periodEnd: d('2028-01-15'),
    });
    // Paid once for a year, but only Jan–Mar existed then.
    expect(await prisma.entitlement.count({ where: { sourceId: { not: '' }, customer: { email: 'yearly@example.com' } } })).toBe(3);

    const report = await calendar.run(d('2027-03-20')); // April starts within 20 days
    expect(report.titlesAssigned).toBe(0);
    const april = (await agoraUs()).find((c) => c.startsAt.toISOString().startsWith('2027-04'))!;
    expect(april.titleId).toBeNull();
    const ent = await prisma.entitlement.findFirstOrThrow({ where: { cycleId: april.id } });
    expect(ent).toMatchObject({ status: 'PENDING', titleId: null });

    // Curation picks the title later; the waiting entitlement is reserved then.
    const title = await prisma.title.findFirstOrThrow({ where: { sku: { startsWith: 'AGORA-' } } });
    await app.get(FulfillmentService).assignTitle(april.id, title.id);
    expect(await prisma.entitlement.findUniqueOrThrow({ where: { id: ent.id } })).toMatchObject({ status: 'RESERVED', titleId: title.id });
  });

  it('a chooser assigns titles only to cycles that are opening and have none', async () => {
    const [title, curated] = await prisma.title.findMany({ where: { sku: { startsWith: 'AGORA-' } }, orderBy: { sku: 'asc' }, take: 2 });
    // A person already chose the Brazilian March title: the chooser must not be asked about it.
    const brMarch = await prisma.cycle.findFirstOrThrow({ where: { number: 3, club: { slug: 'agora' }, market: { code: 'BR' } } });
    await prisma.cycle.update({ where: { id: brMarch.id }, data: { titleId: curated.id } });
    const asked: string[] = [];
    await calendar.run(d('2027-03-20'), (cycle, club) => {
      asked.push(cycle.id);
      return club.slug === 'agora' ? title.id : undefined;
    });
    // In every club and market: March (open, untitled in the seed) and April (created now).
    // January and February have titles; May is not opening yet.
    const opening = await prisma.cycle.findMany({ where: { number: { in: [3, 4] }, id: { not: brMarch.id } }, select: { id: true } });
    expect(asked.sort()).toEqual(opening.map((c) => c.id).sort());
    expect(await prisma.cycle.findUniqueOrThrow({ where: { id: brMarch.id } })).toMatchObject({ titleId: curated.id });
    const titled = (await agoraUs()).filter((c) => c.titleId === title.id).map((c) => c.number);
    expect(titled).toEqual([3, 4]);
  });
});

describe('live scheduling', () => {
  const admin = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/admin${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY } });

  it('the demo has no calendar job and refuses a manual run', async () => {
    expect(await (await admin('/schedulers')).json()).not.toContain('calendar-tick');
    expect((await admin('/calendar/run', { method: 'POST' })).status).toBe(403);
  });

  it('live registers the daily job, runs once at boot (once per day) and allows manual runs', async () => {
    const queue = app.get(FulfillmentQueue);
    const raw = app.get<Queue>(getQueueToken(FULFILLMENT_QUEUE));
    const bootId = calendarBootJobId();
    await (await raw.getJob(bootId))?.remove(); // a previous test run left today's boot job
    const calendarJobs = async () => (await raw.getJobs(['waiting', 'active', 'completed', 'failed', 'delayed'])).filter((j) => j.name === 'calendar' && !j.repeatJobKey).length;
    const before = await calendarJobs();
    process.env.SIMULATOR_ENABLED = 'false';
    process.env.CALENDAR_BOOT_DELAY_MS = '0';
    try {
      await queue.onModuleInit();
      await queue.onModuleInit(); // a second instance booting the same day
      expect(await (await admin('/schedulers')).json()).toContain('calendar-tick');

      let job;
      for (let i = 0; i < 100; i++) {
        job = await queue.status(bootId);
        if (job?.state === 'completed' || job?.state === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(job).toMatchObject({ state: 'completed' });
      expect(await calendarJobs()).toBe(before + 1); // two boots, one run

      const manual = await admin('/calendar/run', { method: 'POST' });
      expect(manual.status).toBe(201);
      const { jobId } = await manual.json();
      for (let i = 0; i < 100; i++) {
        job = await queue.status(jobId);
        if (job?.state === 'completed' || job?.state === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(job).toMatchObject({ state: 'completed' });
    } finally {
      delete process.env.SIMULATOR_ENABLED;
      delete process.env.CALENDAR_BOOT_DELAY_MS;
      await queue.onModuleInit(); // back to demo: the calendar schedule is removed
    }
    expect(await (await admin('/schedulers')).json()).not.toContain('calendar-tick');
  });

  it('the boot run is delayed by default, so an older container still draining the queue cannot take it', async () => {
    const queue = app.get(FulfillmentQueue);
    const raw = app.get<Queue>(getQueueToken(FULFILLMENT_QUEUE));
    const bootId = calendarBootJobId();
    await (await raw.getJob(bootId))?.remove();
    process.env.SIMULATOR_ENABLED = 'false';
    try {
      await queue.onModuleInit();
      const job = await raw.getJob(bootId);
      expect(await job!.getState()).toBe('delayed');
      expect(job!.opts.delay).toBe(60_000);
    } finally {
      delete process.env.SIMULATOR_ENABLED;
      await (await raw.getJob(bootId))?.remove();
      await queue.onModuleInit();
    }
  });

  it("a failed boot run (e.g. taken by an old container) is replaced by the next boot the same day", async () => {
    const queue = app.get(FulfillmentQueue);
    const raw = app.get<Queue>(getQueueToken(FULFILLMENT_QUEUE));
    const bootId = calendarBootJobId();
    await (await raw.getJob(bootId))?.remove();
    // What an older worker does with a job type it does not know.
    const stale = await raw.add('calendar-from-the-future', {}, { jobId: bootId });
    for (let i = 0; i < 100 && !(await stale.isFailed()); i++) await new Promise((r) => setTimeout(r, 100));
    expect(await stale.isFailed()).toBe(true);

    process.env.SIMULATOR_ENABLED = 'false';
    process.env.CALENDAR_BOOT_DELAY_MS = '0';
    try {
      await queue.onModuleInit();
      let state;
      for (let i = 0; i < 100; i++) {
        state = (await queue.status(bootId))?.state;
        if (state === 'completed' || state === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await queue.status(bootId)).toMatchObject({ name: 'calendar', state: 'completed' });
    } finally {
      delete process.env.SIMULATOR_ENABLED;
      delete process.env.CALENDAR_BOOT_DELAY_MS;
      await queue.onModuleInit();
    }
  });
});
