-- Phase 1 is strictly additive. It introduces an isolated platform pipeline
-- and intentionally does not alter legacy Site, Job, Placement, or candidate data.
CREATE TYPE "PlatformRunStatus" AS ENUM ('DISCOVERED', 'ANALYZING', 'NOT_ELIGIBLE', 'AUTOMATION_NOT_ALLOWED', 'ELIGIBLE', 'EXACT_ADAPTER_FOUND', 'FAMILY_ADAPTER_FOUND', 'ADAPTER_CANDIDATE', 'ADAPTER_TESTING', 'ADAPTER_READY', 'REGISTRATION_RUNNING', 'REGISTERED', 'EMAIL_VERIFICATION_PENDING', 'EMAIL_VERIFIED', 'CLEAN_LOGIN_RUNNING', 'CLEAN_LOGIN_OK', 'PLACEMENT_RUNNING', 'PLACEMENT_SUBMITTED', 'PENDING_MODERATION', 'PUBLIC_VERIFICATION_RUNNING', 'LIVE', 'HUMAN_REQUIRED', 'FAILED', 'QUARANTINED');
CREATE TYPE "PlatformFailureCode" AS ENUM ('REGISTRATION_PAGE_NOT_FOUND', 'REGISTRATION_FORM_NOT_FOUND', 'REGISTRATION_REJECTED', 'EMAIL_TIMEOUT', 'VERIFICATION_LINK_INVALID', 'LOGIN_PAGE_NOT_FOUND', 'LOGIN_FAILED', 'PROFILE_EDITOR_NOT_FOUND', 'PLACEMENT_FORM_NOT_FOUND', 'PLACEMENT_REJECTED', 'PUBLIC_PAGE_NOT_FOUND', 'CAPTCHA_REQUIRED', 'PHONE_VERIFICATION_REQUIRED', 'TWO_FACTOR_REQUIRED', 'PAYMENT_REQUIRED', 'MANUAL_MODERATION', 'ADAPTER_BROKEN', 'BUDGET_EXCEEDED', 'TIMEOUT', 'UNKNOWN');
CREATE TYPE "AdapterType" AS ENUM ('exact', 'family', 'generated', 'manual');
CREATE TYPE "AdapterStatus" AS ENUM ('candidate', 'canary', 'production', 'degraded', 'quarantined');

CREATE TABLE "SiteContract" (
  "id" TEXT NOT NULL, "domain" TEXT NOT NULL, "version" INTEGER NOT NULL, "contract" JSONB NOT NULL,
  "schemaVersion" INTEGER NOT NULL DEFAULT 1, "validationStatus" TEXT NOT NULL DEFAULT 'valid', "validationErrors" JSONB,
  "confidence" DOUBLE PRECISION NOT NULL, "source" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "SiteContract_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Adapter" (
  "id" TEXT NOT NULL, "type" "AdapterType" NOT NULL, "familyId" TEXT, "status" "AdapterStatus" NOT NULL DEFAULT 'candidate',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "Adapter_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AdapterVersion" (
  "id" TEXT NOT NULL, "adapterId" TEXT NOT NULL, "version" INTEGER NOT NULL, "contract" JSONB NOT NULL, "fingerprint" JSONB NOT NULL,
  "successRate" DOUBLE PRECISION NOT NULL DEFAULT 0, "successfulRuns" INTEGER NOT NULL DEFAULT 0, "failedRuns" INTEGER NOT NULL DEFAULT 0,
  "consecutiveSuccesses" INTEGER NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterVersion_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformRun" (
  "id" TEXT NOT NULL, "siteId" TEXT, "candidateId" TEXT, "entityId" TEXT, "siteContractId" TEXT,
  "status" "PlatformRunStatus" NOT NULL DEFAULT 'DISCOVERED', "currentStage" TEXT NOT NULL DEFAULT 'discovery',
  "failureCode" "PlatformFailureCode", "failureMessage" TEXT, "adapterId" TEXT, "adapterVersionId" TEXT,
  "idempotencyKey" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 0, "budgetMaxUsd" DECIMAL(12,6) NOT NULL DEFAULT 1,
  "spentUsd" DECIMAL(12,6) NOT NULL DEFAULT 0, "browserSeconds" INTEGER NOT NULL DEFAULT 0, "llmCalls" INTEGER NOT NULL DEFAULT 0,
  "retryCount" INTEGER NOT NULL DEFAULT 0, "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "PlatformRun_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformRunEvent" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "sequence" INTEGER NOT NULL, "fromStatus" "PlatformRunStatus", "toStatus" "PlatformRunStatus" NOT NULL,
  "stage" TEXT NOT NULL, "eventType" TEXT NOT NULL, "payload" JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformRunEvent_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformFingerprint" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "fingerprintVersion" INTEGER NOT NULL DEFAULT 1, "registrationKind" TEXT NOT NULL,
  "placementKind" TEXT NOT NULL, "publicationKind" TEXT NOT NULL, "detectedPaths" JSONB NOT NULL, "formSignature" JSONB NOT NULL,
  "authMarkers" JSONB NOT NULL, "frameworkHints" JSONB NOT NULL, "networkHints" JSONB NOT NULL, "contentHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PlatformFingerprint_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AdapterPlatformBinding" (
  "id" TEXT NOT NULL, "domain" TEXT NOT NULL, "adapterId" TEXT NOT NULL, "adapterVersionId" TEXT, "siteContractId" TEXT,
  "confidence" DOUBLE PRECISION NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdapterPlatformBinding_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformAccount" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "siteId" TEXT, "externalAccountId" TEXT, "secretRef" TEXT,
  "cleanLoginPassed" BOOLEAN NOT NULL DEFAULT false, "cleanLoginCheckedAt" TIMESTAMP(3), "cleanLoginFailureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "PlatformAccount_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlacementAttempt" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "status" TEXT NOT NULL, "publicUrl" TEXT, "submittedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PlacementAttempt_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlacementEvidence" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "placementAttemptId" TEXT, "publicUrl" TEXT NOT NULL, "httpStatus" INTEGER,
  "screenshotPath" TEXT, "tracePath" TEXT, "textExcerpt" TEXT, "redirectChain" JSONB, "adapterVersionId" TEXT NOT NULL,
  "entityVersion" INTEGER, "checkedAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlacementEvidence_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformFailure" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "code" "PlatformFailureCode" NOT NULL, "message" TEXT, "stage" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PlatformFailure_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "HumanReviewTask" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "reason" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'open',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "HumanReviewTask_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SiteContract_domain_version_key" ON "SiteContract"("domain", "version");
CREATE INDEX "SiteContract_domain_validationStatus_idx" ON "SiteContract"("domain", "validationStatus");
CREATE INDEX "Adapter_type_familyId_status_idx" ON "Adapter"("type", "familyId", "status");
CREATE UNIQUE INDEX "AdapterVersion_adapterId_version_key" ON "AdapterVersion"("adapterId", "version");
CREATE UNIQUE INDEX "PlatformRun_idempotencyKey_key" ON "PlatformRun"("idempotencyKey");
CREATE INDEX "PlatformRun_status_createdAt_idx" ON "PlatformRun"("status", "createdAt");
CREATE INDEX "PlatformRun_siteId_createdAt_idx" ON "PlatformRun"("siteId", "createdAt");
CREATE INDEX "PlatformRun_candidateId_createdAt_idx" ON "PlatformRun"("candidateId", "createdAt");
CREATE UNIQUE INDEX "PlatformRunEvent_runId_sequence_key" ON "PlatformRunEvent"("runId", "sequence");
CREATE INDEX "PlatformRunEvent_runId_createdAt_idx" ON "PlatformRunEvent"("runId", "createdAt");
CREATE UNIQUE INDEX "PlatformFingerprint_runId_key" ON "PlatformFingerprint"("runId");
CREATE INDEX "PlatformFingerprint_contentHash_idx" ON "PlatformFingerprint"("contentHash");
CREATE UNIQUE INDEX "AdapterPlatformBinding_domain_adapterId_key" ON "AdapterPlatformBinding"("domain", "adapterId");
CREATE INDEX "AdapterPlatformBinding_domain_confidence_idx" ON "AdapterPlatformBinding"("domain", "confidence");
CREATE INDEX "PlatformAccount_siteId_createdAt_idx" ON "PlatformAccount"("siteId", "createdAt");
CREATE INDEX "PlacementAttempt_runId_createdAt_idx" ON "PlacementAttempt"("runId", "createdAt");
CREATE INDEX "PlacementEvidence_runId_checkedAt_idx" ON "PlacementEvidence"("runId", "checkedAt");
CREATE INDEX "PlatformFailure_runId_createdAt_idx" ON "PlatformFailure"("runId", "createdAt");
CREATE INDEX "HumanReviewTask_status_createdAt_idx" ON "HumanReviewTask"("status", "createdAt");

ALTER TABLE "AdapterVersion" ADD CONSTRAINT "AdapterVersion_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformRun" ADD CONSTRAINT "PlatformRun_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformRun" ADD CONSTRAINT "PlatformRun_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "SiteIntakeCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformRun" ADD CONSTRAINT "PlatformRun_siteContractId_fkey" FOREIGN KEY ("siteContractId") REFERENCES "SiteContract"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformRun" ADD CONSTRAINT "PlatformRun_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformRun" ADD CONSTRAINT "PlatformRun_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformRunEvent" ADD CONSTRAINT "PlatformRunEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformFingerprint" ADD CONSTRAINT "PlatformFingerprint_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdapterPlatformBinding" ADD CONSTRAINT "AdapterPlatformBinding_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdapterPlatformBinding" ADD CONSTRAINT "AdapterPlatformBinding_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterPlatformBinding" ADD CONSTRAINT "AdapterPlatformBinding_siteContractId_fkey" FOREIGN KEY ("siteContractId") REFERENCES "SiteContract"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlatformAccount" ADD CONSTRAINT "PlatformAccount_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformAccount" ADD CONSTRAINT "PlatformAccount_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlacementAttempt" ADD CONSTRAINT "PlacementAttempt_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlacementEvidence" ADD CONSTRAINT "PlacementEvidence_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlacementEvidence" ADD CONSTRAINT "PlacementEvidence_placementAttemptId_fkey" FOREIGN KEY ("placementAttemptId") REFERENCES "PlacementAttempt"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlacementEvidence" ADD CONSTRAINT "PlacementEvidence_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformFailure" ADD CONSTRAINT "PlatformFailure_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "HumanReviewTask" ADD CONSTRAINT "HumanReviewTask_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
