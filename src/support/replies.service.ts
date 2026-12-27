import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { scopeOf } from '../auth/session.guard.ts';
import { type Actor, IncidentWorkflowService } from '../incidents/incident-workflow.service.ts';
import { ReamazeApiError, ReamazeClient } from '../integrations/reamaze/reamaze.client.ts';
import { PrismaService } from '../prisma/prisma.service.ts';

const BODY_MAX = 5000;

/**
 * Answering the customer without leaving the console: the reply (or internal note) goes to the
 * conversation in the helpdesk it came from, and the record of who said what stays here.
 *  - Re:amaze: sent through its API when configured.
 *  - Airys: it has no public API to write to, so the reply is kept here and the agent answers
 *    in Airys (the console says so).
 *  - Simulated conversations (the demo's): kept here only; there is no real customer to reach.
 * A demo guest sees what would happen; nothing is stored or sent.
 */
@Injectable()
export class RepliesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reamaze: ReamazeClient,
    private readonly workflow: IncidentWorkflowService,
  ) {}

  canReply(actor: Actor) {
    return actor.user.role !== 'STAFF' || actor.user.sector === 'SUPPORT';
  }

  async list(actor: Actor, ticketId: string) {
    const t = await this.ticket(actor, ticketId);
    const rows = await this.prisma.ticketReply.findMany({ where: { ticketId }, orderBy: { at: 'asc' } });
    return { can: this.canReply(actor), outbound: this.outbound(t), items: rows.map(view) };
  }

  async reply(actor: Actor, ticketId: string, input: { kind?: unknown; body?: unknown; resolve?: unknown }) {
    if (!this.canReply(actor)) throw new ForbiddenException('support answers customers');
    const t = await this.ticket(actor, ticketId);
    const kind = input.kind === 'NOTE' ? 'NOTE' : input.kind === 'REPLY' || input.kind === undefined ? 'REPLY' : null;
    if (!kind) throw new BadRequestException('kind must be REPLY or NOTE');
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!body) throw new BadRequestException('write the message');
    if (body.length > BODY_MAX) throw new BadRequestException(`messages are limited to ${BODY_MAX} characters`);
    const resolve = input.resolve === true;
    const outbound = this.outbound(t);

    if (actor.sandbox) {
      return { applied: false, delivery: outbound.sends ? 'SENT' : 'KEPT', note: outbound.why };
    }

    const id = randomUUID();
    const now = await this.workflow.now();
    let delivery: 'SENT' | 'KEPT' | 'FAILED' = 'KEPT';
    let error: string | null = null;
    if (outbound.sends) {
      try {
        await this.reamaze.addMessage(t.externalId, { body, note: kind === 'NOTE', originId: id });
        if (resolve) await this.reamaze.markDone(t.externalId);
        delivery = 'SENT';
      } catch (e) {
        if (!(e instanceof ReamazeApiError)) throw e;
        delivery = 'FAILED';
        error = e.message;
      }
    }

    const row = await this.prisma.ticketReply.create({
      data: { id, ticketId, kind, body, resolve, byId: actor.user.id, byName: actor.user.name, delivery, error, at: now },
    });
    // Here, the ticket moves as the helpdesk will: an answer waits on the customer, done is done.
    // The helpdesk's next webhook snapshot remains the source of truth for the status.
    if (delivery !== 'FAILED') {
      const answered = kind === 'REPLY';
      await this.prisma.ticket.update({
        where: { id: ticketId },
        data: {
          ...(answered && !t.firstResponseAt ? { firstResponseAt: now } : {}),
          ...(resolve ? { status: 'RESOLVED', resolvedAt: now } : answered && t.status === 'OPEN' ? { status: 'PENDING' } : {}),
        },
      });
    }
    return { applied: true, ...view(row), note: outbound.why };
  }

  /** Whether a reply leaves for the helpdesk, and if not, why. */
  private outbound(t: { provider: string; externalId: string }) {
    if (t.externalId.startsWith('sim_')) return { sends: false, why: 'Simulated conversation: the reply is kept here, there is no real customer to reach.' };
    if (t.provider === 'AIRYS') return { sends: false, why: 'Airys has no public API to write to: the reply is kept here; answer the customer in Airys.' };
    if (t.provider === 'REAMAZE' && !this.reamaze.configured()) return { sends: false, why: 'Re:amaze is not connected in this environment: the reply is kept here.' };
    return { sends: t.provider === 'REAMAZE', why: t.provider === 'REAMAZE' ? 'Goes to the conversation in Re:amaze.' : 'Kept here.' };
  }

  private async ticket(actor: Actor, id: string) {
    const scope = scopeOf(actor.user);
    const t = await this.prisma.ticket.findFirst({ where: { id, market: scope.markets ? { code: { in: scope.markets } } : undefined } });
    if (!t) throw new NotFoundException('conversation not found');
    return t;
  }
}

function view(r: { id: string; kind: string; body: string; resolve: boolean; byName: string; delivery: string; error: string | null; at: Date }) {
  return { id: r.id, kind: r.kind, body: r.body, resolve: r.resolve, by: r.byName, delivery: r.delivery, error: r.error, at: r.at };
}
