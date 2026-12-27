-- AlterTable
ALTER TABLE "Incident" ADD COLUMN     "alertedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Handoff" ADD COLUMN     "lateAlertedAt" TIMESTAMP(3);
