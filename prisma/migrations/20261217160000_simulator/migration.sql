-- AlterTable
ALTER TABLE "Entitlement" ADD COLUMN     "seq" SERIAL NOT NULL;

-- CreateTable
CREATE TABLE "SimulationState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "seed" INTEGER NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "day" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SimulationState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Entitlement_seq_key" ON "Entitlement"("seq");
