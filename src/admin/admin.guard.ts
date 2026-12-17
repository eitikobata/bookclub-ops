import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

const digest = (v: string) => createHash('sha256').update(v).digest();

/** Admin routes require the x-admin-key header to match ADMIN_API_KEY. */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const expected = process.env.ADMIN_API_KEY;
    if (!expected) throw new ServiceUnavailableException('Admin API is not configured');
    const given = ctx.switchToHttp().getRequest<Request>().header('x-admin-key') ?? '';
    // Compare digests so the check takes the same time whatever the input.
    if (!timingSafeEqual(digest(given), digest(expected))) throw new UnauthorizedException();
    return true;
  }
}
