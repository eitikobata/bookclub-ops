import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { scopeOf } from '../auth/session.guard.ts';
import { clock } from '../common/clock.ts';
import { shippingAddress } from '../customers/address.ts';
import { EntitlementsService } from '../entitlements/entitlements.service.ts';
import { Prisma } from '../generated/prisma/client.ts';
import { HandoffsService } from '../handoffs/handoffs.service.ts';
import { type Actor, IncidentWorkflowService } from '../incidents/incident-workflow.service.ts';
import { resolveBySystem } from '../incidents/incidents.service.ts';
import { InventoryService } from '../inventory/inventory.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { FulfillmentService } from './fulfillment.service.ts';

type Tx = Prisma.TransactionClient;

/** Why a package is sent again, as support or logistics picks it. */
export const RESHIP_CAUSES = ['CARRIER_LOST', 'CARRIER_DAMAGED', 'WRONG_ITEM', 'ADDRESS_INVALID', 'CUSTOMS'];
const NOTE_MAX = 300;
const OPEN_STATUSES = ['PENDING', 'RESERVED', 'BACKORDER'] as const;

/** Thrown at the end of a guest's action so the transaction rolls back with the outcome in hand. */
class PreviewRollback extends Error {
  constructor(readonly result: object) {
    super('preview');
  }
}

/**
 * What support (and logistics) do to a customer's packages without asking anyone: send owed
 * books now, send a package again, swap a book that has not left, send a courtesy copy.
 * Sending only the books that are in stock is how a package is split: the rest stays owed and
 * goes in the customer's next box as soon as a copy arrives, instead of holding everything back.
 *
 * Staff accounts change the real data. A demo guest's action runs for real and is then rolled
 * back: they see exactly what would happen (or why it cannot), and the next guest finds the
 * demo as it was.
 */
@Injectable()
export class ShipmentOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfillment: FulfillmentService,
    private readonly entitlements: EntitlementsService,
    private readonly inventory: InventoryService,
    private readonly handoffs: HandoffsService,
    private readonly workflow: IncidentWorkflowService,
  ) {}

  canShip(actor: Actor) {
    const u = actor.user;
    return u.role !== 'STAFF' || u.sector === 'SUPPORT' || u.sector === 'LOGISTICS';
  }

  /** What the forms need: books still owed (and whether each can go now), titles in stock, reasons. */
  async options(actor: Actor, customerId: string) {
    await this.customer(actor, customerId);
    const [owed, titles, causes] = await Promise.all([
      this.prisma.entitlement.findMany({
        where: { customerId, status: { in: [...OPEN_STATUSES] } },
        include: { title: true, cycle: { include: { club: true } }, shipmentItems: { include: { shipment: true } } },
        orderBy: { seq: 'asc' },
      }),
      this.prisma.title.findMany({ orderBy: { sku: 'asc' } }),
      this.prisma.cause.findMany({ where: { code: { in: RESHIP_CAUSES } } }),
    ]);
    const stock = await Promise.all(titles.map((t) => this.inventory.position(t.id)));
    return {
      can: this.canShip(actor),
      owed: owed.map((e) => {
        const packed = e.shipmentItems.find((i) => i.shipment.status === 'LABEL_CREATED')?.shipment ?? null;
        return {
          id: e.id,
          title: e.title?.name ?? null,
          source: e.source,
          cycle: e.cycle ? `${e.cycle.club.name}, cycle ${e.cycle.number}` : null,
          status: e.status,
          packed: packed !== null,
          // Only a copy that is set aside and not in a packed box can leave right now.
          canSendNow: e.status === 'RESERVED' && !packed,
          why:
            e.status === 'PENDING'
              ? 'The title is not announced yet'
              : e.status === 'BACKORDER'
                ? 'No copy in stock: it goes in the next box when one arrives'
                : packed
                  ? 'Already packed in a box that leaves with the batch'
                  : 'In stock, waiting for the next box',
        };
      }),
      titles: titles.map((t, i) => ({ id: t.id, name: t.name, available: stock[i].available })),
      causes: RESHIP_CAUSES.map((code) => ({ code, description: causes.find((c) => c.code === code)?.description ?? code })),
    };
  }

  /** Sends owed books (and any courtesy copies) to the customer now, as one package. */
  async send(actor: Actor, customerId: string, body: { entitlementIds?: unknown; courtesyTitleIds?: unknown; note?: unknown }) {
    this.mustShip(actor);
    const c = await this.customer(actor, customerId);
    const ids = stringList(body.entitlementIds, 'entitlementIds');
    const courtesy = stringList(body.courtesyTitleIds, 'courtesyTitleIds');
    const note = text(body.note, 'note', courtesy.length ? 3 : 0);
    if (!ids.length && !courtesy.length) throw new BadRequestException('pick at least one book');

    return this.run(actor, async (tx, now) => {
      if (ids.length) await tx.$queryRaw`SELECT id FROM "Entitlement" WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
      const ents = await tx.entitlement.findMany({
        where: { id: { in: ids }, customerId: c.id },
        include: { title: true, shipmentItems: true },
        orderBy: { seq: 'asc' },
      });
      if (ents.length !== ids.length) throw new NotFoundException('a book is not this customer\'s');
      for (const e of ents) {
        if (e.status !== 'RESERVED') throw new ConflictException(`${e.title?.name ?? 'A book'} has no copy set aside (${e.status.toLowerCase()})`);
        if (e.shipmentItems.length) throw new ConflictException(`${e.title?.name} is already in a package`);
      }

      for (const titleId of courtesy) {
        const title = await this.inStock(tx, titleId);
        const [created] = await tx.entitlement.createManyAndReturn({
          data: [{ customerId: c.id, source: 'BONUS', sourceId: `support:${randomUUID()}`, titleId, status: 'RESERVED', reservedAt: now }],
        });
        ents.push({ ...created, title, shipmentItems: [] });
      }

      const address = await shippingAddress(tx, c.id);
      if (!address) throw new ConflictException('No address a carrier can ship to: correct it on the Details tab first');
      const shipment = await tx.shipment.create({
        data: {
          customerId: c.id,
          createdAt: now,
          origin: 'MANUAL',
          createdByName: actor.user.name,
          note: note || null,
          addressSnapshot: { line1: address.line1, line2: address.line2, city: address.city, region: address.region, postalCode: address.postalCode, country: address.country },
          items: { create: ents.map((e) => ({ entitlementId: e.id })) },
        },
      });
      await this.fulfillment.handToCarrier(tx, shipment.id, ents, now);
      await tx.entitlement.updateMany({ where: { id: { in: ents.map((e) => e.id) } }, data: { status: 'SHIPPED' } });

      const sent = await tx.shipment.findUniqueOrThrow({ where: { id: shipment.id } });
      const stillOwed = await tx.entitlement.count({ where: { customerId: c.id, status: { in: [...OPEN_STATUSES] } } });
      return { shipmentId: sent.id, tracking: sent.tracking, books: ents.map((e) => e.title?.name ?? ''), stillOwed };
    });
  }

  /** Sends a package again: all its books, or the ones picked (one arrived damaged). */
  async reship(actor: Actor, shipmentId: string, body: { entitlementIds?: unknown; causeCode?: unknown; note?: unknown }) {
    this.mustShip(actor);
    const causeCode = typeof body.causeCode === 'string' ? body.causeCode : '';
    if (!RESHIP_CAUSES.includes(causeCode)) throw new BadRequestException(`causeCode must be one of ${RESHIP_CAUSES.join(', ')}`);
    const ids = stringList(body.entitlementIds, 'entitlementIds');
    const note = text(body.note, 'note', 0);

    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { customer: { include: { market: true } }, reshipsFrom: { include: { replacement: { include: { items: true } } } } },
    });
    if (!shipment) throw new NotFoundException('package not found');
    await this.customer(actor, shipment.customerId);
    if (shipment.status === 'LABEL_CREATED') throw new ConflictException('This package has not left yet: change it instead of sending it again');
    if (shipment.status === 'CANCELED') throw new ConflictException('This package was canceled');
    const resent = new Set(shipment.reshipsFrom.flatMap((r) => r.replacement?.items.map((i) => i.entitlementId) ?? []));
    const picked = ids.length ? ids : null;
    if ((picked ?? []).some((id) => resent.has(id)) || (!picked && resent.size)) {
      throw new ConflictException('Some of these books were already sent again: see the replacement package');
    }

    return this.run(actor, async (tx, now) => {
      const res = await this.fulfillment.reshipIn(tx, shipmentId, causeCode, now, {
        entitlementIds: picked ?? undefined,
        byName: actor.user.name,
        note: note || undefined,
      });
      const sent = await tx.shipment.findUniqueOrThrow({ where: { id: res.shipmentId }, include: { items: { include: { entitlement: { include: { title: true } } } } } });
      return { shipmentId: sent.id, tracking: sent.tracking, books: sent.items.map((i) => i.entitlement.title?.name ?? '') };
    });
  }

  /**
   * Swaps the title of a book that has not left. Loose: done here and now (a copy of the new
   * title must be in stock). Already packed in a box waiting for the carrier: someone has to
   * open the box, so it becomes an ask to logistics with the details filled in.
   */
  async swap(actor: Actor, entitlementId: string, body: { titleId?: unknown; reason?: unknown }) {
    this.mustShip(actor);
    const titleId = typeof body.titleId === 'string' ? body.titleId : '';
    const reason = text(body.reason, 'reason', 3);
    const ent = await this.prisma.entitlement.findUnique({
      where: { id: entitlementId },
      include: { title: true, customer: true, cycle: { include: { club: true } }, shipmentItems: { include: { shipment: true } } },
    });
    if (!ent) throw new NotFoundException('book not found');
    await this.customer(actor, ent.customerId);
    const title = await this.prisma.title.findUnique({ where: { id: titleId } });
    if (!title) throw new BadRequestException('pick the title to send instead');
    if (title.id === ent.titleId) throw new BadRequestException('that is already the title');
    if (!(OPEN_STATUSES as readonly string[]).includes(ent.status)) {
      throw new ConflictException('This book already left: send it again or send a courtesy copy instead');
    }

    const packed = ent.shipmentItems.find((i) => i.shipment.status === 'LABEL_CREATED')?.shipment;
    if (packed) {
      const ask = await this.handoffs.create(actor, {
        toSector: 'LOGISTICS',
        customerId: ent.customerId,
        dueHours: 24,
        ask: `Swap "${ent.title?.name ?? 'the cycle book'}" for "${title.name}" in ${ent.customer.name ?? ent.customer.email}'s packed box${ent.cycle ? ` (${ent.cycle.club.name}, cycle ${ent.cycle.number})` : ''} before it goes to the carrier. Reason: ${reason}`,
      });
      return { mode: 'ASKED' as const, applied: true, handoffId: ask.id };
    }

    const res = await this.run(actor, async (tx, now) => {
      await this.inStock(tx, title.id);
      const before = ent.status;
      await tx.entitlement.update({ where: { id: ent.id }, data: { titleId: title.id, status: 'PENDING', reservedAt: null } });
      const reserved = await this.entitlements.reserveIn(tx, ent.id);
      if (reserved.outcome !== 'RESERVED') throw new ConflictException(`No copy of ${title.name} available`);
      await tx.entitlementChange.create({
        data: { entitlementId: ent.id, fromTitleId: ent.titleId, toTitleId: title.id, byName: actor.user.name, reason, at: now },
      });
      let resolved = 0;
      if (before === 'BACKORDER') {
        resolved = await resolveBySystem(tx, { kind: 'OVERSELL', refId: ent.id }, `Swapped to ${title.name}: ${reason}`, actor.user.name);
      }
      // The copy set aside for the old title is free again: the oldest member waiting for it gets it.
      let served = false;
      if (before === 'RESERVED' && ent.titleId) {
        const waiting = await tx.entitlement.findFirst({ where: { titleId: ent.titleId, status: 'BACKORDER' }, orderBy: { seq: 'asc' } });
        if (waiting) served = (await this.entitlements.reserveIn(tx, waiting.id)).outcome === 'RESERVED';
      }
      return { mode: 'SWAPPED' as const, title: title.name, resolved, servedWaiting: served };
    });
    return res;
  }

  // ───────────── Internals ─────────────

  /** Runs on the business clock; a guest's run is rolled back at the end. */
  private async run<T extends object>(actor: Actor, fn: (tx: Tx, now: Date) => Promise<T>): Promise<T & { applied: boolean }> {
    const now = await this.workflow.now();
    try {
      const out = await clock.runAt(now, () =>
        this.prisma.$transaction(
          async (tx) => {
            const result = await fn(tx, now);
            if (actor.sandbox) throw new PreviewRollback(result);
            return result;
          },
          { timeout: 20_000 },
        ),
      );
      return { ...out, applied: true };
    } catch (e) {
      if (e instanceof PreviewRollback) return { ...(e.result as T), applied: false };
      throw e;
    }
  }

  private async inStock(tx: Tx, titleId: string) {
    await tx.$queryRaw`SELECT id FROM "Title" WHERE id = ${titleId} FOR UPDATE`;
    const title = await tx.title.findUnique({ where: { id: titleId } });
    if (!title) throw new BadRequestException('unknown title');
    const { available } = await this.inventory.position(titleId, tx);
    if (available < 1) throw new ConflictException(`No copy of ${title.name} in stock`);
    return title;
  }

  private mustShip(actor: Actor) {
    if (!this.canShip(actor)) throw new ForbiddenException('support or logistics send and change packages');
  }

  private async customer(actor: Actor, id: string) {
    const scope = scopeOf(actor.user);
    const c = await this.prisma.customer.findFirst({ where: { id, market: scope.markets ? { code: { in: scope.markets } } : undefined } });
    if (!c) throw new NotFoundException('customer not found');
    return c;
  }
}

function stringList(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string') || v.length > 50) throw new BadRequestException(`${field} must be a list of ids`);
  return [...new Set(v as string[])];
}

function text(v: unknown, field: string, min: number): string {
  const t = typeof v === 'string' ? v.trim() : '';
  if (t.length < min) throw new BadRequestException(min ? `say why (${field}, at least ${min} characters)` : `${field} is required`);
  if (t.length > NOTE_MAX) throw new BadRequestException(`${field} is limited to ${NOTE_MAX} characters`);
  return t;
}
