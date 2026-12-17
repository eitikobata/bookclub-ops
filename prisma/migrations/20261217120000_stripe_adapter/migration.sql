-- AlterEnum
ALTER TYPE "IncidentKind" ADD VALUE 'PAYMENT_FAILURE';

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "paidThrough" TIMESTAMP(3),
ADD COLUMN     "provider" "Provider";

-- CreateTable
CREATE TABLE "ExternalPrice" (
    "provider" "Provider" NOT NULL,
    "externalId" TEXT NOT NULL,
    "planVersionId" TEXT NOT NULL,

    CONSTRAINT "ExternalPrice_pkey" PRIMARY KEY ("provider","externalId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_provider_externalId_key" ON "Subscription"("provider", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "Entitlement_source_sourceId_cycleId_key" ON "Entitlement"("source", "sourceId", "cycleId");

-- AddForeignKey
ALTER TABLE "ExternalPrice" ADD CONSTRAINT "ExternalPrice_planVersionId_fkey" FOREIGN KEY ("planVersionId") REFERENCES "PlanVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
