CREATE TYPE "PlatformDiscoveryApprovalStatus" AS ENUM ('APPROVED', 'EXPIRED', 'REVOKED', 'CONSUMED');
CREATE TYPE "PlatformDiscoveryRunStatus" AS ENUM ('APPROVED_NOT_STARTED', 'STARTING', 'CLEAN_LOGIN', 'AUTHENTICATED_INSPECTION', 'COMPLETED_USEFUL', 'COMPLETED_INSUFFICIENT', 'BLOCKED_SECURITY', 'HUMAN_REQUIRED', 'TIME_BUDGET_EXCEEDED', 'FAILED_RUNTIME');

CREATE TABLE "PlatformDiscoveryApproval" (
  "id" TEXT NOT NULL, "discoveryPlanId" TEXT NOT NULL, "planHash" TEXT NOT NULL,
  "approvedMode" "PlatformDiscoveryMode" NOT NULL, "approvedDomain" TEXT NOT NULL,
  "approvedUrls" JSONB NOT NULL, "accountReference" TEXT NOT NULL,
  "maxWallTimeSeconds" INTEGER NOT NULL, "maxCostUsd" DECIMAL(12,6) NOT NULL,
  "retries" INTEGER NOT NULL, "releaseSha" TEXT NOT NULL, "approvedBy" TEXT NOT NULL, "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL, "status" "PlatformDiscoveryApprovalStatus" NOT NULL DEFAULT 'APPROVED',
  "approvalHash" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformDiscoveryApproval_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformDiscoveryRun" (
  "id" TEXT NOT NULL, "planId" TEXT NOT NULL, "approvalId" TEXT NOT NULL, "siteId" TEXT NOT NULL,
  "accountReference" TEXT NOT NULL, "status" "PlatformDiscoveryRunStatus" NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
  "contextId" TEXT, "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "completedAt" TIMESTAMP(3),
  "wallTimeMs" INTEGER NOT NULL DEFAULT 0, "billableMs" INTEGER NOT NULL DEFAULT 0,
  "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0, "pagesVisited" INTEGER NOT NULL DEFAULT 0,
  "blockedMutationRequests" INTEGER NOT NULL DEFAULT 0, "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "artifactMetadata" JSONB NOT NULL DEFAULT '{}', "failureCategory" TEXT, "resultHash" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "PlatformDiscoveryRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlatformDiscoveryApproval_approvalHash_key" ON "PlatformDiscoveryApproval"("approvalHash");
CREATE INDEX "PlatformDiscoveryApproval_discoveryPlanId_status_expiresAt_idx" ON "PlatformDiscoveryApproval"("discoveryPlanId", "status", "expiresAt");
CREATE UNIQUE INDEX "PlatformDiscoveryRun_approvalId_key" ON "PlatformDiscoveryRun"("approvalId");
CREATE UNIQUE INDEX "PlatformDiscoveryRun_resultHash_key" ON "PlatformDiscoveryRun"("resultHash");
CREATE INDEX "PlatformDiscoveryRun_planId_createdAt_idx" ON "PlatformDiscoveryRun"("planId", "createdAt");
CREATE INDEX "PlatformDiscoveryRun_status_createdAt_idx" ON "PlatformDiscoveryRun"("status", "createdAt");
ALTER TABLE "PlatformDiscoveryApproval" ADD CONSTRAINT "PlatformDiscoveryApproval_plan_fkey" FOREIGN KEY ("discoveryPlanId") REFERENCES "PlatformDiscoveryPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryRun" ADD CONSTRAINT "PlatformDiscoveryRun_plan_fkey" FOREIGN KEY ("planId") REFERENCES "PlatformDiscoveryPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryRun" ADD CONSTRAINT "PlatformDiscoveryRun_approval_fkey" FOREIGN KEY ("approvalId") REFERENCES "PlatformDiscoveryApproval"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryRun" ADD CONSTRAINT "PlatformDiscoveryRun_site_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryRun" ADD CONSTRAINT "PlatformDiscoveryRun_account_fkey" FOREIGN KEY ("accountReference") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Approval is a signed one-shot declaration. Consumption is represented by
-- the immutable run relation, so no approval is ever edited or deleted.
CREATE OR REPLACE FUNCTION prevent_platform_discovery_approval_mutation()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'PlatformDiscoveryApproval rows are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER prevent_platform_discovery_approval_mutation_trigger
BEFORE UPDATE OR DELETE ON "PlatformDiscoveryApproval"
FOR EACH ROW EXECUTE FUNCTION prevent_platform_discovery_approval_mutation();
