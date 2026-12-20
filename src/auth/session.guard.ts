import { CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { MarketCode, Role, Sector, User } from '../generated/prisma/client.ts';
import { AuthService } from './auth.service.ts';

const ROLES = 'auth:roles';
const ALLOW_TEMP_PASSWORD = 'auth:allow-temp-password';

/** Restricts a route to these roles. Without it, any signed-in user may call the route. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES, roles);
/** Routes a user with a temporary password may still call (to see who they are and change it). */
export const AllowTemporaryPassword = () => SetMetadata(ALLOW_TEMP_PASSWORD, true);

export interface AuthContext {
  user: User;
  sessionId: string;
  sandbox: string | null; // set for demo persona sessions: their changes stay in this sandbox
}
type AuthedRequest = Request & { auth?: AuthContext };

export const CurrentAuth = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().auth!);

/**
 * Bearer session token -> user. Order of checks: signed in (401), temporary password changed
 * (403), role allowed (403). Sector and market scoping happen in the services, per record.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const found = await this.auth.authenticate(token);
    if (!found) throw new UnauthorizedException('sign in first');
    req.auth = found;

    const targets = [ctx.getHandler(), ctx.getClass()];
    if (found.user.mustChangePassword && !this.reflector.getAllAndOverride<boolean>(ALLOW_TEMP_PASSWORD, targets)) {
      throw new ForbiddenException('change your temporary password first');
    }
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES, targets);
    if (roles?.length && !roles.includes(found.user.role)) throw new ForbiddenException('your role cannot do this');
    return true;
  }
}

/** What a user may see: every sector and market for ADMIN/MANAGER, otherwise their own. */
export interface Scope {
  sector: Sector | null; // null = every sector
  markets: MarketCode[] | null; // null = every market
}
export function scopeOf(user: User): Scope {
  return {
    sector: user.role === 'STAFF' ? user.sector : null,
    markets: user.markets.length ? user.markets : null,
  };
}
