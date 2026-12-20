import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { type AuthContext, CurrentAuth, SessionGuard } from '../auth/session.guard.ts';
import { HandoffsService } from './handoffs.service.ts';

@Controller('handoffs')
@UseGuards(SessionGuard)
export class HandoffsController {
  constructor(private readonly handoffs: HandoffsService) {}

  @Get()
  list(
    @CurrentAuth() auth: AuthContext,
    @Query('box') box?: string,
    @Query('status') status?: string,
    @Query('sector') sector?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.handoffs.list({ user: auth.user, sandbox: auth.sandbox }, { box, status, sector, customerId });
  }

  @Post()
  create(@CurrentAuth() auth: AuthContext, @Body() body: Record<string, unknown>) {
    return this.handoffs.create({ user: auth.user, sandbox: auth.sandbox }, body ?? {});
  }

  @Post(':id/answer')
  @HttpCode(200)
  answer(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { status?: unknown; answer?: unknown }) {
    return this.handoffs.answer({ user: auth.user, sandbox: auth.sandbox }, id, body ?? {});
  }
}
