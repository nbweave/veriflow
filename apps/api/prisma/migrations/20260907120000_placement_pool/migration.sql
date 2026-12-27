CREATE TABLE "PlacementPool" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "projectId" TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE,
  "idempotencyKey" TEXT NOT NULL UNIQUE,
  "requestHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "config" JSONB NOT NULL,
  "candidates" JSONB NOT NULL,
  "examined" JSONB NOT NULL,
  "pendingPlan" JSONB,
  "successCount" INTEGER NOT NULL DEFAULT 0,
  "allocatedUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "lastReason" TEXT,
  "leaseToken" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deadlineAt" TIMESTAMP(3) NOT NULL,
  "startedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlacementPool_status_check" CHECK ("status" IN ('RUNNING','PAUSED','STOPPED','COMPLETED','EXHAUSTED','NEEDS_INPUT')),
  CONSTRAINT "PlacementPool_counts_check" CHECK ("successCount" >= 0 AND "allocatedUsd" >= 0)
);
CREATE INDEX "PlacementPool_status_nextRunAt_idx" ON "PlacementPool"("status", "nextRunAt");
CREATE INDEX "PlacementPool_projectId_createdAt_idx" ON "PlacementPool"("projectId", "createdAt");
CREATE UNIQUE INDEX "PlacementPool_one_owner" ON "PlacementPool"("projectId") WHERE "status" IN ('RUNNING','PAUSED','NEEDS_INPUT');
ALTER TABLE "ProjectRun" ADD COLUMN "placementPoolId" TEXT;
ALTER TABLE "ProjectRun" ADD CONSTRAINT "ProjectRun_placementPoolId_fkey" FOREIGN KEY ("placementPoolId") REFERENCES "PlacementPool"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ProjectRun_placementPoolId_idx" ON "ProjectRun"("placementPoolId");
