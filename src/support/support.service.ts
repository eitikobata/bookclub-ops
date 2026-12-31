import { Injectable, Logger } from '@nestjs/common';
import { ClassifiedBy, Prisma, Ticket, TicketStatus } from '../generated/prisma/client.ts';
import { ESTIMATED_COST_CENTS, ownerOf, IncidentsService } from '../incidents/incidents.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { NO_CAUSE, TicketFacts } from './support.types.ts';
import { classifyTicket } from './ticket-classifier.ts';

type Tx = Prisma.TransactionClient;

export type RecordTicketResult =
  | { status: 'CREATED' | 'UPDATED'; ticketId: string; causeCode: string | null }
  | { status: 'STALE'; ticketId: string };

/**
 * Support core: turns helpdesk snapshots into tickets and charges each ticket with an internal
 * cause to the sector where the problem started (a TICKET incident surfaced in SUPPORT).
 */
@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly incidents: IncidentsService,
  ) {}

  async recordTicket(facts: TicketFacts): Promise<RecordTicketResult> {
    try {
      return await this.prisma.$transaction((tx) => this.apply(tx, facts));
    } catch (err) {
      // Two first snapshots of the same ticket raced on the unique key: the loser retries as an update.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.prisma.$transaction((tx) => this.apply(tx, facts));
      }
      throw err;
    }
  }

  private async apply(tx: Tx, facts: TicketFacts): Promise<RecordTicketResult> {
    const market = await tx.market.findUniqueOrThrow({ where: { code: facts.marketCode } });
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Ticket" WHERE provider = ${facts.provider}::"Provider" AND "externalId" = ${facts.externalId} FOR UPDATE`;
    const existing = locked ? await tx.ticket.findUniqueOrThrow({ where: { id: locked.id } }) : null;

    if (existing && facts.sourceUpdatedAt <= existing.sourceUpdatedAt) {
      return { status: 'STALE', ticketId: existing.id };
    }

    const customerId = existing?.customerId ?? (await this.findCustomer(tx, facts, market.id));
    const override = await this.validOverride(tx, facts.causeOverride);

    let causeCode = existing?.causeCode ?? null;
    let classifiedBy: ClassifiedBy | null = existing?.classifiedBy ?? null;
    if (override !== undefined) {
      causeCode = override;
      classifiedBy = 'HUMAN';
    } else if (!existing || (classifiedBy !== 'HUMAN' && existing.reason !== facts.reason)) {
      // Agents usually tag the reason after the first reply, so a new reason is classified again.
      causeCode = await classifyTicket(tx, { customerId, reason: facts.reason, at: facts.openedAt });
      classifiedBy = 'RULE';
    }

    const timeline = this.timeline(existing, facts);
    const data = {
      customerId,
      channel: facts.channel,
      reason: facts.reason,
      status: facts.status,
      subject: facts.subject ?? existing?.subject ?? null,
      lastMessage: facts.lastMessage ?? existing?.lastMessage ?? null,
      causeCode,
      classifiedBy,
      ...timeline,
      sourceUpdatedAt: facts.sourceUpdatedAt,
    };

    const ticket = existing
      ? await tx.ticket.update({ where: { id: existing.id }, data })
      : await tx.ticket.create({
          data: {
            ...data,
            marketId: market.id,
            provider: facts.provider,
            externalId: facts.externalId,
            openedAt: facts.openedAt,
          },
        });

    await this.syncIncident(tx, ticket, market.currency);
    return { status: existing ? 'UPDATED' : 'CREATED', ticketId: ticket.id, causeCode };
  }

  /** First response, resolution and reopen count, from the previous state and the new snapshot. */
  private timeline(existing: Ticket | null, facts: TicketFacts) {
    const answered = (s: TicketStatus) => s !== 'OPEN';
    const reopened = existing?.status === 'RESOLVED' && facts.status !== 'RESOLVED';

    const firstResponseAt =
      existing?.firstResponseAt ??
      (facts.respondedAt ?? (answered(facts.status) ? facts.sourceUpdatedAt : null));

    let resolvedAt = existing?.resolvedAt ?? null;
    if (facts.status === 'RESOLVED' && existing?.status !== 'RESOLVED') resolvedAt = facts.resolvedAt ?? facts.sourceUpdatedAt;
    if (reopened) resolvedAt = null;

    return { firstResponseAt, resolvedAt, reopenedCount: (existing?.reopenedCount ?? 0) + (reopened ? 1 : 0) };
  }

  /**
   * One TICKET incident per ticket with an internal or external cause. Each reopen is another
   * handling round, so it adds to the cost. A ticket whose cause is removed loses its incident.
   */
  private async syncIncident(tx: Tx, ticket: Ticket, currency: string) {
    const current = await tx.incident.findFirst({ where: { kind: 'TICKET', refId: ticket.id } });
    if (!ticket.causeCode) {
      if (current) await tx.incident.delete({ where: { id: current.id } });
      return;
    }
    const rounds = 1 + ticket.reopenedCount;
    const costCents = (ESTIMATED_COST_CENTS.TICKET?.[currency] ?? 0) * rounds;
    const classifiedBy = ticket.classifiedBy ?? 'RULE';

    if (!current) {
      const created = await this.incidents.record(
        { marketId: ticket.marketId, kind: 'TICKET', refId: ticket.id, customerId: ticket.customerId, surfacedIn: 'SUPPORT', causeCode: ticket.causeCode, costCents, currency, at: ticket.openedAt },
        tx,
      );
      if (classifiedBy === 'HUMAN') await tx.incident.update({ where: { id: created.id }, data: { classifiedBy } });
      return;
    }
    const cause = await tx.cause.findUniqueOrThrow({ where: { code: ticket.causeCode } });
    await tx.incident.update({
      where: { id: current.id },
      data: {
        causeCode: cause.code,
        originSector: cause.originSector,
        ownerSector: ownerOf(cause.originSector, current.surfacedIn),
        customerId: ticket.customerId,
        classifiedBy,
        costCents,
      },
    });
  }

  /** Helpdesk reference first, then e-mail within the market. Unknown senders (prospects) stay unlinked. */
  private async findCustomer(tx: Tx, facts: TicketFacts, marketId: string) {
    const { externalId, email } = facts.customer;
    if (externalId) {
      const ref = await tx.customerRef.findUnique({ where: { provider_externalId: { provider: facts.provider, externalId } } });
      if (ref) return ref.customerId;
    }
    if (!email) return null;
    const customer = await tx.customer.findUnique({ where: { marketId_email: { marketId, email: email.trim().toLowerCase() } } });
    if (!customer) return null;
    if (externalId) {
      await tx.customerRef.upsert({
        where: { customerId_provider: { customerId: customer.id, provider: facts.provider } },
        create: { customerId: customer.id, provider: facts.provider, externalId },
        update: { externalId },
      });
    }
    return customer.id;
  }

  /** undefined: no override. null: the agent said "no internal cause". Unknown codes are ignored. */
  private async validOverride(tx: Tx, code: string | undefined): Promise<string | null | undefined> {
    if (code === undefined) return undefined;
    const normalized = code.trim().toUpperCase();
    if (normalized === NO_CAUSE) return null;
    const cause = await tx.cause.findUnique({ where: { code: normalized } });
    if (!cause) {
      this.logger.warn(`ignoring unknown cause tag: ${code}`);
      return undefined;
    }
    return cause.code;
  }
}
