import { Module } from '@nestjs/common';
import { EntitlementsService } from './entitlements/entitlements.service.ts';
import { HealthController } from './health/health.controller.ts';
import { IncidentsService } from './incidents/incidents.service.ts';
import { InboundEventsService } from './integrations/inbound-events.service.ts';
import { InventoryService } from './inventory/inventory.service.ts';
import { PrismaModule } from './prisma/prisma.module.ts';

@Module({
  imports: [PrismaModule],
  controllers: [HealthController],
  providers: [InventoryService, IncidentsService, EntitlementsService, InboundEventsService],
})
export class AppModule {}
