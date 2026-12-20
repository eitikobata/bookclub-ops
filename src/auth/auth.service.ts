import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { MarketCode, Role, Sector, User } from '../generated/prisma/client.ts';
import { personasEnabled } from '../demo/personas.ts';
import { PrismaService } from '../prisma/prisma.service.ts';
import { hashPassword, passwordProblem, temporaryPassword, verifyPassword } from './password.ts';

/** A demo visitor's sandbox key, as the browser sends it back. */
export const SANDBOX_KEY = /^[A-Za-z0-9_-]{16,64}$/;

/** A work shift: sessions do not outlive the working day. */
export const SESSION_HOURS = 12;
/** After this many wrong passwords in a row the account is locked for LOCK_MINUTES. */
export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

export type PublicUser = Pick<User, 'id' | 'email' | 'name' | 'role' | 'sector' | 'markets' | 'mustChangePassword' | 'active' | 'isPersona'>;
export const toPublic = (u: User): PublicUser => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  sector: u.sector,
  markets: u.markets,
  mustChangePassword: u.mustChangePassword,
  active: u.active,
  isPersona: u.isPersona,
});

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const normalizeEmail = (email: string) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

/** Same answer for unknown e-mail, wrong password, locked or inactive account: no account enumeration. */
const INVALID = 'invalid e-mail or password';

/** Burned on unknown e-mails so a failed login takes as long whether the account exists or not. */
let dummyHash: Promise<string> | undefined;

export interface UserInput {
  email: string;
  name: string;
  role: Role;
  sector?: Sector | null;
  markets?: MarketCode[];
}

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  async login(emailInput: string, password: string, now = new Date()) {
    const email = normalizeEmail(emailInput);
    const user = email ? await this.prisma.user.findUnique({ where: { email } }) : null;
    if (!user) {
      await verifyPassword(String(password ?? ''), await (dummyHash ??= hashPassword(temporaryPassword())));
      throw new UnauthorizedException(INVALID);
    }
    if (user.lockedUntil && user.lockedUntil > now) {
      throw new HttpException(`too many attempts, try again after ${user.lockedUntil.toISOString()}`, HttpStatus.TOO_MANY_REQUESTS);
    }

    const ok = await verifyPassword(String(password ?? ''), user.passwordHash);
    if (!ok || !user.active) {
      if (!ok) {
        // Atomic increment: parallel wrong attempts are all counted.
        const updated = await this.prisma.user.update({ where: { id: user.id }, data: { failedLogins: { increment: 1 } } });
        if (updated.failedLogins >= MAX_FAILED_LOGINS) {
          await this.prisma.user.update({
            where: { id: user.id },
            data: { failedLogins: 0, lockedUntil: new Date(now.getTime() + LOCK_MINUTES * 60_000) },
          });
        }
      }
      throw new UnauthorizedException(INVALID);
    }

    await this.prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null } });
    return this.openSession(user, now);
  }

  /**
   * Demo only (DEMO_PERSONAS=true): enter as a role persona without a password. Works for
   * persona users only, so it can never open a real account.
   */
  async listPersonas() {
    if (!personasEnabled()) throw new NotFoundException();
    const users = await this.prisma.user.findMany({ where: { isPersona: true, active: true }, orderBy: { email: 'asc' } });
    return users.map((u) => ({ id: u.id, name: u.name, role: u.role, sector: u.sector, markets: u.markets }));
  }

  /**
   * Every persona session works in a sandbox: what the visitor does is kept apart from the demo
   * data. The browser keeps the key, so switching persona keeps the visitor's own changes
   * (Registration fixes an address, then Logistics sees it fixed). An invalid key gets a new one.
   */
  async enterPersona(id: string, sandbox?: unknown, now = new Date()) {
    if (!personasEnabled()) throw new NotFoundException();
    const user = typeof id === 'string' ? await this.prisma.user.findUnique({ where: { id } }) : null;
    if (!user || !user.isPersona || !user.active || user.role === 'ADMIN') throw new NotFoundException('unknown persona');
    const key = typeof sandbox === 'string' && SANDBOX_KEY.test(sandbox) ? sandbox : randomBytes(18).toString('base64url');
    return this.openSession(user, now, key);
  }

  private async openSession(user: User, now: Date, sandbox: string | null = null) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + SESSION_HOURS * 3600_000);
    await this.prisma.session.create({ data: { userId: user.id, tokenHash: tokenHash(token), expiresAt, sandbox } });
    return { token, expiresAt, user: toPublic(user), sandbox };
  }

  /** The user behind a token, or null if the session is unknown, revoked, expired or the user inactive. */
  async authenticate(token: string, now = new Date()): Promise<{ user: User; sessionId: string; sandbox: string | null } | null> {
    if (!token) return null;
    const session = await this.prisma.session.findUnique({ where: { tokenHash: tokenHash(token) }, include: { user: true } });
    if (!session || session.revokedAt || session.expiresAt <= now || !session.user.active) return null;
    // Recording every hit would write on every request; once a minute is enough to see activity.
    if (!session.lastSeenAt || now.getTime() - session.lastSeenAt.getTime() > 60_000) {
      await this.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: now } });
    }
    return { user: session.user, sessionId: session.id, sandbox: session.sandbox };
  }

  async logout(sessionId: string) {
    await this.prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  /** Changing the password ends every other session (a stolen session dies with the old password). */
  async changePassword(user: User, currentSessionId: string, current: string, next: string) {
    if (!(await verifyPassword(String(current ?? ''), user.passwordHash))) throw new UnauthorizedException('current password is wrong');
    const problem = passwordProblem(next);
    if (problem) throw new BadRequestException(problem);
    if (await verifyPassword(next, user.passwordHash)) throw new BadRequestException('the new password must be different');
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(next), mustChangePassword: false } }),
      this.prisma.session.updateMany({ where: { userId: user.id, revokedAt: null, id: { not: currentSessionId } }, data: { revokedAt: new Date() } }),
    ]);
  }

  // ───────────── User management (ADMIN) ─────────────

  /** Creates a user with a temporary password, returned once and never stored in clear. */
  async createUser(input: UserInput) {
    const data = this.validated(input);
    const password = temporaryPassword();
    try {
      const user = await this.prisma.user.create({ data: { ...data, passwordHash: await hashPassword(password) } });
      return { user: toPublic(user), temporaryPassword: password };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException('a user with this e-mail already exists');
      throw e;
    }
  }

  async listUsers() {
    const users = await this.prisma.user.findMany({ orderBy: { email: 'asc' } });
    return users.map(toPublic);
  }

  /** Role, sector, markets or active flag. Deactivating ends the user's sessions immediately. */
  async updateUser(id: string, patch: Partial<Omit<UserInput, 'email'>> & { active?: boolean }) {
    const current = await this.prisma.user.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('user not found');
    const merged = this.validated({
      email: current.email,
      name: patch.name ?? current.name,
      role: patch.role ?? current.role,
      sector: patch.sector === undefined ? current.sector : patch.sector,
      markets: patch.markets ?? current.markets,
    });
    const active = patch.active ?? current.active;
    // Never lock everyone out of user management.
    if (current.role === 'ADMIN' && current.active && (merged.role !== 'ADMIN' || !active)) {
      const others = await this.prisma.user.count({ where: { role: 'ADMIN', active: true, id: { not: id } } });
      if (!others) throw new ConflictException('this is the last active admin');
    }
    const [user] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { name: merged.name, role: merged.role, sector: merged.sector, markets: merged.markets, active } }),
      ...(active ? [] : [this.prisma.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } })]),
    ]);
    return toPublic(user);
  }

  private validated(input: UserInput) {
    const email = normalizeEmail(input.email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException('invalid e-mail');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new BadRequestException('name is required');
    if (!Object.values(Role).includes(input.role)) throw new BadRequestException(`role must be one of ${Object.values(Role).join(', ')}`);
    const markets = input.markets ?? [];
    if (!Array.isArray(markets) || markets.some((m) => !Object.values(MarketCode).includes(m))) throw new BadRequestException('invalid markets');

    let sector: Sector | null = input.sector ?? null;
    if (input.role === 'STAFF') {
      if (!sector || !Object.values(Sector).includes(sector) || sector === 'EXTERNAL') {
        throw new BadRequestException('STAFF needs an internal sector');
      }
    } else {
      sector = null; // ADMIN and MANAGER see every sector
    }
    return { email, name, role: input.role, sector, markets: [...new Set(markets)] };
  }
}
