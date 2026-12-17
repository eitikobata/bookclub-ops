-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "IncidentKind" ADD VALUE 'FULFILLMENT_BLOCKED';
ALTER TYPE "IncidentKind" ADD VALUE 'LATE_DISPATCH';

-- AlterTable
ALTER TABLE "Batch" ADD COLUMN     "dispatchedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Shipment" ADD COLUMN     "customerId" TEXT NOT NULL;

-- CreateIndex
CREATE INDEX "Shipment_tracking_idx" ON "Shipment"("tracking");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_batchId_customerId_key" ON "Shipment"("batchId", "customerId");

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
