-- CreateEnum
CREATE TYPE "IncidentStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED');

-- CreateEnum
CREATE TYPE "IncidentActionKind" AS ENUM ('START', 'RESOLVE', 'REOPEN', 'NOTE');

-- AlterTable
ALTER TABLE "Incident" ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "ownerSector" "Sector",
ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "seq" SERIAL NOT NULL,
ADD COLUMN     "status" "IncidentStatus" NOT NULL DEFAULT 'OPEN';

-- Backfill: who acts on each existing problem (the origin, or where it landed for third parties)
UPDATE "Incident" SET "ownerSector" = CASE WHEN "originSector" = 'EXTERNAL' THEN "surfacedIn" ELSE "originSector" END;
ALTER TABLE "Incident" ALTER COLUMN "ownerSector" SET NOT NULL;

-- Backfill: the customer behind each existing problem, where the reference points to one
UPDATE "Incident" i SET "customerId" = t."customerId" FROM "Ticket" t WHERE i."kind" = 'TICKET' AND t."id" = i."refId";
UPDATE "Incident" i SET "customerId" = p."customerId" FROM "Payment" p WHERE i."kind" = 'PAYMENT_FAILURE' AND p."id" = i."refId";
UPDATE "Incident" i SET "customerId" = s."customerId" FROM "Subscription" s WHERE i."kind" = 'CANCELLATION' AND s."id" = i."refId";
UPDATE "Incident" i SET "customerId" = e."customerId" FROM "Entitlement" e WHERE i."kind" IN ('OVERSELL', 'FULFILLMENT_BLOCKED') AND e."id" = i."refId";
UPDATE "Incident" i SET "customerId" = sh."customerId" FROM "Reship" r JOIN "Shipment" sh ON sh."id" = r."originalShipmentId" WHERE i."kind" = 'RESHIP' AND r."id" = i."refId";

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "sandbox" TEXT;

-- CreateTable
CREATE TABLE "IncidentAction" (
    "id" TEXT NOT NULL,
    "incidentId" TEXT NOT NULL,
    "kind" "IncidentActionKind" NOT NULL,
    "note" TEXT,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "sandbox" TEXT,
    "at" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IncidentAction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IncidentAction_incidentId_at_idx" ON "IncidentAction"("incidentId", "at");

-- CreateIndex
CREATE INDEX "IncidentAction_sandbox_createdAt_idx" ON "IncidentAction"("sandbox", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Incident_seq_key" ON "Incident"("seq");

-- CreateIndex
CREATE INDEX "Incident_ownerSector_status_idx" ON "Incident"("ownerSector", "status");

-- CreateIndex
CREATE INDEX "Incident_customerId_idx" ON "Incident"("customerId");

-- AddForeignKey
ALTER TABLE "Incident" ADD CONSTRAINT "Incident_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentAction" ADD CONSTRAINT "IncidentAction_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "Incident"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentAction" ADD CONSTRAINT "IncidentAction_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
