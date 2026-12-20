/** Thin client for the operations API. The session token lives for the browser tab only. */
const TOKEN = 'bookclub-ops.token';

export const session = {
  get: () => sessionStorage.getItem(TOKEN),
  set: (t: string) => sessionStorage.setItem(TOKEN, t),
  clear: () => sessionStorage.removeItem(TOKEN),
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
  byCause: { cause: string; relation: Relation; originSector: Sector; count: number; costUsdCents: number }[];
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
  customer: { email: string; name: string | null } | null;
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
