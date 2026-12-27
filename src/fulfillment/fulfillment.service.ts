import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { shippingAddress } from '../customers/address.ts';
import { EntitlementsService, ReserveResult } from '../entitlements/entitlements.service.ts';
import { Prisma, ShipmentStatus } from '../generated/prisma/client.ts';
import { IncidentsService } from '../incidents/incidents.service.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { clock } from '../common/clock.ts';
import { grantPatronAddOns } from './patron.ts';

/** Estimated cost of sending a replacement package (book + postage), per currency. */
export const RESHIP_COST_CENTS: Record<string, number> = { USD: 1500, BRL: 4500 };

const CARRIER = 'DEMO_POST'; // simulated carrier; a real one plugs in as an adapter

const newTracking = () => `DP${randomBytes(5).toString('hex').toUpperCase()}`;

type Tx = Prisma.TransactionClient;

@Injectable()
export class FulfillmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly entitlements: EntitlementsService,
    private readonly incidents: IncidentsService,
  ) {}

  // ───────────── Cycles ─────────────

  /** Announces the cycle's title: pending entitlements get it and are reserved. */
  async assignTitle(cycleId: string, titleId: string): Promise<ReserveResult[]> {
    const pending = await this.prisma.$transaction(async (tx) => {
      await tx.cycle.update({ where: { id: cycleId }, data: { titleId } });
      const ents = await tx.entitlement.findMany({
        where: { cycleId, titleId: null, status: 'PENDING' },
        orderBy: { seq: 'asc' },
        select: { id: true },
      });
      await tx.entitlement.updateMany({ where: { id: { in: ents.map((e) => e.id) } }, data: { titleId } });
      return ents.map((e) => e.id);
    });
    return this.reserveAll(pending);
  }

  /**
   * Grants the cycle to yearly subscribers whose paid period covers it. Monthly subscribers
   * get their cycle from each paid invoice; yearly ones paid once for cycles that may not
   * have existed yet.
   */
  async grantCycle(cycleId: string): Promise<{ granted: number; reservations: ReserveResult[] }> {
    const created = await this.prisma.$transaction(async (tx) => {
      const cycle = await tx.cycle.findUniqueOrThrow({ where: { id: cycleId } });
      const subs = await tx.subscription.findMany({
        orderBy: [{ startedAt: 'asc' }, { externalId: 'asc' }],
        where: {
          status: 'ACTIVE',
          startedAt: { lte: cycle.endsAt },
          paidThrough: { gt: cycle.startsAt },
          // prepaid terms (a year or longer) get each cycle as it opens
          planVersion: { interval: { not: 'MONTH' }, plan: { clubId: cycle.clubId, marketId: cycle.marketId } },
        },
      });
      if (!subs.length) return grantPatronAddOns(tx, cycle.id);
      const rows = await tx.entitlement.createManyAndReturn({
        data: subs.map((s) => ({
          customerId: s.customerId,
          source: 'SUBSCRIPTION' as const,
          sourceId: s.id,
          cycleId: cycle.id,
          titleId: cycle.titleId,
        })),
        skipDuplicates: true,
      });
      return [...rows.map((r) => r.id), ...(await grantPatronAddOns(tx, cycle.id))];
    });
    return { granted: created.length, reservations: await this.reserveAll(created) };
  }

  /** Sets the cycle's add-on (the upsell) and gives it to the patrons already receiving the cycle. */
  async setAddOn(cycleId: string, titleId: string, priceCents: number) {
    if (!Number.isInteger(priceCents) || priceCents <= 0) throw new ConflictException('price must be a positive amount in cents');
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.cycle.update({ where: { id: cycleId }, data: { addOnTitleId: titleId, addOnPriceCents: priceCents } });
      return grantPatronAddOns(tx, cycleId);
    });
    return { granted: created.length, reservations: await this.reserveAll(created) };
  }

  // ───────────── Stock ─────────────

  /** Records a supplier delivery and serves waiting backorders, oldest first. */
  async receiveStock(titleId: string, qty: number, at = clock.now(), note?: string) {
    if (!Number.isInteger(qty) || qty <= 0) throw new ConflictException('qty must be a positive integer');
    await this.prisma.inventoryMovement.create({ data: { titleId, qty, reason: 'RECEIVED', note, at } });
    const waiting = await this.prisma.entitlement.findMany({
      where: { titleId, status: 'BACKORDER' },
      orderBy: { seq: 'asc' },
      select: { id: true },
    });
    const results = await this.reserveAll(waiting.map((w) => w.id));
    return { received: qty, served: results.filter((r) => r.outcome === 'RESERVED').length, stillWaiting: results.filter((r) => r.outcome === 'BACKORDER').length };
  }

  // ───────────── Batches ─────────────

  /**
   * Packs every reserved, not-yet-packed entitlement of the cycle: one package per customer,
   * with the address frozen at this moment. Customers without a shippable address are left
   * out and raise a FULFILLMENT_BLOCKED incident (once) originating in REGISTRATION.
   * The cycle row is locked so two batch runs can never pack the same entitlement.
   */
  async createBatch(cycleId: string, now = clock.now()) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Cycle" WHERE id = ${cycleId} FOR UPDATE`;
      const cycle = await tx.cycle.findUnique({ where: { id: cycleId }, include: { market: true } });
      if (!cycle) throw new NotFoundException(`Cycle not found: ${cycleId}`);

      const ents = await tx.entitlement.findMany({
        where: { cycleId, status: 'RESERVED', shipmentItems: { none: {} } },
        orderBy: { seq: 'asc' },
      });
      const byCustomer = new Map<string, string[]>();
      for (const e of ents) byCustomer.set(e.customerId, [...(byCustomer.get(e.customerId) ?? []), e.id]);
      if (!byCustomer.size) return { batchId: null, shipments: 0, blocked: 0 };

      // Books owed outside a cycle (the patron pack, a copy reserved after its cycle's last
      // batch) ride in the customer's next box instead of waiting for someone to notice them.
      const loose = await tx.entitlement.findMany({
        where: {
          customerId: { in: [...byCustomer.keys()] },
          status: 'RESERVED',
          shipmentItems: { none: {} },
          OR: [{ cycleId: null }, { cycle: { endsAt: { lt: cycle.startsAt } } }],
        },
        orderBy: { seq: 'asc' },
      });
      for (const e of loose) byCustomer.get(e.customerId)!.push(e.id);

      const batch = await tx.batch.create({ data: { cycleId, createdAt: now } });
      let shipments = 0;
      let blocked = 0;
      for (const [customerId, entitlementIds] of byCustomer) {
        const address = await shippingAddress(tx, customerId);
        if (!address) {
          blocked++;
          await this.blockOnce(tx, entitlementIds, cycle.marketId, cycle.market.currency);
          continue;
        }
        await tx.shipment.create({
          data: {
            batchId: batch.id,
            customerId,
            createdAt: now,
            addressSnapshot: {
              line1: address.line1,
              line2: address.line2,
              city: address.city,
              region: address.region,
              postalCode: address.postalCode,
              country: address.country,
            },
            items: { create: entitlementIds.map((entitlementId) => ({ entitlementId })) },
          },
        });
        shipments++;
      }

      if (!shipments) {
        await tx.batch.delete({ where: { id: batch.id } });
        return { batchId: null, shipments, blocked };
      }
      await tx.batch.update({ where: { id: batch.id }, data: { status: 'CLOSED', closedAt: now } });
      return { batchId: batch.id, shipments, blocked };
    });
  }

  /**
   * Hands the batch to the carrier: tracking numbers, stock leaves the ledger, entitlements
   * become SHIPPED. Dispatching after the cycle window raises a BATCH_LATE incident.
   * Only a CLOSED batch can be dispatched, so running it twice changes nothing.
   */
  async dispatchBatch(batchId: string, now = clock.now()) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Batch" WHERE id = ${batchId} FOR UPDATE`;
      const batch = await tx.batch.findUnique({
        where: { id: batchId },
        include: { cycle: { include: { market: true } }, shipments: { include: { items: { include: { entitlement: true } } } } },
      });
      if (!batch) throw new NotFoundException(`Batch not found: ${batchId}`);
      if (batch.status !== 'CLOSED') return { dispatched: 0, late: false, skipped: `status ${batch.status}` };

      for (const shipment of batch.shipments) {
        await this.handToCarrier(tx, shipment.id, shipment.items.map((i) => i.entitlement), now);
        await tx.entitlement.updateMany({
          where: { id: { in: shipment.items.map((i) => i.entitlementId) } },
          data: { status: 'SHIPPED' },
        });
      }
      await tx.batch.update({ where: { id: batch.id }, data: { status: 'DISPATCHED', dispatchedAt: now } });

      const late = now > batch.cycle.endsAt;
      if (late) {
        await this.incidents.record(
          {
            marketId: batch.cycle.marketId,
            kind: 'LATE_DISPATCH',
            refId: batch.id,
            surfacedIn: 'LOGISTICS',
            causeCode: 'BATCH_LATE',
            units: batch.shipments.length,
            currency: batch.cycle.market.currency,
          },
          tx,
        );
      }
      return { dispatched: batch.shipments.length, late };
    });
  }

  // ───────────── Tracking & reships ─────────────

  /**
   * Applies a carrier status update. DELIVERED closes the entitlements; RETURNED puts the
   * books back in stock. Updates are ignored once the package reached a final state.
   */
  async recordShipmentEvent(shipmentId: string, status: ShipmentStatus, at = clock.now()) {
    return this.prisma.$transaction(async (tx) => {
      const shipment = await tx.shipment.findUnique({ where: { id: shipmentId }, include: { items: { include: { entitlement: true } } } });
      if (!shipment) throw new NotFoundException(`Shipment not found: ${shipmentId}`);
      const final: ShipmentStatus[] = ['DELIVERED', 'RETURNED', 'LOST', 'CANCELED'];
      if (final.includes(shipment.status)) return { applied: false, status: shipment.status };

      await tx.shipmentEvent.create({ data: { shipmentId, status, at } });
      await tx.shipment.update({ where: { id: shipmentId }, data: { status } });

      if (status === 'DELIVERED') {
        await tx.entitlement.updateMany({
          where: { id: { in: shipment.items.map((i) => i.entitlementId) }, status: 'SHIPPED' },
          data: { status: 'DELIVERED' },
        });
      }
      if (status === 'RETURNED') {
        for (const { entitlement } of shipment.items) {
          if (!entitlement.titleId) continue;
          await tx.inventoryMovement.create({
            data: { titleId: entitlement.titleId, qty: 1, reason: 'RETURNED', refType: 'shipment', refId: shipmentId, at },
          });
        }
      }
      return { applied: true, status };
    });
  }

  /**
   * Sends a replacement package with the same books to the customer's current address.
   * Takes a fresh copy from stock (fails with 409 if there is none) and records the cost
   * as a RESHIP incident attributed to where the cause originated.
   */
  async reship(shipmentId: string, causeCode: string, now = clock.now()) {
    return this.prisma.$transaction((tx) => this.reshipIn(tx, shipmentId, causeCode, now));
  }

  /**
   * The same inside the caller's transaction. A person sending it again may pick some of the
   * package's books (one arrived damaged) and leave who and why on the record.
   */
  async reshipIn(
    tx: Tx,
    shipmentId: string,
    causeCode: string,
    now: Date,
    opts: { entitlementIds?: string[]; byName?: string; note?: string } = {},
  ) {
    const original = await tx.shipment.findUnique({
      where: { id: shipmentId },
      include: { items: { include: { entitlement: true } }, customer: { include: { market: true } } },
    });
    if (!original) throw new NotFoundException(`Shipment not found: ${shipmentId}`);
    const cause = await tx.cause.findUnique({ where: { code: causeCode } });
    if (!cause) throw new NotFoundException(`Unknown cause: ${causeCode}`);

    const items = opts.entitlementIds ? original.items.filter((i) => opts.entitlementIds!.includes(i.entitlementId)) : original.items;
    if (!items.length || (opts.entitlementIds && items.length !== opts.entitlementIds.length)) {
      throw new ConflictException('Pick books that were in this package');
    }

    const address = await shippingAddress(tx, original.customerId);
    if (!address) throw new ConflictException('Customer has no shippable address');

    for (const { entitlement } of items) {
      if (!entitlement.titleId) continue;
      await tx.$queryRaw`SELECT id FROM "Title" WHERE id = ${entitlement.titleId} FOR UPDATE`;
      const { available } = await this.inventory.position(entitlement.titleId, tx);
      if (available < 1) throw new ConflictException(`No stock to reship title ${entitlement.titleId}`);
    }

    const replacement = await tx.shipment.create({
      data: {
        customerId: original.customerId,
        createdAt: now,
        origin: 'RESHIP',
        createdByName: opts.byName,
        note: opts.note,
        addressSnapshot: {
          line1: address.line1,
          line2: address.line2,
          city: address.city,
          region: address.region,
          postalCode: address.postalCode,
          country: address.country,
        },
        items: { create: items.map((i) => ({ entitlementId: i.entitlementId })) },
      },
    });
    await this.handToCarrier(tx, replacement.id, items.map((i) => i.entitlement), now);
    await tx.entitlement.updateMany({
      where: { id: { in: items.map((i) => i.entitlementId) }, status: { not: 'CANCELED' } },
      data: { status: 'SHIPPED' },
    });
    const record = await tx.reship.create({
      data: { originalShipmentId: original.id, newShipmentId: replacement.id, causeCode, byName: opts.byName, note: opts.note, createdAt: now },
    });

    const currency = original.customer.market.currency;
    await this.incidents.record(
      {
        marketId: original.customer.marketId,
        kind: 'RESHIP',
        refId: record.id,
        customerId: original.customerId,
        surfacedIn: 'LOGISTICS',
        causeCode,
        costCents: (RESHIP_COST_CENTS[currency] ?? 0) * items.length,
        currency,
      },
      tx,
    );
    return { reshipId: record.id, shipmentId: replacement.id };
  }

  // ───────────── Reporting ─────────────

  async cycleSummary(cycleId: string) {
    const cycle = await this.prisma.cycle.findUnique({ where: { id: cycleId }, include: { club: true, market: true } });
    if (!cycle) throw new NotFoundException(`Cycle not found: ${cycleId}`);
    const [entitlements, shipments, batches] = await Promise.all([
      this.prisma.entitlement.groupBy({ by: ['status'], where: { cycleId }, _count: true }),
      this.prisma.shipment.groupBy({ by: ['status'], where: { batch: { cycleId } }, _count: true }),
      this.prisma.batch.findMany({ where: { cycleId }, orderBy: { createdAt: 'asc' }, select: { id: true, status: true, dispatchedAt: true } }),
    ]);
    const counts = (rows: { status: string; _count: number }[]) => Object.fromEntries(rows.map((r) => [r.status, r._count]));
    return {
      cycle: { id: cycle.id, club: cycle.club.slug, market: cycle.market.code, number: cycle.number, titleId: cycle.titleId },
      entitlements: counts(entitlements),
      shipments: counts(shipments),
      batches,
      stock: cycle.titleId ? await this.inventory.position(cycle.titleId) : null,
    };
  }

  // ───────────── Internals ─────────────

  /** Tracking number, IN_TRANSIT, and the books leave the stock ledger. */
  async handToCarrier(tx: Tx, shipmentId: string, ents: { titleId: string | null }[], at: Date) {
    await tx.shipment.update({
      where: { id: shipmentId },
      data: { carrier: CARRIER, tracking: newTracking(), status: 'IN_TRANSIT' },
    });
    await tx.shipmentEvent.create({ data: { shipmentId, status: 'IN_TRANSIT', at } });
    for (const e of ents) {
      if (!e.titleId) continue;
      await tx.inventoryMovement.create({
        data: { titleId: e.titleId, qty: -1, reason: 'SHIPPED', refType: 'shipment', refId: shipmentId, at },
      });
    }
  }

  /** One FULFILLMENT_BLOCKED incident per entitlement, no matter how many batch runs skip it. */
  private async blockOnce(tx: Tx, entitlementIds: string[], marketId: string, currency: string) {
    for (const refId of entitlementIds) {
      const exists = await tx.incident.findFirst({ where: { kind: 'FULFILLMENT_BLOCKED', refId, causeCode: 'ADDRESS_INVALID' } });
      if (exists) continue;
      const ent = await tx.entitlement.findUniqueOrThrow({ where: { id: refId }, select: { customerId: true } });
      await this.incidents.record(
        { marketId, kind: 'FULFILLMENT_BLOCKED', refId, customerId: ent.customerId, surfacedIn: 'LOGISTICS', causeCode: 'ADDRESS_INVALID', currency },
        tx,
      );
    }
  }

  private async reserveAll(ids: string[]) {
    const results: ReserveResult[] = [];
    for (const id of ids) results.push(await this.entitlements.reserve(id));
    return results;
  }
}
