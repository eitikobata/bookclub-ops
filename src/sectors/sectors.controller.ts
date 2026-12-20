import { Controller, Get, UseGuards } from '@nestjs/common';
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

  @Get('finance')
  finance(@CurrentAuth() auth: AuthContext) {
    return this.views.finance(auth.user);
  }
}
