-- Phase 10F: one-shot approval and append-only run record for a separately
-- approved anonymous GET/HEAD login-form observation. No account, secret,
-- queue, PlatformRun or adapter relation is introduced here.
CREATE TYPE "AnonymousLoginFormObservationApprovalStatus" AS ENUM ('APPROVED_NOT_STARTED', 'EXPIRED', 'CONSUMED', 'REVOKED');
CREATE TYPE "AnonymousLoginFormObservationRunStatus" AS ENUM ('STARTING', 'COMPLETED_USEFUL', 'COMPLETED_INSUFFICIENT', 'BLOCKED_SECURITY', 'HUMAN_REQUIRED', 'TIME_BUDGET_EXCEEDED', 'COST_BUDGET_EXCEEDED', 'FAILED_RUNTIME');

CREATE TABLE "AnonymousLoginFormObservationApproval" (
  "id" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "planHash" TEXT NOT NULL,
  "releaseSha" TEXT NOT NULL,
  "approvedDomain" TEXT NOT NULL,
  "approvedUrls" JSONB NOT NULL,
  "approvedMode" TEXT NOT NULL,
  "maxWallTimeSeconds" INTEGER NOT NULL,
  "maxCostUsd" DECIMAL(12,6) NOT NULL,
  "retries" INTEGER NOT NULL,
  "maxContexts" INTEGER NOT NULL,
  "oneShot" BOOLEAN NOT NULL DEFAULT true,
  "approvalHash" TEXT NOT NULL,
  "status" "AnonymousLoginFormObservationApprovalStatus" NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnonymousLoginFormObservationApproval_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AnonymousLoginFormObservationApproval_approvalHash_key" ON "AnonymousLoginFormObservationApproval"("approvalHash");
CREATE INDEX "AnonymousLoginFormObservationApproval_planId_status_expiresAt_idx" ON "AnonymousLoginFormObservationApproval"("planId", "status", "expiresAt");
ALTER TABLE "AnonymousLoginFormObservationApproval" ADD CONSTRAINT "AnonymousLoginFormObservationApproval_planId_fkey" FOREIGN KEY ("planId") REFERENCES "AnonymousLoginFormObservationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AnonymousLoginFormObservationRun" (
  "id" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "approvalId" TEXT NOT NULL,
  "status" "AnonymousLoginFormObservationRunStatus" NOT NULL DEFAULT 'STARTING',
  "contextId" TEXT NOT NULL,
  "finalUrl" TEXT,
  "httpStatus" INTEGER,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "wallTimeMs" INTEGER NOT NULL DEFAULT 0,
  "billableMs" INTEGER NOT NULL DEFAULT 0,
  "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "formsCount" INTEGER NOT NULL DEFAULT 0,
  "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "blockedMutations" INTEGER NOT NULL DEFAULT 0,
  "counters" JSONB NOT NULL DEFAULT '{}',
  "timeline" JSONB NOT NULL DEFAULT '[]',
  "screenshotMetadata" JSONB NOT NULL DEFAULT '{}',
  "traceMetadata" JSONB NOT NULL DEFAULT '{}',
  "failureCategory" TEXT,
  "resultHash" TEXT NOT NULL,
  CONSTRAINT "AnonymousLoginFormObservationRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AnonymousLoginFormObservationRun_approvalId_key" ON "AnonymousLoginFormObservationRun"("approvalId");
CREATE UNIQUE INDEX "AnonymousLoginFormObservationRun_resultHash_key" ON "AnonymousLoginFormObservationRun"("resultHash");
CREATE UNIQUE INDEX "AnonymousLoginFormObservationRun_planId_key" ON "AnonymousLoginFormObservationRun"("planId");
CREATE INDEX "AnonymousLoginFormObservationRun_status_startedAt_idx" ON "AnonymousLoginFormObservationRun"("status", "startedAt");
ALTER TABLE "AnonymousLoginFormObservationRun" ADD CONSTRAINT "AnonymousLoginFormObservationRun_planId_fkey" FOREIGN KEY ("planId") REFERENCES "AnonymousLoginFormObservationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AnonymousLoginFormObservationRun" ADD CONSTRAINT "AnonymousLoginFormObservationRun_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "AnonymousLoginFormObservationApproval"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AnonymousLoginFormEvidence" ADD COLUMN "runId" TEXT;
CREATE INDEX "AnonymousLoginFormEvidence_runId_kind_createdAt_idx" ON "AnonymousLoginFormEvidence"("runId", "kind", "createdAt");
ALTER TABLE "AnonymousLoginFormEvidence" ADD CONSTRAINT "AnonymousLoginFormEvidence_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AnonymousLoginFormObservationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_anonymous_login_form_approval_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'AnonymousLoginFormObservationApproval is immutable'; END; $$ LANGUAGE plpgsql;
CREATE TRIGGER "AnonymousLoginFormObservationApproval_immutable" BEFORE UPDATE OR DELETE ON "AnonymousLoginFormObservationApproval" FOR EACH ROW EXECUTE FUNCTION "prevent_anonymous_login_form_approval_mutation"();
