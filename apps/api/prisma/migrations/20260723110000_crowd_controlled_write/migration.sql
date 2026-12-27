ALTER TYPE "JobPurpose" ADD VALUE IF NOT EXISTS 'crowd_forum_placement';

ALTER TYPE "CrowdPlanRunStatus" ADD VALUE IF NOT EXISTS 'queued';
ALTER TYPE "CrowdPlanRunStatus" ADD VALUE IF NOT EXISTS 'running';
ALTER TYPE "CrowdPlanRunStatus" ADD VALUE IF NOT EXISTS 'pending_moderation';

ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'queue_pending';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'queued';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'running';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'pending_moderation';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'verified';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'failed';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'adapter_repair';
ALTER TYPE "CrowdPlacementPlanStatus" ADD VALUE IF NOT EXISTS 'removed';

ALTER TABLE "CrowdPlacementPlan"
  ADD COLUMN "queuedAt" TIMESTAMP(3),
  ADD COLUMN "submittedAt" TIMESTAMP(3),
  ADD COLUMN "nextVerificationAt" TIMESTAMP(3),
  ADD COLUMN "moderationDeadlineAt" TIMESTAMP(3),
  ADD COLUMN "publicVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "verificationAttempt" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "CrowdDispatchOutbox"
  ADD COLUMN "jobId" TEXT,
  ADD COLUMN "queueDeliveredAt" TIMESTAMP(3),
  ADD COLUMN "mutationStartedAt" TIMESTAMP(3),
  ADD COLUMN "mutationAttempt" INTEGER,
  ADD COLUMN "reconcileRequiredAt" TIMESTAMP(3);

ALTER TABLE "CrowdVerificationCheck"
  ADD COLUMN "jobId" TEXT,
  ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reason" TEXT;

CREATE UNIQUE INDEX "CrowdDispatchOutbox_jobId_key" ON "CrowdDispatchOutbox"("jobId");
CREATE INDEX "CrowdPlacementPlan_status_nextVerificationAt_idx"
  ON "CrowdPlacementPlan"("status", "nextVerificationAt");
CREATE INDEX "CrowdVerificationCheck_jobId_checkedAt_idx"
  ON "CrowdVerificationCheck"("jobId", "checkedAt");

ALTER TABLE "CrowdDispatchOutbox"
  ADD CONSTRAINT "CrowdDispatchOutbox_jobId_fkey"
  FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CrowdVerificationCheck"
  ADD CONSTRAINT "CrowdVerificationCheck_jobId_fkey"
  FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE SET NULL ON UPDATE CASCADE;
