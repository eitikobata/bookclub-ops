-- CreateEnum
CREATE TYPE "HandoffStatus" AS ENUM ('OPEN', 'DONE', 'DECLINED');

-- CreateTable
CREATE TABLE "Handoff" (
    "id" TEXT NOT NULL,
    "marketId" TEXT NOT NULL,
    "customerId" TEXT,
    "incidentId" TEXT,
    "fromSector" "Sector",
    "toSector" "Sector" NOT NULL,
    "ask" TEXT NOT NULL,
    "status" "HandoffStatus" NOT NULL DEFAULT 'OPEN',
    "at" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "askedById" TEXT,
    "askedByName" TEXT NOT NULL,
    "answer" TEXT,
    "answeredByName" TEXT,
    "answeredAt" TIMESTAMP(3),
    "sandbox" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Handoff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CurationChoice" (
    "id" TEXT NOT NULL,
    "cycleId" TEXT NOT NULL,
    "titleId" TEXT NOT NULL,
    "sandbox" TEXT NOT NULL,
    "chosenBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CurationChoice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Handoff_toSector_status_idx" ON "Handoff"("toSector", "status");

-- CreateIndex
CREATE INDEX "Handoff_customerId_idx" ON "Handoff"("customerId");

-- CreateIndex
CREATE INDEX "Handoff_sandbox_createdAt_idx" ON "Handoff"("sandbox", "createdAt");

-- CreateIndex
CREATE INDEX "CurationChoice_sandbox_createdAt_idx" ON "CurationChoice"("sandbox", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CurationChoice_cycleId_sandbox_key" ON "CurationChoice"("cycleId", "sandbox");

-- AddForeignKey
ALTER TABLE "Handoff" ADD CONSTRAINT "Handoff_marketId_fkey" FOREIGN KEY ("marketId") REFERENCES "Market"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handoff" ADD CONSTRAINT "Handoff_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handoff" ADD CONSTRAINT "Handoff_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "Incident"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurationChoice" ADD CONSTRAINT "CurationChoice_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "Cycle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurationChoice" ADD CONSTRAINT "CurationChoice_titleId_fkey" FOREIGN KEY ("titleId") REFERENCES "Title"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
