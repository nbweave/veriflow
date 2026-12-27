-- Minimal durable product shell: one cohort row plus append-preserving domain
-- attempts. Existing SiteIntakeBatch, PlatformRun and BullMQ remain the work
-- primitives; these tables only supply ordered policy and canonical outcomes.
CREATE TABLE "PlacementConveyor" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "intakeBatchId" TEXT NOT NULL,
  "targetLinkId" TEXT NOT NULL,
  "createdByUserId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "concurrency" INTEGER NOT NULL DEFAULT 1,
  "inputDomains" JSONB NOT NULL,
  "policy" JSONB NOT NULL,
  "stopRequestedAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlacementConveyor_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PlacementConveyor_concurrency_check" CHECK ("concurrency" = 1),
  CONSTRAINT "PlacementConveyor_status_check" CHECK ("status" IN ('RUNNING', 'STOP_REQUESTED', 'STOPPED', 'COMPLETED'))
);

CREATE TABLE "PlacementConveyorAttempt" (
  "id" TEXT NOT NULL,
  "conveyorId" TEXT NOT NULL,
  "siteId" TEXT,
  "candidateId" TEXT,
  "platformRunId" TEXT,
  "permissionEvidenceId" TEXT,
  "adapterVersionId" TEXT,
  "placementEvidenceId" TEXT,
  "domain" TEXT NOT NULL,
  "inputIndex" INTEGER NOT NULL,
  "attemptNumber" INTEGER NOT NULL DEFAULT 1,
  "route" TEXT NOT NULL,
  "stage" TEXT NOT NULL DEFAULT 'ADMISSION',
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "outcome" TEXT,
  "blockerCode" TEXT,
  "blockerDetail" JSONB,
  "aiCalls" INTEGER NOT NULL DEFAULT 0,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "registrationSubmits" INTEGER NOT NULL DEFAULT 0,
  "accountProven" BOOLEAN NOT NULL DEFAULT false,
  "placementWrites" INTEGER NOT NULL DEFAULT 0,
  "verifiedPublic" BOOLEAN NOT NULL DEFAULT false,
  "operatorInterventions" INTEGER NOT NULL DEFAULT 0,
  "leaseOwner" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlacementConveyorAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PlacementConveyorAttempt_route_check" CHECK ("route" IN ('KNOWN', 'UNKNOWN', 'REJECTED')),
  CONSTRAINT "PlacementConveyorAttempt_status_check" CHECK ("status" IN ('PENDING', 'RUNNING', 'TERMINAL')),
  CONSTRAINT "PlacementConveyorAttempt_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('VERIFIED_PUBLIC', 'HUMAN_REQUIRED', 'POLICY_BLOCKED', 'REGISTRATION_FAILED', 'LOGIN_FAILED', 'PLACEMENT_FAILED', 'VERIFICATION_FAILED', 'BUDGET_EXHAUSTED', 'UNSUPPORTED', 'INTERNAL_ERROR'))
);

CREATE UNIQUE INDEX "PlacementConveyor_idempotencyKey_key" ON "PlacementConveyor"("idempotencyKey");
CREATE UNIQUE INDEX "PlacementConveyor_intakeBatchId_key" ON "PlacementConveyor"("intakeBatchId");
CREATE INDEX "PlacementConveyor_status_createdAt_idx" ON "PlacementConveyor"("status", "createdAt");
CREATE INDEX "PlacementConveyor_targetLinkId_createdAt_idx" ON "PlacementConveyor"("targetLinkId", "createdAt");
CREATE UNIQUE INDEX "PlacementConveyorAttempt_platformRunId_key" ON "PlacementConveyorAttempt"("platformRunId");
CREATE UNIQUE INDEX "PlacementConveyorAttempt_conveyorId_inputIndex_attemptNumber_key" ON "PlacementConveyorAttempt"("conveyorId", "inputIndex", "attemptNumber");
CREATE INDEX "PlacementConveyorAttempt_conveyorId_status_inputIndex_idx" ON "PlacementConveyorAttempt"("conveyorId", "status", "inputIndex");
CREATE INDEX "PlacementConveyorAttempt_siteId_createdAt_idx" ON "PlacementConveyorAttempt"("siteId", "createdAt");
CREATE INDEX "PlacementConveyorAttempt_leaseExpiresAt_idx" ON "PlacementConveyorAttempt"("leaseExpiresAt");

-- Database-enforced MVP invariants: no parallel domain mutation and no retry
-- row may coexist with an unfinished attempt for the same ordered member.
CREATE UNIQUE INDEX "PlacementConveyorAttempt_one_running_per_conveyor"
  ON "PlacementConveyorAttempt"("conveyorId") WHERE "status" = 'RUNNING';
CREATE UNIQUE INDEX "PlacementConveyorAttempt_one_open_per_member"
  ON "PlacementConveyorAttempt"("conveyorId", "inputIndex") WHERE "status" IN ('PENDING', 'RUNNING');

ALTER TABLE "PlacementConveyor" ADD CONSTRAINT "PlacementConveyor_intakeBatchId_fkey"
  FOREIGN KEY ("intakeBatchId") REFERENCES "SiteIntakeBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyor" ADD CONSTRAINT "PlacementConveyor_targetLinkId_fkey"
  FOREIGN KEY ("targetLinkId") REFERENCES "TargetLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyor" ADD CONSTRAINT "PlacementConveyor_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_conveyorId_fkey"
  FOREIGN KEY ("conveyorId") REFERENCES "PlacementConveyor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_candidateId_fkey"
  FOREIGN KEY ("candidateId") REFERENCES "SiteIntakeCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_platformRunId_fkey"
  FOREIGN KEY ("platformRunId") REFERENCES "PlatformRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_permissionEvidenceId_fkey"
  FOREIGN KEY ("permissionEvidenceId") REFERENCES "SitePermissionEvidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_adapterVersionId_fkey"
  FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlacementConveyorAttempt" ADD CONSTRAINT "PlacementConveyorAttempt_placementEvidenceId_fkey"
  FOREIGN KEY ("placementEvidenceId") REFERENCES "PlacementEvidence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE FUNCTION "guard_placement_conveyor_policy"() RETURNS trigger AS $$
BEGIN
  IF NEW."idempotencyKey" <> OLD."idempotencyKey"
    OR NEW."intakeBatchId" <> OLD."intakeBatchId"
    OR NEW."targetLinkId" <> OLD."targetLinkId"
    OR NEW."concurrency" <> OLD."concurrency"
    OR NEW."inputDomains" <> OLD."inputDomains"
    OR NEW."policy" <> OLD."policy"
    OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Placement conveyor policy and source intent are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "PlacementConveyor_policy_immutable"
  BEFORE UPDATE ON "PlacementConveyor"
  FOR EACH ROW EXECUTE FUNCTION "guard_placement_conveyor_policy"();
