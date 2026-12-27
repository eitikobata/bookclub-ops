-- CreateEnum
CREATE TYPE "ShipmentOrigin" AS ENUM ('BATCH', 'RESHIP', 'MANUAL');

-- AlterTable
ALTER TABLE "Cycle" ADD COLUMN     "addOnPriceCents" INTEGER,
ADD COLUMN     "addOnTitleId" TEXT;

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "createdByName" TEXT,
ADD COLUMN     "note" TEXT,
ADD COLUMN     "origin" "ShipmentOrigin" NOT NULL DEFAULT 'BATCH';

-- AlterTable
ALTER TABLE "Reship" ADD COLUMN     "byName" TEXT,
ADD COLUMN     "note" TEXT;

-- CreateTable
CREATE TABLE "EntitlementChange" (
    "id" TEXT NOT NULL,
    "entitlementId" TEXT NOT NULL,
    "fromTitleId" TEXT,
    "toTitleId" TEXT NOT NULL,
    "byName" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EntitlementChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EntitlementChange_entitlementId_idx" ON "EntitlementChange"("entitlementId");

-- AddForeignKey
ALTER TABLE "Cycle" ADD CONSTRAINT "Cycle_addOnTitleId_fkey" FOREIGN KEY ("addOnTitleId") REFERENCES "Title"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EntitlementChange" ADD CONSTRAINT "EntitlementChange_entitlementId_fkey" FOREIGN KEY ("entitlementId") REFERENCES "Entitlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Packages that existed before: no batch means it was a replacement.
UPDATE "Shipment" SET "origin" = 'RESHIP' WHERE "batchId" IS NULL;
