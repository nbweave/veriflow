-- Phase 11B: additive network-policy statuses and immutable pilot metadata.
-- No observations, approvals, queue jobs, or cost events are created here.
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'COMPLETED_DEGRADED_STATIC';
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'BLOCKED_EXTERNAL_NAVIGATION';
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'BLOCKED_MUTATION';
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'CLIENT_RENDERED_FORM_REQUIRES_EXTERNAL_SCRIPT';
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'CAPTCHA_OR_BOT_WALL';
ALTER TYPE "AnonymousLoginFormObservationRunStatus" ADD VALUE IF NOT EXISTS 'ARTIFACT_INCOMPLETE';

CREATE TYPE "DiscoveryFactoryBatchStatus" AS ENUM (
  'PREPARED_NOT_APPROVED',
  'APPROVED',
  'STARTED',
  'COMPLETED',
  'BLOCKED',
  'CANCELLED'
);

CREATE TABLE "DiscoveryFactoryBatch" (
  "id" TEXT NOT NULL,
  "discoveryType" "PlatformDiscoveryType" NOT NULL,
  "candidateIds" JSONB NOT NULL,
  "candidateUrls" JSONB NOT NULL,
  "releaseSha" TEXT NOT NULL,
  "networkPolicyVersion" TEXT NOT NULL,
  "networkPolicyHash" TEXT NOT NULL,
  "extractorVersion" TEXT NOT NULL,
  "perSiteLimits" JSONB NOT NULL,
  "totalBudgetUsd" DECIMAL(12,6) NOT NULL,
  "concurrency" INTEGER NOT NULL,
  "retries" INTEGER NOT NULL DEFAULT 0,
  "status" "DiscoveryFactoryBatchStatus" NOT NULL DEFAULT 'PREPARED_NOT_APPROVED',
  "batchHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DiscoveryFactoryBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DiscoveryFactoryBatch_batchHash_key" ON "DiscoveryFactoryBatch"("batchHash");
CREATE INDEX "DiscoveryFactoryBatch_discoveryType_status_createdAt_idx" ON "DiscoveryFactoryBatch"("discoveryType", "status", "createdAt");
