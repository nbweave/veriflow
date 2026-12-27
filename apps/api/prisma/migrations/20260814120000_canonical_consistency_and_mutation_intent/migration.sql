ALTER TYPE "PlatformRunStatus" ADD VALUE IF NOT EXISTS 'REGISTRATION_COMPLETE';
ALTER TYPE "PlatformRunStatus" ADD VALUE IF NOT EXISTS 'ACCOUNT_PROVEN';
ALTER TYPE "PlatformRunStatus" ADD VALUE IF NOT EXISTS 'READONLY_DISCOVERY_COMPLETE';

ALTER TABLE "PlacementConveyorAttempt"
  DROP CONSTRAINT IF EXISTS "PlacementConveyorAttempt_outcome_check";

ALTER TABLE "PlacementConveyorAttempt"
  ADD CONSTRAINT "PlacementConveyorAttempt_outcome_check"
  CHECK ("outcome" IS NULL OR "outcome" IN (
    'VERIFIED_PUBLIC', 'REGISTRATION_COMPLETE', 'ACCOUNT_PROVEN', 'READONLY_DISCOVERY_COMPLETE',
    'HUMAN_REQUIRED', 'POLICY_BLOCKED', 'REGISTRATION_FAILED', 'LOGIN_FAILED',
    'PLACEMENT_FAILED', 'VERIFICATION_FAILED', 'BUDGET_EXHAUSTED', 'UNSUPPORTED', 'INTERNAL_ERROR'
  ));

ALTER TABLE "PlacementConveyorAttempt"
  ADD COLUMN "leaseGeneration" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "PlacementMutationIntent" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "conveyorAttemptId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "platformAccountId" TEXT NOT NULL,
  "targetLinkId" TEXT NOT NULL,
  "mutationGeneration" INTEGER NOT NULL,
  "leaseGeneration" INTEGER NOT NULL,
  "leaseOwner" TEXT NOT NULL,
  "mutationClass" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PREPARED',
  "dispatchedAt" TIMESTAMP(3),
  "reconciledAt" TIMESTAMP(3),
  "reconciliationCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "PlacementMutationIntent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PlacementMutationIntent_generation_check" CHECK ("mutationGeneration" > 0 AND "leaseGeneration" > 0),
  CONSTRAINT "PlacementMutationIntent_class_check" CHECK ("mutationClass" = 'PLACEMENT_WRITE'),
  CONSTRAINT "PlacementMutationIntent_status_check" CHECK ("status" IN ('PREPARED', 'DISPATCHED', 'VERIFIED', 'CANCELLED', 'RECONCILIATION_REQUIRED', 'QUARANTINED'))
);

CREATE UNIQUE INDEX "PlacementMutationIntent_idempotencyKey_key" ON "PlacementMutationIntent"("idempotencyKey");
CREATE UNIQUE INDEX "PlacementMutationIntent_runId_mutationGeneration_key" ON "PlacementMutationIntent"("runId", "mutationGeneration");
CREATE INDEX "PlacementMutationIntent_siteId_targetLinkId_status_idx" ON "PlacementMutationIntent"("siteId", "targetLinkId", "status");
CREATE INDEX "PlacementMutationIntent_conveyorAttemptId_status_idx" ON "PlacementMutationIntent"("conveyorAttemptId", "status");

ALTER TABLE "PlacementMutationIntent" ADD CONSTRAINT "PlacementMutationIntent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementMutationIntent" ADD CONSTRAINT "PlacementMutationIntent_conveyorAttemptId_fkey" FOREIGN KEY ("conveyorAttemptId") REFERENCES "PlacementConveyorAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementMutationIntent" ADD CONSTRAINT "PlacementMutationIntent_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementMutationIntent" ADD CONSTRAINT "PlacementMutationIntent_platformAccountId_fkey" FOREIGN KEY ("platformAccountId") REFERENCES "PlatformAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementMutationIntent" ADD CONSTRAINT "PlacementMutationIntent_targetLinkId_fkey" FOREIGN KEY ("targetLinkId") REFERENCES "TargetLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
