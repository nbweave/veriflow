-- M1 additive-first safety consolidation. Historical approval, lease and
-- placement-intent rows remain readable; no table or business row is dropped.

ALTER TABLE "PlatformRun"
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT,
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlatformRun',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY';

ALTER TABLE "PlatformRunEvent"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlatformRunEvent',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT,
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY';

ALTER TABLE "RegistrationExecutionApproval"
  ALTER COLUMN "manifestHash" DROP NOT NULL,
  ALTER COLUMN "authorityHash" DROP NOT NULL,
  ALTER COLUMN "snapshotHash" DROP NOT NULL,
  ALTER COLUMN "registrationPlanHash" DROP NOT NULL,
  ALTER COLUMN "captchaBindingHash" DROP NOT NULL,
  ALTER COLUMN "solverReadinessHash" DROP NOT NULL,
  ADD COLUMN "fulfillmentRef" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "mutationIntentId" TEXT,
  ADD COLUMN "siteId" TEXT,
  ADD COLUMN "targetLinkId" TEXT,
  ADD COLUMN "releaseSha" TEXT,
  ADD COLUMN "maxMutations" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "maxBudgetUsd" DECIMAL(12,6),
  ADD COLUMN "scope" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:RegistrationExecutionApproval',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "reason" TEXT;

ALTER TABLE "RegistrationExecutionApprovalConsumption"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:RegistrationExecutionApprovalConsumption',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

CREATE INDEX "RegistrationExecutionApproval_fulfillmentRef_operation_expiresAt_idx"
  ON "RegistrationExecutionApproval"("fulfillmentRef", "operation", "expiresAt");
CREATE INDEX "RegistrationExecutionApproval_siteId_targetLinkId_operation_idx"
  ON "RegistrationExecutionApproval"("siteId", "targetLinkId", "operation");

CREATE TABLE "BudgetLedgerEntry" (
  "id" TEXT NOT NULL,
  "intentRef" TEXT NOT NULL,
  "runId" TEXT,
  "cohortId" TEXT,
  "mutationIntentId" TEXT,
  "budgetScopeRef" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "ordinal" INTEGER NOT NULL DEFAULT 1,
  "policyVersion" TEXT NOT NULL,
  "reservationKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "budgetLimitUsd" DECIMAL(12,6) NOT NULL,
  "budgetScopeLimitUsd" DECIMAL(12,6) NOT NULL,
  "reservedUsd" DECIMAL(12,6) NOT NULL,
  "committedUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "providerRequestId" TEXT,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "usageReceipt" JSONB,
  "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "committedAt" TIMESTAMP(3),
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "writerId" TEXT NOT NULL DEFAULT 'legacy:BudgetLedgerEntry',
  "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  CONSTRAINT "BudgetLedgerEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BudgetLedgerEntry_amounts_check" CHECK (
    "ordinal" > 0 AND "budgetLimitUsd" >= 0 AND "budgetScopeLimitUsd" >= 0 AND "reservedUsd" >= 0 AND
    "committedUsd" >= 0 AND "committedUsd" <= "reservedUsd"
  ),
  CONSTRAINT "BudgetLedgerEntry_status_check" CHECK ("status" IN ('RESERVED', 'COMMITTED', 'RELEASED'))
);

CREATE UNIQUE INDEX "BudgetLedgerEntry_reservationKey_key" ON "BudgetLedgerEntry"("reservationKey");
CREATE UNIQUE INDEX "BudgetLedgerEntry_intentRef_operation_provider_ordinal_key"
  ON "BudgetLedgerEntry"("intentRef", "operation", "provider", "ordinal");
CREATE INDEX "BudgetLedgerEntry_intentRef_status_idx" ON "BudgetLedgerEntry"("intentRef", "status");
CREATE INDEX "BudgetLedgerEntry_budgetScopeRef_status_idx" ON "BudgetLedgerEntry"("budgetScopeRef", "status");
CREATE INDEX "BudgetLedgerEntry_status_reservedAt_idx" ON "BudgetLedgerEntry"("status", "reservedAt");

ALTER TABLE "PlacementMutationIntent"
  ALTER COLUMN "platformAccountId" DROP NOT NULL,
  ALTER COLUMN "targetLinkId" DROP NOT NULL,
  ADD COLUMN "operation" TEXT NOT NULL DEFAULT 'PLACEMENT_WRITE',
  ADD COLUMN "logicalMutationOrdinal" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "fulfillmentRef" TEXT,
  ADD COLUMN "observationId" TEXT,
  ADD COLUMN "currentEvidenceHash" TEXT,
  ADD COLUMN "executionGrantId" TEXT,
  ADD COLUMN "budgetReservationId" TEXT,
  ADD COLUMN "subjectRef" TEXT,
  ADD COLUMN "targetRef" TEXT,
  ADD COLUMN "contextGeneration" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlacementMutationIntent',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "dispatchReceiptRef" TEXT,
  ADD COLUMN "settlementReceiptRef" TEXT;

UPDATE "PlacementMutationIntent"
   SET "fulfillmentRef" = "runId",
       "logicalMutationOrdinal" = "mutationGeneration"
 WHERE "fulfillmentRef" IS NULL;
ALTER TABLE "PlacementMutationIntent" ALTER COLUMN "fulfillmentRef" SET NOT NULL;

ALTER TABLE "PlacementMutationIntent"
  DROP CONSTRAINT IF EXISTS "PlacementMutationIntent_class_check",
  DROP CONSTRAINT IF EXISTS "PlacementMutationIntent_generation_check",
  ADD CONSTRAINT "PlacementMutationIntent_operation_check" CHECK (
    "operation" IN ('REGISTRATION_SUBMIT', 'EMAIL_VERIFICATION_SUBMIT', 'LOGIN_SUBMIT', 'PLACEMENT_WRITE')
  ),
  ADD CONSTRAINT "PlacementMutationIntent_generation_check" CHECK (
    "mutationGeneration" > 0 AND "leaseGeneration" > 0 AND
    "logicalMutationOrdinal" > 0 AND "contextGeneration" > 0
  );

CREATE UNIQUE INDEX "PlacementMutationIntent_fulfillmentRef_operation_logicalMutationOrdinal_key"
  ON "PlacementMutationIntent"("fulfillmentRef", "operation", "logicalMutationOrdinal");
CREATE UNIQUE INDEX "PlacementMutationIntent_executionGrantId_key"
  ON "PlacementMutationIntent"("executionGrantId");
CREATE UNIQUE INDEX "PlacementMutationIntent_budgetReservationId_key"
  ON "PlacementMutationIntent"("budgetReservationId");

ALTER TABLE "SitePermissionEvidence"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:SitePermissionEvidence',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "SiteAccountCredential"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:SiteAccountCredential',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "RegistrationMailboxLease"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:RegistrationMailboxLease',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "RegistrationMailboxAllocationReceipt"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:RegistrationMailboxAllocationReceipt',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "SiteContract"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:SiteContract',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "Adapter"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:Adapter',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "AdapterVersion"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:AdapterVersion',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "AdapterPlatformBinding"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:AdapterPlatformBinding',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "ProductionCleanLoginApproval"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:ProductionCleanLoginApproval',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "ProductionFullFlowApproval"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:ProductionFullFlowApproval',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "PlatformAccount"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlatformAccount',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "PlacementAttempt"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlacementAttempt',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "PlacementEvidence"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:PlacementEvidence',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "ForumApproval"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:ForumApproval',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "Job"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:Job',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

-- One site/target may not be newly owned by the legacy Job lane and the
-- canonical placement conveyor at the same time. Both sides serialize on the
-- same site-wide and, when present, site/target advisory keys. The API takes
-- both before creating a VNext attempt and this trigger takes them before an
-- active legacy Job becomes visible. Legacy work remains available where no
-- VNext owner exists; this is a dual-owner fence, not an early global cutover.
CREATE FUNCTION "guard_legacy_job_execution_owner"() RETURNS trigger AS $$
BEGIN
  IF NEW."status"::text NOT IN ('queued', 'running', 'retrying', 'manual_review') THEN
    RETURN NEW;
  END IF;

  IF NEW."sourceLane" = 'VNEXT' THEN
    RAISE EXCEPTION 'VNEXT_ACTIVE_JOB_EXECUTION_FORBIDDEN' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('execution-owner-site:' || NEW."siteId", 0)
  );

  IF NEW."targetLinkId" IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('execution-owner:' || NEW."siteId" || ':' || NEW."targetLinkId", 0)
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM "PlacementConveyorAttempt" attempt
      JOIN "PlacementConveyor" conveyor ON conveyor."id" = attempt."conveyorId"
     WHERE attempt."siteId" = NEW."siteId"
       AND (NEW."targetLinkId" IS NULL OR conveyor."targetLinkId" = NEW."targetLinkId")
       AND attempt."status" IN ('PENDING', 'RUNNING')
       AND conveyor."status" IN ('RUNNING', 'STOP_REQUESTED')
  ) THEN
    RAISE EXCEPTION 'AMBIGUOUS_EXECUTION_OWNERSHIP'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Job_guard_execution_owner"
  BEFORE INSERT OR UPDATE OF "status", "sourceLane", "siteId", "targetLinkId" ON "Job"
  FOR EACH ROW EXECUTE FUNCTION "guard_legacy_job_execution_owner"();

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "Job" job
      JOIN "PlacementConveyorAttempt" attempt ON attempt."siteId" = job."siteId"
      JOIN "PlacementConveyor" conveyor ON conveyor."id" = attempt."conveyorId"
     WHERE (job."targetLinkId" IS NULL OR conveyor."targetLinkId" = job."targetLinkId")
       AND job."sourceLane" <> 'VNEXT'
       AND job."status"::text IN ('queued', 'running', 'retrying', 'manual_review')
       AND attempt."status" IN ('PENDING', 'RUNNING')
       AND conveyor."status" IN ('RUNNING', 'STOP_REQUESTED')
  ) THEN
    RAISE EXCEPTION 'AMBIGUOUS_EXECUTION_OWNERSHIP_PREEXISTS'
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

ALTER TABLE "Placement"
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:Placement',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "mutationIntentId" TEXT;

ALTER TABLE "ResourceLease"
  ADD COLUMN "scope" TEXT,
  ADD COLUMN "ownerId" TEXT,
  ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "policyVersion" TEXT,
  ADD COLUMN "writerId" TEXT NOT NULL DEFAULT 'legacy:ResourceLease',
  ADD COLUMN "sourceLane" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "intentId" TEXT,
  ADD COLUMN "runId" TEXT,
  ADD COLUMN "cohortId" TEXT,
  ADD COLUMN "mutationIntentId" TEXT,
  ADD CONSTRAINT "ResourceLease_generation_check" CHECK ("generation" > 0);
