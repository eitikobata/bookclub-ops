import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { HandoffStatus, Prisma, Sector } from '../generated/prisma/client.ts';
import { scopeOf } from '../auth/session.guard.ts';
import { type Actor, IncidentWorkflowService, SANDBOX_TTL_MS } from '../incidents/incident-workflow.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { AlertsService } from '../integrations/slack/alerts.service.ts';

const WORK_SECTORS: Sector[] = ['SUPPORT', 'LOGISTICS', 'FINANCE', 'COMMERCIAL', 'REGISTRATION'];
const ASK_MAX = 1000;
const DUE_HOURS = [4, 24, 72];

/**
 * A sector asking another for something concrete, with a deadline and a written answer. It
 * replaces the ask that gets lost in a chat thread: the receiving team sees it in its own
 * queue, the asking team sees when it is late, and the answer stays on the customer's record.
 */
@Injectable()
export class HandoffsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workflow: IncidentWorkflowService,
    private readonly alerts: AlertsService,
  ) {}

  async create(actor: Actor, body: { toSector?: unknown; ask?: unknown; dueHours?: unknown; customerId?: unknown; incidentId?: unknown }) {
    const toSector = body.toSector as Sector;
    if (!WORK_SECTORS.includes(toSector)) throw new BadRequestException('toSector must be one of the working sectors');
    const ask = typeof body.ask === 'string' ? body.ask.trim() : '';
    if (ask.length < 5) throw new BadRequestException('say what you need (at least 5 characters)');
    if (ask.length > ASK_MAX) throw new BadRequestException(`asks are limited to ${ASK_MAX} characters`);
    const dueHours = body.dueHours === undefined ? 24 : Number(body.dueHours);
    if (!DUE_HOURS.includes(dueHours)) throw new BadRequestException(`dueHours must be one of ${DUE_HOURS.join(', ')}`);
    const fromSector = actor.user.role === 'STAFF' ? actor.user.sector : null;
    if (fromSector === toSector) throw new BadRequestException('ask another team');

    const scope = scopeOf(actor.user);
    const inScope = { market: scope.markets ? { code: { in: scope.markets } } : undefined };
    let marketId: string | undefined;
    let customerId: string | null = null;
    let incidentId: string | null = null;
    if (typeof body.incidentId === 'string') {
      const inc = await this.prisma.incident.findFirst({ where: { id: body.incidentId, ...inScope } });
      if (!inc) throw new NotFoundException('problem not found');
      ({ marketId } = inc);
      incidentId = inc.id;
      customerId = inc.customerId;
    }
    if (typeof body.customerId === 'string') {
      const c = await this.prisma.customer.findFirst({ where: { id: body.customerId, ...inScope } });
      if (!c) throw new NotFoundException('customer not found');
      marketId = c.marketId;
      customerId = c.id;
    }
    if (!marketId) throw new BadRequestException('an ask is about a customer or a problem');

    const at = await this.workflow.now();
    const row = await this.prisma.handoff.create({
      data: {
        marketId,
        customerId,
        incidentId,
        fromSector,
        toSector,
        ask,
        at,
        dueAt: new Date(at.getTime() + dueHours * 3600_000),
        askedById: actor.user.id,
        askedByName: actor.user.name,
        sandbox: actor.sandbox,
      },
      include: include,
    });
    if (dueHours === 4) await this.alerts.urgentAsk(row);
    return view(row, at);
  }

  /** inbox: asked of the caller's sector; sent: asked by it. Management sees every sector unless it picks one. */
  async list(actor: Actor, opts: { box?: string; status?: string; sector?: string; customerId?: string }) {
    const box = opts.box ?? 'inbox';
    if (box !== 'inbox' && box !== 'sent') throw new BadRequestException('box must be inbox or sent');
    const status = (opts.status ?? 'OPEN') as HandoffStatus | 'ALL';
    if (status !== 'ALL' && !Object.values(HandoffStatus).includes(status)) throw new BadRequestException('status must be OPEN, DONE, DECLINED or ALL');
    const scope = scopeOf(actor.user);
    const sector = (scope.sector ?? (opts.sector || undefined)) as Sector | undefined;
    if (sector && !WORK_SECTORS.includes(sector)) throw new BadRequestException('unknown sector');

    const where: Prisma.HandoffWhereInput = {
      ...this.visible(actor),
      market: scope.markets ? { code: { in: scope.markets } } : undefined,
      ...(status === 'ALL' ? {} : { status }),
      ...(opts.customerId ? { customerId: opts.customerId } : {}),
      // On a customer's record every ask about them shows, whichever team made or got it.
      ...(sector && !opts.customerId ? (box === 'inbox' ? { toSector: sector } : { fromSector: sector }) : {}),
    };
    const rows = await this.prisma.handoff.findMany({ where, include, orderBy: [{ dueAt: 'asc' }], take: 200 });
    const now = await this.workflow.now();
    return { now, box, sector: sector ?? null, items: rows.map((r) => view(r, now)) };
  }

  async answer(actor: Actor, id: string, body: { status?: unknown; answer?: unknown }) {
    const status = body.status as HandoffStatus;
    if (status !== 'DONE' && status !== 'DECLINED') throw new BadRequestException('status must be DONE or DECLINED');
    const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
    if (answer.length < 3) throw new BadRequestException('write the answer (at least 3 characters)');
    const row = await this.prisma.handoff.findFirst({ where: { id, ...this.visible(actor) } });
    if (!row) throw new NotFoundException('ask not found');
    const u = actor.user;
    if (u.role === 'STAFF' && u.sector !== row.toSector) throw new ForbiddenException(`only ${row.toSector.toLowerCase()} can answer this`);
    if (row.status !== 'OPEN') throw new BadRequestException('already answered');
    if (actor.sandbox && row.sandbox === null) throw new ForbiddenException('in the demo you answer the asks you made yourself');

    const now = await this.workflow.now();
    const moved = await this.prisma.handoff.updateMany({
      where: { id, status: 'OPEN' },
      data: { status, answer: answer.slice(0, ASK_MAX), answeredByName: u.name, answeredAt: now },
    });
    if (!moved.count) throw new BadRequestException('already answered');
    return view(await this.prisma.handoff.findUniqueOrThrow({ where: { id }, include }), now);
  }

  /** Real asks for everyone; a demo visitor also sees their own, for a day. */
  private visible(actor: Actor): Prisma.HandoffWhereInput {
    return actor.sandbox
      ? { OR: [{ sandbox: null }, { sandbox: actor.sandbox, createdAt: { gt: new Date(Date.now() - SANDBOX_TTL_MS) } }] }
      : { sandbox: null };
  }
}

const include = {
  market: { select: { code: true } },
  customer: { select: { id: true, email: true, name: true } },
  incident: { select: { id: true, cause: { select: { description: true } } } },
} satisfies Prisma.HandoffInclude;

type Row = Prisma.HandoffGetPayload<{ include: typeof include }>;

function view(r: Row, now: Date) {
  return {
    id: r.id,
    market: r.market.code,
    fromSector: r.fromSector,
    toSector: r.toSector,
    ask: r.ask,
    status: r.status,
    at: r.at,
    dueAt: r.dueAt,
    late: r.status === 'OPEN' && r.dueAt < now,
    askedBy: r.askedByName,
    answer: r.answer,
    answeredBy: r.answeredByName,
    answeredAt: r.answeredAt,
    customer: r.customer,
    incident: r.incident ? { id: r.incident.id, cause: r.incident.cause.description } : null,
    yours: r.sandbox !== null,
  };
}
