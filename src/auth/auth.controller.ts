import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limit.ts';
import { AuthService, toPublic, UserInput } from './auth.service.ts';
import { AllowTemporaryPassword, type AuthContext, CurrentAuth, Roles, SessionGuard } from './session.guard.ts';

/** Per client address: generous for a person clicking around, tight for a script. */
export const AUTH_LIMIT = { requests: 30, windowMs: 60_000 };

@Controller('auth')
export class AuthController {
  private readonly limiter = new RateLimiter(AUTH_LIMIT.requests, AUTH_LIMIT.windowMs);

  constructor(private readonly auth: AuthService) {}

  @Post('login')
  @HttpCode(200)
  login(@Ip() ip: string, @Body() body: { email?: string; password?: string }) {
    this.limiter.hit(ip);
    return this.auth.login(body?.email ?? '', body?.password ?? '');
  }

  /** Demo picker: the role personas a visitor can switch between (404 outside the demo). */
  @Get('personas')
  personas() {
    return this.auth.listPersonas();
  }

  @Post('persona')
  @HttpCode(200)
  enterPersona(@Ip() ip: string, @Body() body: { id?: string; sandbox?: string }) {
    this.limiter.hit(ip);
    return this.auth.enterPersona(body?.id ?? '', body?.sandbox);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  @AllowTemporaryPassword()
  async logout(@CurrentAuth() auth: AuthContext) {
    await this.auth.logout(auth.sessionId);
  }

  @Get('me')
  @UseGuards(SessionGuard)
  @AllowTemporaryPassword()
  me(@CurrentAuth() auth: AuthContext) {
    return toPublic(auth.user);
  }

  @Post('password')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  @AllowTemporaryPassword()
  async changePassword(@CurrentAuth() auth: AuthContext, @Body() body: { current?: string; next?: string }) {
    await this.auth.changePassword(auth.user, auth.sessionId, body?.current ?? '', body?.next ?? '');
  }
}

@Controller('users')
@UseGuards(SessionGuard)
@Roles('ADMIN')
export class UsersController {
  constructor(private readonly auth: AuthService) {}

  @Get()
  list() {
    return this.auth.listUsers();
  }

  /** The response carries the temporary password once; hand it to the person by a private channel. */
  @Post()
  create(@Body() body: UserInput) {
    return this.auth.createUser(body ?? ({} as UserInput));
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: Partial<Omit<UserInput, 'email'>> & { active?: boolean }) {
    return this.auth.updateUser(id, body ?? {});
  }
}
