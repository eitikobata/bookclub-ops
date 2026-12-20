import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { IncidentActionKind, IncidentStatus, Prisma, Sector, User } from '../generated/prisma/client.ts';
import { DAY } from '../common/dates.ts';
import { MetricsService } from '../metrics/metrics.service.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { scopeOf, type Scope } from '../auth/session.guard.ts';

/** Who is acting, and where their changes go: a demo visitor's sandbox, or the real data (null). */
export interface Actor {
  user: User;
  sandbox: string | null;
}

/** The status each action leads to. A note changes nothing. */
const NEXT: Record<IncidentActionKind, IncidentStatus | null> = {
  START: 'IN_PROGRESS',
  RESOLVE: 'RESOLVED',
  REOPEN: 'OPEN',
  NOTE: null,
};

/** The statuses each action may start from. */
const FROM: Record<IncidentActionKind, IncidentStatus[]> = {
  START: ['OPEN'],
  RESOLVE: ['OPEN', 'IN_PROGRESS'],
  REOPEN: ['RESOLVED'],
  NOTE: ['OPEN', 'IN_PROGRESS', 'RESOLVED'],
};

/** Saying what was done is part of resolving; a reopen and a note need a reason too. */
const NEEDS_NOTE: IncidentActionKind[] = ['RESOLVE', 'REOPEN', 'NOTE'];
const NOTE_MAX = 1000;

/** Sandboxed demo changes last a day, then the visitor's demo is back to the shared one. */
export const SANDBOX_TTL_MS = DAY;

export type QueueFilter = 'active' | IncidentStatus;

const incidentInclude = {
  market: { select: { code: true } },
  cause: { select: { code: true, description: true } },
  customer: { select: { id: true, name: true, email: true } },
} satisfies Prisma.IncidentInclude;

type Row = Prisma.IncidentGetPayload<{ include: typeof incidentInclude }>;

/**
 * Problems as work: each one has an owner sector, a status and a timeline. The owner starts and
 * resolves it; the sector it landed on can add notes. In the public demo every change goes to
 * the visitor's sandbox, so the next visitor still finds the demo as it was.
 */
@Injectable()
export class IncidentWorkflowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * The business "now" for timeline entries: the current business day with the real time of
   * day. On live it is simply now; in the demo it sits on the simulated calendar, after the
   * problems it acts on.
   */
  async now(): Promise<Date> {
    const today = await this.metrics.today();
    return new Date(today.getTime() + (Date.now() % DAY));
  }

  /** The owner's work list, oldest first (first in, first out). */
  async queue(actor: Actor, opts: { status?: QueueFilter; sector?: Sector } = {}) {
    const scope = scopeOf(actor.user);
    const owner = scope.sector ?? opts.sector ?? null; // STAFF can never widen their own sector
    const wanted: IncidentStatus[] = !opts.status || opts.status === 'active' ? ['OPEN', 'IN_PROGRESS'] : [opts.status];

    const base = this.scoped(scope, owner ? { ownerSector: owner } : {});
    const touched = actor.sandbox ? await this.sandboxActions(actor.sandbox, base) : new Map<string, SandboxState>();

    // Rows whose real status matches, plus rows this visitor changed (their status may now match).
    const rows = await this.prisma.incident.findMany({
      where: { AND: [base, { OR: [{ status: { in: wanted } }, { id: { in: [...touched.keys()] } }] }] },
      include: incidentInclude,
      orderBy: [{ at: 'asc' }, { seq: 'asc' }],
    });
    const items = rows.map((r) => this.view(r, touched.get(r.id))).filter((i) => wanted.includes(i.status));

    const counts = await this.counts(base, touched);
    return { now: await this.now(), owner, status: opts.status ?? 'active', counts, items: items.slice(0, 200) };
  }

  /** The visitor's own status for each of these problems, where they changed it. */
  async statusOverlay(sandbox: string | null, ids: string[]) {
    const out = new Map<string, { status: IncidentStatus; resolvedAt: Date | null }>();
    if (!sandbox || !ids.length) return out;
    for (const [id, st] of await this.sandboxActions(sandbox, { id: { in: ids } })) {
      if (st.status) out.set(id, { status: st.status, resolvedAt: st.resolvedAt });
    }
    return out;
  }

  /** A customer's problems, newest first, as this caller sees them. */
  async forCustomer(actor: Actor, customerId: string) {
    const base = this.scoped(scopeOf(actor.user), { customerId });
    const touched = actor.sandbox ? await this.sandboxActions(actor.sandbox, base) : new Map<string, SandboxState>();
    const rows = await this.prisma.incident.findMany({ where: base, include: incidentInclude, orderBy: [{ at: 'desc' }, { seq: 'desc' }], take: 30 });
    return rows.map((r) => this.view(r, touched.get(r.id)));
  }

  /**
   * Resolves, in the visitor's sandbox, the given problems that are still open for them. The
   * demo's stand-in for a domain change (such as a new address) that would resolve them on live.
   */
  async resolveInSandbox(actor: Actor & { sandbox: string }, ids: string[], note: string) {
    const at = await this.now();
    let n = 0;
    for (const id of ids) {
      const d = await this.detail(actor, id);
      if (d.status === 'RESOLVED') continue;
      await this.prisma.incidentAction.create({
        data: { incidentId: id, kind: 'RESOLVE', note, actorId: actor.user.id, actorName: actor.user.name, sandbox: actor.sandbox, at },
      });
      n++;
    }
    return n;
  }

  /** One problem with its timeline and what the caller may do with it. */
  async detail(actor: Actor, id: string) {
    const row = await this.load(actor, id);
    const actions = await this.prisma.incidentAction.findMany({
      where: { incidentId: id, OR: [{ sandbox: null }, ...(actor.sandbox ? [{ sandbox: actor.sandbox, createdAt: { gt: this.sandboxCutoff() } }] : [])] },
      orderBy: [{ at: 'asc' }, { createdAt: 'asc' }],
    });
    const mine = actor.sandbox ? actions.filter((a) => a.sandbox === actor.sandbox) : [];
    const state = mine.length ? stateFrom(mine) : undefined;
    const item = this.view(row, state);
    return {
      ...item,
      timeline: actions.map((a) => ({ id: a.id, kind: a.kind, note: a.note, actor: a.actorName, at: a.at, yours: a.sandbox !== null })),
      can: this.permissions(actor.user, row, item.status),
    };
  }

  async act(actor: Actor, id: string, kind: unknown, note: unknown) {
    if (typeof kind !== 'string' || !(kind in NEXT)) throw new BadRequestException('kind must be START, RESOLVE, REOPEN or NOTE');
    const k = kind as IncidentActionKind;
    const text = typeof note === 'string' ? note.trim() : '';
    if (NEEDS_NOTE.includes(k) && text.length < 3) throw new BadRequestException('say what was done (at least 3 characters)');
    if (text.length > NOTE_MAX) throw new BadRequestException(`notes are limited to ${NOTE_MAX} characters`);

    const current = await this.detail(actor, id);
    const allowed = k === 'NOTE' ? current.can.note : current.can.act;
    if (!allowed) throw new ForbiddenException(`${current.ownerSector.toLowerCase()} owns this problem`);
    if (!FROM[k].includes(current.status)) throw new ConflictException(`cannot ${k.toLowerCase()} a problem that is ${current.status.toLowerCase().replace('_', ' ')}`);

    const at = await this.now();
    const data = { incidentId: id, kind: k, note: text || null, actorId: actor.user.id, actorName: actor.user.name, at };

    if (actor.sandbox) {
      await this.prisma.incidentAction.create({ data: { ...data, sandbox: actor.sandbox } });
      // Reads already ignore expired sandbox entries; this only keeps the table small.
      await this.purgeSandboxes();
      return this.detail(actor, id);
    }

    const next = NEXT[k];
    await this.prisma.$transaction(async (tx) => {
      if (next) {
        // Only from the status we checked: two people acting at once cannot both win.
        const moved = await tx.incident.updateMany({
          where: { id, status: current.status },
          data: { status: next, resolvedAt: next === 'RESOLVED' ? at : null },
        });
        if (moved.count !== 1) throw new ConflictException('someone else changed this problem; reload it');
      }
      await tx.incidentAction.create({ data });
    });
    return this.detail(actor, id);
  }

  /** Forgets demo visitors' changes older than a day. */
  async purgeSandboxes(now = new Date()) {
    const { count } = await this.prisma.incidentAction.deleteMany({
      where: { sandbox: { not: null }, createdAt: { lte: new Date(now.getTime() - SANDBOX_TTL_MS) } },
    });
    return count;
  }

  // ───────────── helpers ─────────────

  private async load(actor: Actor, id: string): Promise<Row> {
    const scope = scopeOf(actor.user);
    const row = await this.prisma.incident.findFirst({ where: { AND: [{ id }, this.scoped(scope, {})] }, include: incidentInclude });
    // A record outside the caller's markets or sectors does not exist for them.
    if (!row) throw new NotFoundException('problem not found');
    if (scope.sector && ![row.ownerSector, row.originSector, row.surfacedIn].includes(scope.sector)) throw new NotFoundException('problem not found');
    return row;
  }

  private scoped(scope: Scope, extra: Prisma.IncidentWhereInput): Prisma.IncidentWhereInput {
    return { ...extra, market: scope.markets ? { code: { in: scope.markets } } : undefined };
  }

  private sandboxCutoff() {
    return new Date(Date.now() - SANDBOX_TTL_MS);
  }

  /** The visitor's latest change per problem, within the given scope. */
  private async sandboxActions(sandbox: string, base: Prisma.IncidentWhereInput) {
    const actions = await this.prisma.incidentAction.findMany({
      where: { sandbox, createdAt: { gt: this.sandboxCutoff() }, incident: base },
      orderBy: [{ at: 'asc' }, { createdAt: 'asc' }],
    });
    const byIncident = new Map<string, typeof actions>();
    for (const a of actions) byIncident.set(a.incidentId, [...(byIncident.get(a.incidentId) ?? []), a]);
    const states = new Map<string, SandboxState>();
    for (const [id, list] of byIncident) states.set(id, stateFrom(list));
    return states;
  }

  private async counts(base: Prisma.IncidentWhereInput, touched: Map<string, SandboxState>) {
    const grouped = await this.prisma.incident.groupBy({ by: ['status'], where: base, _count: true });
    const counts: Record<IncidentStatus, number> = { OPEN: 0, IN_PROGRESS: 0, RESOLVED: 0 };
    for (const g of grouped) counts[g.status] = g._count;
    if (touched.size) {
      const real = await this.prisma.incident.findMany({ where: { id: { in: [...touched.keys()] } }, select: { id: true, status: true } });
      for (const r of real) {
        const s = touched.get(r.id)!.status;
        if (!s || s === r.status) continue;
        counts[r.status]--;
        counts[s]++;
      }
    }
    return counts;
  }

  private view(r: Row, state?: SandboxState) {
    const status = state?.status ?? r.status;
    const resolvedAt = state?.status ? (status === 'RESOLVED' ? state.resolvedAt : null) : r.resolvedAt;
    return {
      id: r.id,
      at: r.at,
      market: r.market.code,
      kind: r.kind,
      cause: r.cause.code,
      causeDescription: r.cause.description,
      originSector: r.originSector,
      surfacedIn: r.surfacedIn,
      ownerSector: r.ownerSector,
      status,
      resolvedAt,
      costCents: r.costCents,
      currency: r.currency,
      customer: r.customer,
      refId: r.refId,
      changedByYou: !!state,
    };
  }

  private permissions(user: User, row: Row, status: IncidentStatus) {
    const manager = user.role === 'ADMIN' || user.role === 'MANAGER';
    const owner = manager || user.sector === row.ownerSector;
    const involved = owner || user.sector === row.surfacedIn || user.sector === row.originSector;
    return {
      act: owner,
      note: involved,
      actions: owner ? (Object.keys(FROM) as IncidentActionKind[]).filter((k) => k !== 'NOTE' && FROM[k].includes(status)) : [],
    };
  }
}

interface SandboxState {
  status: IncidentStatus | null; // null: the visitor only added notes
  resolvedAt: Date | null;
}

function stateFrom(actions: { kind: IncidentActionKind; at: Date }[]): SandboxState {
  let status: IncidentStatus | null = null;
  let resolvedAt: Date | null = null;
  for (const a of actions) {
    const next = NEXT[a.kind];
    if (!next) continue;
    status = next;
    resolvedAt = next === 'RESOLVED' ? a.at : null;
  }
  return { status, resolvedAt };
}
