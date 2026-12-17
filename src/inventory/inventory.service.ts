import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

/** Either the client or an open transaction. */
export type Db = PrismaService | Prisma.TransactionClient;

export interface StockPosition {
  titleId: string;
  onHand: number; // ledger sum: what should physically be in the warehouse
  reserved: number; // entitlements with a copy set aside, not shipped yet
  available: number; // onHand - reserved; negative means oversold
}

@Injectable()
export class InventoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Stock is derived from the ledger, never stored as a single number. */
  async position(titleId: string, db: Db = this.prisma): Promise<StockPosition> {
    const [moves, reserved] = await Promise.all([
      db.inventoryMovement.aggregate({ where: { titleId }, _sum: { qty: true } }),
      db.entitlement.count({ where: { titleId, status: 'RESERVED' } }),
    ]);
    const onHand = moves._sum.qty ?? 0;
    return { titleId, onHand, reserved, available: onHand - reserved };
  }
}
