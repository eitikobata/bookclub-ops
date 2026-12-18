import { Injectable } from '@nestjs/common';
import { IncidentKind, Sector } from '../generated/prisma/client.ts';
import type { Db } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { clock } from '../common/clock.ts';

/**
 * Estimated handling cost per incident when the caller has no exact figure (demo assumptions,
 * in cents): a customer contact, a split shipment, a "where is my order" ticket.
 * Reships, failed charges and cancellations carry their exact cost instead.
 */
export const ESTIMATED_COST_CENTS: Partial<Record<IncidentKind, Record<string, number>>> = {
  OVERSELL: { USD: 800, BRL: 2400 }, // contact + split shipment when stock arrives
  FULFILLMENT_BLOCKED: { USD: 300, BRL: 900 }, // contact to fix the address
  LATE_DISPATCH: { USD: 200, BRL: 600 }, // per package: "where is my book" contacts
  TICKET: { USD: 500, BRL: 1200 }, // per handling round (opened, then once per reopen)
};

export interface RecordIncidentInput {
  marketId: string;
  kind: IncidentKind;
  refId: string;
  surfacedIn: Sector;
  causeCode: string;
  costCents?: number; // exact cost; when absent the estimate for the kind is used
  units?: number; // multiplies the estimate (e.g. packages in a late batch)
  currency: string;
  at?: Date; // when it happened; defaults to the business clock
}

@Injectable()
export class IncidentsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The origin sector comes from the cause catalog, not from whoever records the incident,
   * so the team that receives the complaint is not blamed for problems that started elsewhere.
   */
  async record(input: RecordIncidentInput, db: Db = this.prisma) {
    const cause = await db.cause.findUnique({ where: { code: input.causeCode } });
    if (!cause) throw new Error(`Unknown cause: ${input.causeCode}`);

    return db.incident.create({
      data: {
        marketId: input.marketId,
        kind: input.kind,
        refId: input.refId,
        surfacedIn: input.surfacedIn,
        causeCode: cause.code,
        originSector: cause.originSector,
        costCents: input.costCents ?? (ESTIMATED_COST_CENTS[input.kind]?.[input.currency] ?? 0) * (input.units ?? 1),
        currency: input.currency,
        classifiedBy: 'RULE',
        at: input.at ?? clock.now(),
      },
    });
  }
}
