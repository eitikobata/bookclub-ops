import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AdminController } from './admin/admin.controller.ts';
import { AdminGuard } from './admin/admin.guard.ts';
import { AuthController, UsersController } from './auth/auth.controller.ts';
import { AuthService } from './auth/auth.service.ts';
import { SessionGuard } from './auth/session.guard.ts';
import { HandoffsController } from './handoffs/handoffs.controller.ts';
import { HandoffsService } from './handoffs/handoffs.service.ts';
import { WeeklyReportService } from './reports/weekly-report.service.ts';
import { SectorsController } from './sectors/sectors.controller.ts';
import { SectorViewsService } from './sectors/sector-views.service.ts';
import { WorkController } from './incidents/work.controller.ts';
import { IncidentWorkflowService } from './incidents/incident-workflow.service.ts';
import { CustomersService } from './customers/customers.service.ts';
import { WorkspaceController } from './workspace/workspace.controller.ts';
import { WorkspaceService } from './workspace/workspace.service.ts';
import { BillingService } from './billing/billing.service.ts';
import { EntitlementsService } from './entitlements/entitlements.service.ts';
import { FULFILLMENT_QUEUE, FulfillmentProcessor, FulfillmentQueue } from './fulfillment/fulfillment.queue.ts';
import { CalendarService } from './fulfillment/calendar.service.ts';
import { FulfillmentService } from './fulfillment/fulfillment.service.ts';
import { ShipmentOpsService } from './fulfillment/shipment-ops.service.ts';
import { HealthController } from './health/health.controller.ts';
import { RootController } from './health/root.controller.ts';
import { IncidentsService } from './incidents/incidents.service.ts';
import { InboundEventsService } from './integrations/inbound-events.service.ts';
import { AirysWebhookController } from './integrations/airys/airys-webhook.controller.ts';
import { GuruWebhookController } from './integrations/guru/guru-webhook.controller.ts';
import { GuruService } from './integrations/guru/guru.service.ts';
import { AlertsService } from './integrations/slack/alerts.service.ts';
import { SlackService } from './integrations/slack/slack.service.ts';
import { ReamazeClient } from './integrations/reamaze/reamaze.client.ts';
import { RepliesService } from './support/replies.service.ts';
import { AssistService } from './support/assist.service.ts';
import { ReamazeWebhookController } from './integrations/reamaze/reamaze-webhook.controller.ts';
import { StripeWebhookController } from './integrations/stripe/stripe-webhook.controller.ts';
import { InventoryService } from './inventory/inventory.service.ts';
import { PrismaModule } from './prisma/prisma.module.ts';
import { redisConnection } from './queue/redis.ts';
import { MetricsService } from './metrics/metrics.service.ts';
import { SimulatorService } from './simulator/simulator.service.ts';
import { SupportService } from './support/support.service.ts';

@Module({
  imports: [
    PrismaModule,
    BullModule.forRootAsync({
      useFactory: () => ({ connection: redisConnection(), prefix: process.env.QUEUE_PREFIX ?? 'bookclub' }),
    }),
    BullModule.registerQueue({ name: FULFILLMENT_QUEUE }),
  ],
  controllers: [RootController, HealthController, StripeWebhookController, ReamazeWebhookController, AirysWebhookController, GuruWebhookController, AdminController, AuthController, UsersController, WorkspaceController, WorkController, SectorsController, HandoffsController],
  providers: [
    InventoryService,
    IncidentWorkflowService,
    CustomersService,
    SectorViewsService,
    HandoffsService,
    WeeklyReportService,
    IncidentsService,
    EntitlementsService,
    InboundEventsService,
    BillingService,
    SupportService,
    FulfillmentService,
    ShipmentOpsService,
    GuruService,
    SlackService,
    AlertsService,
    ReamazeClient,
    RepliesService,
    AssistService,
    CalendarService,
    FulfillmentQueue,
    FulfillmentProcessor,
    SimulatorService,
    MetricsService,
    AdminGuard,
    AuthService,
    SessionGuard,
    WorkspaceService,
  ],
})
export class AppModule {}
