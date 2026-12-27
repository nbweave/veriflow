-- Phase 5A: additive operator-only lifecycle, cost ledger and batch-plan
-- storage. No Site/Adapter/PlatformRun data is rewritten or backfilled.
CREATE TYPE "AdapterFactoryCandidateStatus" AS ENUM (
  'UNANALYZED','ENRICHMENT_QUEUED','ENRICHING','ENRICHMENT_USEFUL',
  'ENRICHMENT_INSUFFICIENT','AI_DRAFT_QUEUED','AI_DRAFTING','AI_NEEDS_REVIEW',
  'AI_INVALID','SANDBOX_ELIGIBLE','SANDBOX_QUEUED','SANDBOX_PASSED',
  'SANDBOX_FAILED','ADAPTER_REVIEW','READY_FOR_CANARY','HUMAN_REQUIRED',
  'REJECTED','PRODUCTION_CANARY','PRODUCTION','DEGRADED','QUARANTINED'
);
CREATE TYPE "AdapterFactoryCostStage" AS ENUM (
  'fingerprint','http_enrichment','browser_enrichment','ai_classification',
  'ai_draft','ai_repair','local_sandbox','human_review','production_canary','maintenance'
);
CREATE TYPE "AdapterFactoryCostKind" AS ENUM ('estimated','actual');
CREATE TYPE "AdapterFactoryBatchStatus" AS ENUM ('preview','planned','stopped','completed');

CREATE TABLE "AdapterFactoryCandidate" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "status" "AdapterFactoryCandidateStatus" NOT NULL DEFAULT 'UNANALYZED',
  "blockers" JSONB NOT NULL DEFAULT '[]',
  "policyStatus" TEXT NOT NULL DEFAULT 'unknown',
  "externalAdapterPriceUsd" DECIMAL(12,6),
  "internalReviewPriceUsd" DECIMAL(12,6),
  "clientBillingPriceUsd" DECIMAL(12,6),
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdapterFactoryCandidate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdapterFactoryCandidate_siteId_key" ON "AdapterFactoryCandidate"("siteId");
CREATE INDEX "AdapterFactoryCandidate_status_updatedAt_idx" ON "AdapterFactoryCandidate"("status", "updatedAt");
ALTER TABLE "AdapterFactoryCandidate" ADD CONSTRAINT "AdapterFactoryCandidate_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "AdapterFactoryBatch" (
  "id" TEXT NOT NULL,
  "status" "AdapterFactoryBatchStatus" NOT NULL DEFAULT 'preview',
  "requestedLimit" INTEGER NOT NULL,
  "allowedStages" JSONB NOT NULL,
  "filters" JSONB NOT NULL,
  "maxBatchUsd" DECIMAL(12,6) NOT NULL,
  "maxSiteUsd" DECIMAL(12,6) NOT NULL,
  "concurrency" INTEGER NOT NULL,
  "stopConditions" JSONB NOT NULL,
  "preview" JSONB NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdapterFactoryBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdapterFactoryBatch_idempotencyKey_key" ON "AdapterFactoryBatch"("idempotencyKey");
CREATE INDEX "AdapterFactoryBatch_status_createdAt_idx" ON "AdapterFactoryBatch"("status", "createdAt");

CREATE TABLE "AdapterFactoryCostEvent" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "candidateId" TEXT,
  "draftId" TEXT,
  "sandboxResultId" TEXT,
  "adapterId" TEXT,
  "runId" TEXT,
  "batchId" TEXT,
  "stage" "AdapterFactoryCostStage" NOT NULL,
  "provider" TEXT,
  "model" TEXT,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "browserSeconds" INTEGER NOT NULL DEFAULT 0,
  "httpRequests" INTEGER NOT NULL DEFAULT 0,
  "proxyCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "mailboxCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "captchaCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "humanReviewCostUsd" DECIMAL(12,6),
  "amountUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "kind" "AdapterFactoryCostKind" NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "idempotencyKey" TEXT NOT NULL,
  CONSTRAINT "AdapterFactoryCostEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdapterFactoryCostEvent_idempotencyKey_key" ON "AdapterFactoryCostEvent"("idempotencyKey");
CREATE INDEX "AdapterFactoryCostEvent_siteId_occurredAt_idx" ON "AdapterFactoryCostEvent"("siteId", "occurredAt");
CREATE INDEX "AdapterFactoryCostEvent_stage_occurredAt_idx" ON "AdapterFactoryCostEvent"("stage", "occurredAt");
CREATE INDEX "AdapterFactoryCostEvent_batchId_occurredAt_idx" ON "AdapterFactoryCostEvent"("batchId", "occurredAt");
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "AdapterFactoryCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "AdapterDraft"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_sandboxResultId_fkey" FOREIGN KEY ("sandboxResultId") REFERENCES "AdapterDraftSandboxResult"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryCostEvent" ADD CONSTRAINT "AdapterFactoryCostEvent_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AdapterFactoryBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
