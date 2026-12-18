import { ContactReason } from '../generated/prisma/client.ts';
import type { Db } from '../inventory/inventory.service.ts';

const DAY = 24 * 3600 * 1000;

/** How far back a failed charge still explains a billing contact. */
const BILLING_LOOKBACK_DAYS = 30;
/** How far back a lost or returned package still explains a "where is my order" contact. */
const LOSS_LOOKBACK_DAYS = 14;

/**
 * Root cause of a contact, from what the system already knows about the customer.
 * The reason is what the customer asked; the cause is why, and it decides which sector pays
 * for the ticket. Returns null when nothing went wrong on our side (a plain inquiry).
 *
 * "Where is my order" is checked in order of certainty:
 *  1. a package was lost or returned in the last 14 days (even if already reshipped)
 *                                                    → CARRIER_LOST / ADDRESS_INVALID
 *  2. the customer is owed a copy that is out of stock → OVERSELL
 *  3. a reserved copy is not shipping for lack of a valid address → ADDRESS_INVALID
 *  4. the latest package belongs to a batch that left (or is leaving) after its cycle → BATCH_LATE
 */
export async function classifyTicket(
  db: Db,
  input: { customerId: string | null; reason: ContactReason; at: Date },
): Promise<string | null> {
  switch (input.reason) {
    case 'DAMAGED':
      return 'CARRIER_DAMAGED';
    case 'WRONG_ITEM':
      return 'WRONG_ITEM';
    case 'BILLING':
      return input.customerId ? billingCause(db, input.customerId, input.at) : null;
    case 'WHERE_IS_MY_ORDER':
      return input.customerId ? whereIsMyOrderCause(db, input.customerId, input.at) : null;
    default:
      return null;
  }
}

async function billingCause(db: Db, customerId: string, at: Date) {
  const failed = await db.payment.findFirst({
    where: { customerId, status: 'FAILED', at: { gte: new Date(at.getTime() - BILLING_LOOKBACK_DAYS * DAY), lte: at } },
  });
  return failed ? 'PAYMENT_FAILED' : null;
}

async function whereIsMyOrderCause(db: Db, customerId: string, at: Date) {
  const loss = await db.shipmentEvent.findFirst({
    where: {
      status: { in: ['LOST', 'RETURNED'] },
      at: { gte: new Date(at.getTime() - LOSS_LOOKBACK_DAYS * DAY), lte: at },
      shipment: { customerId },
    },
    orderBy: { at: 'desc' },
  });
  if (loss) return loss.status === 'LOST' ? 'CARRIER_LOST' : 'ADDRESS_INVALID';

  const backorder = await db.entitlement.findFirst({ where: { customerId, status: 'BACKORDER' } });
  if (backorder) return 'OVERSELL';

  const blocked = await db.entitlement.findFirst({
    where: {
      customerId,
      status: 'RESERVED',
      shipmentItems: { none: {} },
      cycle: { startsAt: { lte: at } },
      customer: { addresses: { none: { valid: true } } },
    },
  });
  if (blocked) return 'ADDRESS_INVALID';

  const last = await db.shipment.findFirst({
    where: { customerId, createdAt: { lte: at } },
    orderBy: { createdAt: 'desc' },
    include: { batch: { include: { cycle: true } } },
  });
  if (last?.batch && ['LABEL_CREATED', 'IN_TRANSIT'].includes(last.status)) {
    const leftAt = last.batch.dispatchedAt ?? at; // not dispatched yet: it is late as of now
    if (leftAt > last.batch.cycle.endsAt) return 'BATCH_LATE';
  }
  return null;
}
