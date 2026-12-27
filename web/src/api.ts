/** Thin client for the operations API. The session token lives for the browser tab only. */
const TOKEN = 'bookclub-ops.token';
const SANDBOX = 'bookclub-ops.sandbox';

function store(kind: 'session' | 'local') {
  try {
    return kind === 'session' ? sessionStorage : localStorage;
  } catch {
    return null; // storage blocked: the session lasts until the page is reloaded
  }
}
let memoryToken: string | null = null;

export const session = {
  get: () => store('session')?.getItem(TOKEN) ?? memoryToken,
  set: (t: string) => {
    memoryToken = t;
    store('session')?.setItem(TOKEN, t);
  },
  clear: () => {
    memoryToken = null;
    store('session')?.removeItem(TOKEN);
  },
};

/** The demo visitor's sandbox key: kept by the browser so every persona shares the visitor's changes. */
export const sandbox = {
  get: () => store('local')?.getItem(SANDBOX) ?? undefined,
  set: (k: string | null | undefined) => {
    if (k) store('local')?.setItem(SANDBOX, k);
  },
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = session.get();
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, Array.isArray(body.message) ? body.message.join(', ') : (body.message ?? res.statusText));
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

// ───────────── Shapes returned by the API ─────────────

export type Sector = 'COMMERCIAL' | 'LOGISTICS' | 'SUPPORT' | 'FINANCE' | 'REGISTRATION' | 'EXTERNAL';
export type Role = 'ADMIN' | 'MANAGER' | 'STAFF';
export type Market = 'US' | 'BR';
export type Relation = 'ORIGINATED' | 'SURFACED' | 'BOTH' | null;

export interface Persona {
  id: string;
  name: string;
  role: Role;
  sector: Sector | null;
  markets: Market[];
}
export interface Me extends Persona {
  email: string;
  isPersona: boolean;
  mustChangePassword: boolean;
}
export interface Cause {
  code: string;
  description: string;
  originSector: Sector;
}
export interface IncidentView {
  scope: { sector: Sector | null; markets: Market[] | null };
  period: { from: string; to: string };
  total: number;
  byCause: { cause: string; relation: Relation; originSector: Sector; count: number; open: number; costUsdCents: number }[];
  owners: { sector: Sector; open: number; inProgress: number; resolved: number; medianHoursToResolve: number | null }[];
  flows: { from: Sector; to: Sector; count: number; costUsdCents: number }[];
  recent: {
    id: string;
    at: string;
    market: Market;
    kind: string;
    cause: string;
    originSector: Sector;
    surfacedIn: Sector;
    relation: Relation;
    ownerSector: Sector;
    status: ProblemStatus;
    costCents: number;
    currency: string;
  }[];
}
export interface Ticket {
  id: string;
  market: Market;
  provider: string;
  channel: string;
  status: 'OPEN' | 'PENDING' | 'RESOLVED';
  reason: string;
  subject: string | null;
  openedAt: string;
  firstResponseAt: string | null;
  reopenedCount: number;
  customer: { id: string; email: string; name: string | null } | null;
  cause: { code: string; originSector: Sector; classifiedBy: 'RULE' | 'HUMAN' | null } | null;
}
export interface MarketMetrics {
  revenueCents: number;
  mrrCents: number;
  currency: string;
  subscriptions: { activeAtStart: number; activeAtEnd: number; new: number; canceled: number; churnRate: number };
  charges: { succeeded: number; failedAttempts: number; failureRate: number };
}
export interface Overview {
  period: { from: string; to: string };
  markets: Record<Market, MarketMetrics>;
  support: {
    opened: number;
    shareCausedByInternalFailures: number;
    byMarket: Record<Market, { opened: number; medianFirstResponseHours: number | null; medianResolutionHours: number | null; reopenRate: number }>;
  };
  focus: { sector: Sector; mainCause: string; costUsdCents: number; shareOfInternalCost: number } | null;
}

export type ProblemStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
export type ProblemAction = 'START' | 'RESOLVE' | 'REOPEN' | 'NOTE';

export interface Problem {
  id: string;
  at: string;
  market: Market;
  kind: string;
  cause: string;
  causeDescription: string;
  originSector: Sector;
  surfacedIn: Sector;
  ownerSector: Sector;
  status: ProblemStatus;
  resolvedAt: string | null;
  costCents: number;
  currency: string;
  customer: { id: string; name: string; email: string } | null;
  changedByYou: boolean;
}
export interface ProblemDetail extends Problem {
  timeline: { id: string; kind: ProblemAction; note: string | null; actor: string; at: string; yours: boolean }[];
  can: { act: boolean; note: boolean; actions: Exclude<ProblemAction, 'NOTE'>[] };
}
export interface WorkQueue {
  now: string;
  owner: Sector | null;
  status: string;
  counts: Record<ProblemStatus, number>;
  items: Problem[];
}
export interface AddressView {
  line1: string;
  line2: string | null;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  valid: boolean;
  since: string;
}
export interface CustomerCard {
  id: string;
  name: string;
  email: string;
  market: Market;
  currency: string;
  since: string | null;
  address: { latest: AddressView | null; shippable: AddressView | null };
  subscriptions: {
    id: string;
    club: string;
    interval: Interval;
    tier: 'STANDARD' | 'PATRON';
    plan: string;
    priceCents: number;
    status: string;
    startedAt: string;
    paidThrough: string | null;
    canceledAt: string | null;
    cancelCause: string | null;
  }[];
  payments: { id: string; kind: string; status: string; amountCents: number; currency: string; at: string }[];
  shipments: { id: string; status: string; carrier: string | null; tracking: string | null; createdAt: string; lastEventAt: string | null; reship: boolean; titles: string[] }[];
  waiting: { id: string; status: string; title: string | null; club: string | null; cycle: number | null }[];
  tickets: { id: string; status: string; channel: string; reason: string; subject: string | null; openedAt: string; cause: { code: string; originSector: Sector } | null }[];
  problems: Problem[];
  can: { editAddress: boolean };
}
export interface CustomerHit {
  id: string;
  name: string;
  email: string;
  market: Market;
  clubs: string[];
}
export type Interval = 'MONTH' | 'YEAR' | 'TWO_YEARS' | 'THREE_YEARS';
export interface PaymentRow {
  id: string;
  kind: 'CHARGE' | 'REFUND';
  what: string;
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
  amountCents: number;
  currency: string;
  at: string;
  provider: string;
  reference: string;
}
export interface BookRow {
  id: string;
  source: 'SUBSCRIPTION' | 'BONUS' | 'PURCHASE';
  title: string | null;
  club: string | null;
  cycle: { number: number; startsAt: string } | null;
  why: string;
  swaps: { from: string | null; by: string; reason: string; at: string }[];
  open: boolean;
  status: string;
  since: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  packages: number;
  lastShipmentId: string | null;
}
export interface ShipmentRow {
  id: string;
  status: string;
  carrier: string | null;
  tracking: string | null;
  createdAt: string;
  kind: 'CYCLE' | 'REPLACEMENT' | 'MANUAL';
  replacedBy: number;
  cycle: string | null;
  titles: { id: string; title: string; source: BookRow['source'] }[];
  address: string;
  steps: { at: string; what: string; detail?: string }[];
}

export interface ShippingOptions {
  can: boolean;
  owed: { id: string; title: string | null; source: BookRow['source']; cycle: string | null; status: string; packed: boolean; canSendNow: boolean; why: string }[];
  titles: { id: string; name: string; available: number }[];
  causes: { code: string; description: string }[];
}

export interface Handoff {
  id: string;
  market: Market;
  fromSector: Sector | null;
  toSector: Sector;
  ask: string;
  status: 'OPEN' | 'DONE' | 'DECLINED';
  at: string;
  dueAt: string;
  late: boolean;
  askedBy: string;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: string | null;
  customer: { id: string; email: string; name: string } | null;
  incident: { id: string; cause: string } | null;
  yours: boolean;
}
export interface HandoffList {
  now: string;
  box: 'inbox' | 'sent';
  sector: Sector | null;
  items: Handoff[];
}
