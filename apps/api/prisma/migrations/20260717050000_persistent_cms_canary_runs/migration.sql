-- Persist the exact rollout snapshot and each credential's terminal outcome.
-- Advancing a run claims a bounded tranche before any job is enqueued, so
-- retries and concurrent operators cannot queue the same site twice.
CREATE TABLE "CmsCanaryRun" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'planned',
    "idempotencyKeyHash" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "selectionDigest" TEXT NOT NULL,
    "targetUrl" TEXT NOT NULL,
    "anchor" TEXT,
    "description" TEXT,
    "timeoutSeconds" INTEGER NOT NULL DEFAULT 120,
    "requestedLimit" INTEGER NOT NULL,
    "targetUsableCount" INTEGER NOT NULL DEFAULT 500,
    "baselineUsableCount" INTEGER NOT NULL DEFAULT 0,
    "selectedCount" INTEGER NOT NULL,
    "maxInFlight" INTEGER NOT NULL DEFAULT 10,
    "waveSizes" INTEGER[] NOT NULL DEFAULT ARRAY[10, 25, 50]::INTEGER[],
    "currentWaveNo" INTEGER NOT NULL DEFAULT 0,
    "stopLoss" JSONB NOT NULL,
    "blockedSummary" JSONB NOT NULL,
    "autoAdvance" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "stopReason" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "externalWriteConfirmedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CmsCanaryRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CmsCanaryRunItem" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "waveNo" INTEGER,
    "siteId" TEXT NOT NULL,
    "sitePublishingCredentialId" TEXT NOT NULL,
    "sitePermissionEvidenceId" TEXT NOT NULL,
    "jobId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'planned',
    "reason" TEXT,
    "diagnosticClass" TEXT,
    "queuedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CmsCanaryRunItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CmsCanaryRun_createdByUserId_idempotencyKeyHash_key" ON "CmsCanaryRun"("createdByUserId", "idempotencyKeyHash");
CREATE INDEX "CmsCanaryRun_status_createdAt_idx" ON "CmsCanaryRun"("status", "createdAt");
CREATE UNIQUE INDEX "CmsCanaryRunItem_jobId_key" ON "CmsCanaryRunItem"("jobId");
CREATE UNIQUE INDEX "CmsCanaryRunItem_runId_ordinal_key" ON "CmsCanaryRunItem"("runId", "ordinal");
CREATE UNIQUE INDEX "CmsCanaryRunItem_runId_siteId_key" ON "CmsCanaryRunItem"("runId", "siteId");
CREATE UNIQUE INDEX "CmsCanaryRunItem_runId_sitePublishingCredentialId_key" ON "CmsCanaryRunItem"("runId", "sitePublishingCredentialId");
CREATE INDEX "CmsCanaryRunItem_runId_state_ordinal_idx" ON "CmsCanaryRunItem"("runId", "state", "ordinal");
CREATE INDEX "CmsCanaryRunItem_runId_waveNo_state_idx" ON "CmsCanaryRunItem"("runId", "waveNo", "state");

ALTER TABLE "CmsCanaryRun" ADD CONSTRAINT "CmsCanaryRun_createdByUserId_fkey"
FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CmsCanaryRunItem" ADD CONSTRAINT "CmsCanaryRunItem_runId_fkey"
FOREIGN KEY ("runId") REFERENCES "CmsCanaryRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CmsCanaryRunItem" ADD CONSTRAINT "CmsCanaryRunItem_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CmsCanaryRunItem" ADD CONSTRAINT "CmsCanaryRunItem_sitePublishingCredentialId_fkey"
FOREIGN KEY ("sitePublishingCredentialId") REFERENCES "SitePublishingCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CmsCanaryRunItem" ADD CONSTRAINT "CmsCanaryRunItem_sitePermissionEvidenceId_fkey"
FOREIGN KEY ("sitePermissionEvidenceId") REFERENCES "SitePermissionEvidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CmsCanaryRunItem" ADD CONSTRAINT "CmsCanaryRunItem_jobId_fkey"
FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE SET NULL ON UPDATE CASCADE;
