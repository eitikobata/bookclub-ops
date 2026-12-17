import { Module } from '@nestjs/common';
import { BillingService } from './billing/billing.service.ts';
import { EntitlementsService } from './entitlements/entitlements.service.ts';
import { HealthController } from './health/health.controller.ts';
import { RootController } from './health/root.controller.ts';
import { IncidentsService } from './incidents/incidents.service.ts';
import { InboundEventsService } from './integrations/inbound-events.service.ts';
import { StripeWebhookController } from './integrations/stripe/stripe-webhook.controller.ts';
import { InventoryService } from './inventory/inventory.service.ts';
import { PrismaModule } from './prisma/prisma.module.ts';

@Module({
  imports: [PrismaModule],
  controllers: [RootController, HealthController, StripeWebhookController],
  providers: [InventoryService, IncidentsService, EntitlementsService, InboundEventsService, BillingService],
})
export class AppModule {}
