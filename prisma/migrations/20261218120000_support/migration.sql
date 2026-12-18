-- Ticket had no writer before this migration, so its new NOT NULL columns need no backfill.

-- CreateEnum
CREATE TYPE "ContactReason" AS ENUM ('WHERE_IS_MY_ORDER', 'DAMAGED', 'WRONG_ITEM', 'BILLING', 'CANCEL_REQUEST', 'ADDRESS_CHANGE', 'PRODUCT_QUESTION', 'OTHER');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'PENDING', 'RESOLVED');

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "causeCode" TEXT,
ADD COLUMN     "classifiedBy" "ClassifiedBy",
ADD COLUMN     "marketId" TEXT NOT NULL,
ADD COLUMN     "reason" "ContactReason" NOT NULL DEFAULT 'OTHER',
ADD COLUMN     "sourceUpdatedAt" TIMESTAMP(3) NOT NULL,
ADD COLUMN     "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
ADD COLUMN     "subject" TEXT;

-- CreateIndex
CREATE INDEX "Ticket_marketId_openedAt_idx" ON "Ticket"("marketId", "openedAt");

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_causeCode_fkey" FOREIGN KEY ("causeCode") REFERENCES "Cause"("code") ON DELETE SET NULL ON UPDATE CASCADE;
