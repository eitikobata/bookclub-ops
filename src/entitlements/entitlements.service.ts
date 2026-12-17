import { Injectable } from '@nestjs/common';
import { IncidentsService } from '../incidents/incidents.service.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

export type ReserveResult =
  | { outcome: 'RESERVED'; available: number }
  | { outcome: 'BACKORDER'; available: number; incidentId: string }
  | { outcome: 'SKIPPED'; reason: string };

@Injectable()
export class EntitlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly incidents: IncidentsService,
  ) {}

  /**
   * Sets a copy aside for an entitlement.
   * In stock: RESERVED. Out of stock: BACKORDER plus an OVERSELL incident.
   * The title row is locked (SELECT ... FOR UPDATE) so concurrent reservations
   * of the same title are serialized and the last copy cannot be sold twice.
   */
  async reserve(entitlementId: string): Promise<ReserveResult> {
    return this.prisma.$transaction(async (tx) => {
      const ent = await tx.entitlement.findUnique({
        where: { id: entitlementId },
        include: { customer: { include: { market: true } } },
      });
      if (!ent) throw new Error(`Entitlement not found: ${entitlementId}`);
      if (ent.status !== 'PENDING') return { outcome: 'SKIPPED', reason: `status ${ent.status}` };
      if (!ent.titleId) return { outcome: 'SKIPPED', reason: 'title not defined' };

      await tx.$queryRaw`SELECT id FROM "Title" WHERE id = ${ent.titleId} FOR UPDATE`;

      const { available } = await this.inventory.position(ent.titleId, tx);

      if (available > 0) {
        await tx.entitlement.update({
          where: { id: ent.id },
          data: { status: 'RESERVED', reservedAt: new Date() },
        });
        return { outcome: 'RESERVED', available: available - 1 };
      }

      await tx.entitlement.update({ where: { id: ent.id }, data: { status: 'BACKORDER' } });
      const incident = await this.incidents.record(
        {
          marketId: ent.customer.marketId,
          kind: 'OVERSELL',
          refId: ent.id,
          surfacedIn: 'LOGISTICS',
          causeCode: 'OVERSELL',
          currency: ent.customer.market.currency,
        },
        tx,
      );
      return { outcome: 'BACKORDER', available, incidentId: incident.id };
    });
  }
}
