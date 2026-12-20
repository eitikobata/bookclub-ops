import { Injectable } from '@nestjs/common';
import { IncidentKind, Prisma, Sector } from '../generated/prisma/client.ts';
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

/**
 * Who has to act on a problem: the sector where it started. A third party (carrier, card
 * network) cannot be asked to act, so then it is the sector where the problem landed.
 */
export function ownerOf(originSector: Sector, surfacedIn: Sector): Sector {
  return originSector === 'EXTERNAL' ? surfacedIn : originSector;
}

/**
 * Closes the open problems that the domain itself just solved (a valid address arrived, the
 * copy was reserved, the charge went through), with a timeline entry saying why. Real data
 * only: demo visitors' sandboxes never reach here.
 */
export async function resolveBySystem(db: Db, where: Prisma.IncidentWhereInput, note: string, actorName = 'System') {
  const open = await db.incident.findMany({ where: { ...where, status: { not: 'RESOLVED' } }, select: { id: true } });
  if (!open.length) return 0;
  const at = clock.now();
  await db.incident.updateMany({ where: { id: { in: open.map((i) => i.id) } }, data: { status: 'RESOLVED', resolvedAt: at } });
  await db.incidentAction.createMany({ data: open.map((i) => ({ incidentId: i.id, kind: 'RESOLVE' as const, note, actorName, at })) });
  return open.length;
}

export interface RecordIncidentInput {
  marketId: string;
  kind: IncidentKind;
  refId: string;
  customerId?: string | null; // the customer the problem belongs to, when there is one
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
        customerId: input.customerId ?? null,
        surfacedIn: input.surfacedIn,
        causeCode: cause.code,
        originSector: cause.originSector,
        ownerSector: ownerOf(cause.originSector, input.surfacedIn),
        costCents: input.costCents ?? (ESTIMATED_COST_CENTS[input.kind]?.[input.currency] ?? 0) * (input.units ?? 1),
        currency: input.currency,
        classifiedBy: 'RULE',
        at: input.at ?? clock.now(),
      },
    });
  }
}
