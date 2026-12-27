-- CreateEnum
CREATE TYPE "ReplyKind" AS ENUM ('REPLY', 'NOTE');

-- CreateEnum
CREATE TYPE "ReplyDelivery" AS ENUM ('SENT', 'KEPT', 'FAILED');

-- CreateTable
CREATE TABLE "TicketReply" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "kind" "ReplyKind" NOT NULL,
    "body" TEXT NOT NULL,
    "resolve" BOOLEAN NOT NULL DEFAULT false,
    "byId" TEXT,
    "byName" TEXT NOT NULL,
    "delivery" "ReplyDelivery" NOT NULL,
    "error" TEXT,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TicketReply_ticketId_at_idx" ON "TicketReply"("ticketId", "at");

-- AddForeignKey
ALTER TABLE "TicketReply" ADD CONSTRAINT "TicketReply_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
