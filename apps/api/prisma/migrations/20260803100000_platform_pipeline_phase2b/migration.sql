-- Phase 2B is additive: no legacy placement table or value is changed.
ALTER TABLE "PlacementAttempt"
  ADD COLUMN "platformAccountId" TEXT,
  ADD COLUMN "adapterVersionId" TEXT,
  ADD COLUMN "entityId" TEXT,
  ADD COLUMN "entityVersion" INTEGER,
  ADD COLUMN "placementKind" TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN "candidatePublicUrl" TEXT,
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX "PlacementAttempt_idempotencyKey_key" ON "PlacementAttempt"("idempotencyKey");

ALTER TABLE "PlacementEvidence"
  ADD COLUMN "finalUrl" TEXT,
  ADD COLUMN "matchedAssertions" JSONB;
