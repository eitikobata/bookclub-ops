import { BadRequestException, Controller, ForbiddenException, Get, Query, UseGuards } from '@nestjs/common';
import { Sector, TicketStatus } from '../generated/prisma/client.ts';
import { parseDateRange } from '../common/date-range.ts';
import { MetricsService } from '../metrics/metrics.service.ts';
import { type AuthContext, CurrentAuth, Roles, scopeOf, SessionGuard } from '../auth/session.guard.ts';
import { WorkspaceService } from './workspace.service.ts';

/** The signed-in product API. Ops automation keeps using /admin with the machine key. */
@Controller()
@UseGuards(SessionGuard)
export class WorkspaceController {
  constructor(
    private readonly workspace: WorkspaceService,
    private readonly metrics: MetricsService,
  ) {}

  /** The cause catalog, so screens show plain descriptions instead of codes. */
  @Get('causes')
  causes() {
    return this.workspace.causes();
  }

  /** The whole picture: management only. */
  @Get('metrics')
  @Roles('ADMIN', 'MANAGER')
  overview(@Query('from') from?: string, @Query('to') to?: string) {
    return this.metrics.overview(parseDateRange(from, to));
  }

  /** Incidents the user's sector caused or received; ADMIN/MANAGER may pick a sector or see all. */
  @Get('incidents')
  incidents(@CurrentAuth() auth: AuthContext, @Query('from') from?: string, @Query('to') to?: string, @Query('sector') sector?: string) {
    if (sector !== undefined && !Object.values(Sector).includes(sector as Sector)) throw new BadRequestException('unknown sector');
    return this.workspace.incidents(scopeOf(auth.user), parseDateRange(from, to), sector as Sector | undefined, auth.sandbox);
  }

  /** The support queue: support staff and management. */
  @Get('tickets')
  tickets(@CurrentAuth() auth: AuthContext, @Query('status') status?: string, @Query('limit') limit?: string) {
    const scope = scopeOf(auth.user);
    if (scope.sector && scope.sector !== 'SUPPORT') throw new ForbiddenException('the ticket queue belongs to support');
    if (status !== undefined && !Object.values(TicketStatus).includes(status as TicketStatus)) throw new BadRequestException('unknown status');
    return this.workspace.tickets(scope, status as TicketStatus | undefined, limit ? Number(limit) || 50 : 50);
  }
}
