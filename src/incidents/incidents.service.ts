import { Injectable } from '@nestjs/common';
import { IncidentKind, Sector } from '../generated/prisma/client.ts';
import type { Db } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

export interface RecordIncidentInput {
  marketId: string;
  kind: IncidentKind;
  refId: string;
  surfacedIn: Sector;
  causeCode: string;
  costCents?: number;
  currency: string;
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
        costCents: input.costCents ?? 0,
        currency: input.currency,
        classifiedBy: 'RULE',
      },
    });
  }
}
