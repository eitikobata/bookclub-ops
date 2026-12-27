import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.ts';
import { IncidentsService, resolveBySystem } from '../incidents/incidents.service.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { clock } from '../common/clock.ts';

export type ReserveResult =
  | { outcome: 'RESERVED'; available: number }
  | { outcome: 'BACKORDER'; available: number; incidentId: string | null }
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
   * A BACKORDER can be retried (e.g. when stock arrives); a retry that still finds no stock
   * leaves it waiting without raising a second incident.
   * The title row is locked (SELECT ... FOR UPDATE) so concurrent reservations
   * of the same title are serialized and the last copy cannot be sold twice.
   */
  async reserve(entitlementId: string): Promise<ReserveResult> {
    return this.prisma.$transaction((tx) => this.reserveIn(tx, entitlementId));
  }

  /** The same, inside a transaction the caller already holds. */
  async reserveIn(tx: Prisma.TransactionClient, entitlementId: string): Promise<ReserveResult> {
    const ent = await tx.entitlement.findUnique({
      where: { id: entitlementId },
      include: { customer: { include: { market: true } } },
    });
    if (!ent) throw new Error(`Entitlement not found: ${entitlementId}`);
    if (ent.status !== 'PENDING' && ent.status !== 'BACKORDER') return { outcome: 'SKIPPED', reason: `status ${ent.status}` };
    if (!ent.titleId) return { outcome: 'SKIPPED', reason: 'title not defined' };

    await tx.$queryRaw`SELECT id FROM "Title" WHERE id = ${ent.titleId} FOR UPDATE`;

    const { available } = await this.inventory.position(ent.titleId, tx);

    if (available > 0) {
      await tx.entitlement.update({
        where: { id: ent.id },
        data: { status: 'RESERVED', reservedAt: clock.now() },
      });
      if (ent.status === 'BACKORDER') {
        await resolveBySystem(tx, { kind: 'OVERSELL', refId: ent.id }, 'Copy reserved after restock');
      }
      return { outcome: 'RESERVED', available: available - 1 };
    }

    if (ent.status === 'BACKORDER') return { outcome: 'BACKORDER', available, incidentId: null };

    await tx.entitlement.update({ where: { id: ent.id }, data: { status: 'BACKORDER' } });
    const incident = await this.incidents.record(
      {
        marketId: ent.customer.marketId,
        kind: 'OVERSELL',
        refId: ent.id,
        customerId: ent.customerId,
        surfacedIn: 'LOGISTICS',
        causeCode: 'OVERSELL',
        currency: ent.customer.market.currency,
      },
      tx,
    );
    return { outcome: 'BACKORDER', available, incidentId: incident.id };
  }
}
