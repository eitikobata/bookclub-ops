import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { type AuthContext, CurrentAuth, SessionGuard } from '../auth/session.guard.ts';
import { SectorViewsService } from './sector-views.service.ts';

@Controller('sectors')
@UseGuards(SessionGuard)
export class SectorsController {
  constructor(private readonly views: SectorViewsService) {}

  @Get('logistics')
  logistics(@CurrentAuth() auth: AuthContext) {
    return this.views.logistics(auth.user);
  }

  @Get('commercial')
  commercial(@CurrentAuth() auth: AuthContext) {
    return this.views.commercial({ user: auth.user, sandbox: auth.sandbox });
  }

  @Post('commercial/cycles/:id/title')
  @HttpCode(200)
  pick(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { titleId?: unknown }) {
    return this.views.pickTitle({ user: auth.user, sandbox: auth.sandbox }, id, body?.titleId);
  }

  @Get('finance')
  finance(@CurrentAuth() auth: AuthContext) {
    return this.views.finance(auth.user);
  }
}
