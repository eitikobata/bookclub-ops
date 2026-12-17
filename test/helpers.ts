import { EntitlementsService } from '../src/entitlements/entitlements.service.ts';
import { IncidentsService } from '../src/incidents/incidents.service.ts';
import { InboundEventsService } from '../src/integrations/inbound-events.service.ts';
import { InventoryService } from '../src/inventory/inventory.service.ts';
import { PrismaService } from '../src/prisma/prisma.service.ts';

/** Integration tests run against a real Postgres (DATABASE_URL_TEST). */
export function makeServices() {
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL;
  const prisma = new PrismaService();
  const inventory = new InventoryService(prisma);
  const incidents = new IncidentsService(prisma);
  const entitlements = new EntitlementsService(prisma, inventory, incidents);
  const inbound = new InboundEventsService(prisma);
  return { prisma, inventory, incidents, entitlements, inbound };
}

export async function resetDb(prisma: PrismaService) {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

/** Minimal setup: a market, the OVERSELL cause, one title with `stock` copies and one customer. */
export async function scenario(prisma: PrismaService, stock: number) {
  await prisma.cause.create({ data: { code: 'OVERSELL', originSector: 'COMMERCIAL', description: 'test' } });
  const market = await prisma.market.create({ data: { code: 'US', currency: 'USD', timezone: 'America/New_York' } });
  const title = await prisma.title.create({ data: { sku: 'T-1', name: 'Test title' } });
  if (stock) {
    await prisma.inventoryMovement.create({ data: { titleId: title.id, qty: stock, reason: 'RECEIVED' } });
  }
  const customer = await prisma.customer.create({
    data: { marketId: market.id, email: 'reader@example.com', name: 'Reader' },
  });
  const newEntitlement = () =>
    prisma.entitlement.create({
      data: { customerId: customer.id, source: 'PURCHASE', sourceId: 'order-1', titleId: title.id },
    });
  return { market, title, customer, newEntitlement };
}
