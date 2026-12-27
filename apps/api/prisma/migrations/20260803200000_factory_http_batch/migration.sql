-- Phase 5B: additive, operator-approved HTTP-only factory batch storage.
-- No existing Site, Adapter, PlatformRun, Job, account or evidence data is
-- rewritten. Batch execution remains direct HTTP-only work, not a queue path.
ALTER TYPE "AdapterFactoryBatchStatus" ADD VALUE IF NOT EXISTS 'approved';
ALTER TYPE "AdapterFactoryBatchStatus" ADD VALUE IF NOT EXISTS 'running';

CREATE TYPE "AdapterFactoryBatchSiteStatus" AS ENUM (
  'approved','running','enrichment_useful','enrichment_insufficient',
  'human_required','rejected','transient_failure','stopped','skipped_budget'
);

ALTER TABLE "AdapterFactoryBatch"
  ADD COLUMN "type" TEXT NOT NULL DEFAULT 'HTTP_ENRICHMENT_ONLY',
  ADD COLUMN "maxHttpRequests" INTEGER NOT NULL DEFAULT 40,
  ADD COLUMN "pageTimeoutMs" INTEGER NOT NULL DEFAULT 8000,
  ADD COLUMN "maxTransientRetries" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "approvedSiteIds" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "approvedById" TEXT,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "startedAt" TIMESTAMP(3),
  ADD COLUMN "finishedAt" TIMESTAMP(3),
  ADD COLUMN "stopRequestedAt" TIMESTAMP(3),
  ADD COLUMN "approvalHash" TEXT;
CREATE UNIQUE INDEX "AdapterFactoryBatch_approvalHash_key" ON "AdapterFactoryBatch"("approvalHash");
ALTER TABLE "AdapterFactoryBatch" ADD CONSTRAINT "AdapterFactoryBatch_approvedById_fkey"
  FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AdapterFactoryBatchSite" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "ordinal" INTEGER NOT NULL,
  "status" "AdapterFactoryBatchSiteStatus" NOT NULL DEFAULT 'approved',
  "riskReview" JSONB NOT NULL,
  "result" JSONB,
  "enrichmentId" TEXT,
  "requestsUsed" INTEGER NOT NULL DEFAULT 0,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "actualCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterFactoryBatchSite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdapterFactoryBatchSite_batchId_siteId_key" ON "AdapterFactoryBatchSite"("batchId", "siteId");
CREATE INDEX "AdapterFactoryBatchSite_batchId_ordinal_idx" ON "AdapterFactoryBatchSite"("batchId", "ordinal");
CREATE INDEX "AdapterFactoryBatchSite_siteId_createdAt_idx" ON "AdapterFactoryBatchSite"("siteId");
ALTER TABLE "AdapterFactoryBatchSite" ADD CONSTRAINT "AdapterFactoryBatchSite_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "AdapterFactoryBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryBatchSite" ADD CONSTRAINT "AdapterFactoryBatchSite_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AdapterFactoryBatchEvent" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "actorId" TEXT,
  "eventType" TEXT NOT NULL,
  "payload" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterFactoryBatchEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AdapterFactoryBatchEvent_batchId_createdAt_idx" ON "AdapterFactoryBatchEvent"("batchId", "createdAt");
ALTER TABLE "AdapterFactoryBatchEvent" ADD CONSTRAINT "AdapterFactoryBatchEvent_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "AdapterFactoryBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdapterFactoryBatchEvent" ADD CONSTRAINT "AdapterFactoryBatchEvent_actorId_fkey"
  FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AnonymousSiteEnrichment"
  ADD COLUMN "requestCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "pagesAttempted" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "pagesSucceeded" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "durationMs" INTEGER NOT NULL DEFAULT 0;
