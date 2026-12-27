-- Longer prepaid terms and the patron tier.
ALTER TYPE "BillingInterval" ADD VALUE 'TWO_YEARS';
ALTER TYPE "BillingInterval" ADD VALUE 'THREE_YEARS';

CREATE TYPE "PlanTier" AS ENUM ('STANDARD', 'PATRON');
ALTER TABLE "Plan" ADD COLUMN "tier" "PlanTier" NOT NULL DEFAULT 'STANDARD';
