import { Injectable } from '@nestjs/common';
import { Club, Cycle } from '../generated/prisma/client.ts';
import { addDays, addMonths, DAY } from '../common/dates.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { FulfillmentService } from './fulfillment.service.ts';

/** How far ahead cycles exist, and how early a cycle opens to yearly subscribers. */
export const CALENDAR = { aheadDays: 60, openDaysBefore: 20 };

/** Picks the title of a cycle that has none yet; undefined leaves it to curation. */
export type TitleChooser = (cycle: Cycle, club: Club) => Promise<string | undefined> | string | undefined;

export interface CalendarReport {
  created: number;
  opened: number;
  titlesAssigned: number;
  granted: number;
}

/**
 * The catalog calendar, shared by the simulator (simulated today) and the live environment
 * (a daily job on the real today). Monthly cycles are created two months ahead; a cycle that
 * starts within 20 days is opened: yearly subscribers whose paid period covers it get their
 * entitlement. Choosing the title is curation, so only the caller decides it (the simulator
 * picks one; live leaves it to a person, through POST /admin/cycles/:id/open).
 * Idempotent: running it twice on the same day changes nothing.
 */
@Injectable()
export class CalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfillment: FulfillmentService,
  ) {}

  async run(today: Date, chooseTitle?: TitleChooser): Promise<CalendarReport> {
    const report: CalendarReport = { created: 0, opened: 0, titlesAssigned: 0, granted: 0 };
    const clubs = await this.prisma.club.findMany({ orderBy: { slug: 'asc' } });
    const markets = await this.prisma.market.findMany({ orderBy: { code: 'asc' } });

    for (const club of clubs) {
      for (const market of markets) {
        // The first cycle of a club in a market is a business decision (seeded), never invented here.
        let last = await this.prisma.cycle.findFirst({ where: { clubId: club.id, marketId: market.id }, orderBy: { number: 'desc' } });
        while (last && last.startsAt.getTime() - today.getTime() < CALENDAR.aheadDays * DAY) {
          const startsAt = addMonths(last.startsAt, 1);
          last = await this.prisma.cycle.create({
            data: {
              clubId: club.id,
              marketId: market.id,
              number: last.number + 1,
              startsAt,
              endsAt: new Date(addMonths(startsAt, 1).getTime() - 1000),
            },
          });
          report.created++;
        }
      }

      const upcoming = await this.prisma.cycle.findMany({
        where: { clubId: club.id, startsAt: { lte: addDays(today, CALENDAR.openDaysBefore) }, endsAt: { gte: today } },
        orderBy: [{ market: { code: 'asc' } }, { number: 'asc' }],
      });
      for (const cycle of upcoming) {
        if (!cycle.titleId && chooseTitle) {
          const titleId = await chooseTitle(cycle, club);
          if (titleId) {
            await this.fulfillment.assignTitle(cycle.id, titleId);
            report.titlesAssigned++;
          }
        }
        const { granted } = await this.fulfillment.grantCycle(cycle.id);
        report.opened++;
        report.granted += granted;
      }
    }
    return report;
  }
}
