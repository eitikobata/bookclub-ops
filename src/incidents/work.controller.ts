import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IncidentStatus, Sector } from '../generated/prisma/client.ts';
import { type AuthContext, CurrentAuth, SessionGuard } from '../auth/session.guard.ts';
import { CustomersService } from '../customers/customers.service.ts';
import { ShipmentOpsService } from '../fulfillment/shipment-ops.service.ts';
import { RepliesService } from '../support/replies.service.ts';
import { AssistService } from '../support/assist.service.ts';
import { IncidentWorkflowService, type QueueFilter } from './incident-workflow.service.ts';

const actorOf = (auth: AuthContext) => ({ user: auth.user, sandbox: auth.sandbox });

/** Work: the problems each sector has to act on, one problem's timeline, and the customer card. */
@Controller()
@UseGuards(SessionGuard)
export class WorkController {
  constructor(
    private readonly workflow: IncidentWorkflowService,
    private readonly customers: CustomersService,
    private readonly ops: ShipmentOpsService,
    private readonly replies: RepliesService,
    private readonly assist: AssistService,
  ) {}

  /** The support queue: next open conversation, prepared. `skip` is a comma-separated list of ids. */
  @Get('assist/next')
  assistNext(@CurrentAuth() auth: AuthContext, @Query('skip') skip?: string) {
    return this.assist.next(actorOf(auth), (skip ?? '').split(',').filter(Boolean).slice(0, 200));
  }

  @Get('assist/conversations/:id')
  assistOne(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Query('variant') variant?: string) {
    const v = variant === undefined ? undefined : Number(variant);
    return this.assist.prepare(actorOf(auth), id, Number.isInteger(v) ? v : undefined);
  }

  @Get('assist/search')
  assistSearch(@CurrentAuth() auth: AuthContext, @Query('q') q?: string) {
    return this.assist.search(actorOf(auth), (q ?? '').slice(0, 100));
  }

  @Get('conversations/:id/replies')
  repliesOf(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.replies.list(actorOf(auth), id);
  }

  @Post('conversations/:id/replies')
  @HttpCode(200)
  reply(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.replies.reply(actorOf(auth), id, body ?? {});
  }

  /** The caller's sector queue; management may pick a sector (or see every owner). */
  @Get('work')
  queue(@CurrentAuth() auth: AuthContext, @Query('status') status?: string, @Query('sector') sector?: string) {
    if (sector !== undefined && !Object.values(Sector).includes(sector as Sector)) throw new BadRequestException('unknown sector');
    if (status !== undefined && status !== 'active' && !Object.values(IncidentStatus).includes(status as IncidentStatus)) {
      throw new BadRequestException('status must be active, OPEN, IN_PROGRESS or RESOLVED');
    }
    return this.workflow.queue(actorOf(auth), { status: status as QueueFilter | undefined, sector: sector as Sector | undefined });
  }

  @Get('incidents/:id')
  incident(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.workflow.detail(actorOf(auth), id);
  }

  @Post('incidents/:id/actions')
  @HttpCode(200)
  act(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { kind?: unknown; note?: unknown }) {
    return this.workflow.act(actorOf(auth), id, body?.kind, body?.note);
  }

  @Get('customers')
  search(@CurrentAuth() auth: AuthContext, @Query('q') q?: string) {
    return this.customers.search(actorOf(auth), q ?? '');
  }

  @Get('customers/:id')
  card(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.customers.card(actorOf(auth), id);
  }

  @Get('customers/:id/payments')
  payments(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.customers.payments(actorOf(auth), id);
  }

  @Get('customers/:id/books')
  books(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.customers.books(actorOf(auth), id);
  }

  @Get('customers/:id/shipments')
  shipments(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.customers.shipments(actorOf(auth), id);
  }

  @Get('customers/:id/shipping')
  shipping(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.ops.options(actorOf(auth), id);
  }

  @Post('customers/:id/shipments')
  @HttpCode(200)
  send(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.send(actorOf(auth), id, body ?? {});
  }

  @Post('shipments/:id/reship')
  @HttpCode(200)
  reship(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.reship(actorOf(auth), id, body ?? {});
  }

  @Post('books/:id/swap')
  @HttpCode(200)
  swap(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.swap(actorOf(auth), id, body ?? {});
  }

  @Post('customers/:id/address')
  @HttpCode(200)
  address(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.customers.fixAddress(actorOf(auth), id, body);
  }
}
