-- Phase 10A: contract-completion discovery metadata only. These tables do not
-- reference PlatformRun/Job and cannot initiate browser or queue work.
CREATE TYPE "PlatformContractCompletionStatus" AS ENUM (
  'MISSING_LOGIN_EVIDENCE',
  'MISSING_PLACEMENT_SURFACE',
  'MISSING_PLACEMENT_ASSERTION',
  'MISSING_PUBLIC_VERIFICATION',
  'DISCOVERY_READY',
  'DISCOVERY_IN_PROGRESS',
  'DISCOVERY_NEEDS_REVIEW',
  'CONTRACT_COMPLETION_READY',
  'HUMAN_REQUIRED',
  'BLOCKED_POLICY'
);

CREATE TYPE "PlatformDiscoveryMode" AS ENUM (
  'authenticated_read_only',
  'unauthenticated_verification'
);

CREATE TYPE "PlatformPlacementSurface" AS ENUM (
  'PROFILE_BIO',
  'WEBSITE_FIELD',
  'SOCIAL_LINK',
  'PUBLIC_NOTE',
  'DIRECTORY_LISTING',
  'FORUM_PROFILE',
  'PORTFOLIO_ITEM',
  'BUSINESS_PROFILE',
  'NO_SUPPORTED_SURFACE'
);

CREATE TYPE "PlatformDiscoveryPlanStatus" AS ENUM (
  'DISCOVERY_PREPARED_NOT_APPROVED',
  'DISCOVERY_APPROVED',
  'CANCELLED'
);

CREATE TABLE "PlatformContractCompletion" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "sourceAdapterId" TEXT,
  "sourceAdapterVersionId" TEXT,
  "sourceBindingId" TEXT,
  "missingComponents" JSONB NOT NULL DEFAULT '[]',
  "discoveryMode" "PlatformDiscoveryMode",
  "placementSurface" "PlatformPlacementSurface",
  "policyAllowed" BOOLEAN NOT NULL DEFAULT false,
  "status" "PlatformContractCompletionStatus" NOT NULL DEFAULT 'MISSING_LOGIN_EVIDENCE',
  "estimatedDiscoveryCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0.01,
  "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "proposedActions" JSONB NOT NULL DEFAULT '[]',
  "proposedAssertions" JSONB NOT NULL DEFAULT '[]',
  "publicVerificationCandidate" JSONB,
  "operatorDecision" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PlatformContractCompletion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlatformContractCompletionEvidence" (
  "id" TEXT NOT NULL,
  "completionId" TEXT NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "sourceType" TEXT NOT NULL,
  "sourceUrl" TEXT,
  "kind" TEXT NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "observedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformContractCompletionEvidence_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlatformDiscoveryPlan" (
  "id" TEXT NOT NULL,
  "completionId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "siteAccountCredentialId" TEXT,
  "sourceAdapterId" TEXT,
  "sourceAdapterVersionId" TEXT,
  "mode" "PlatformDiscoveryMode" NOT NULL,
  "status" "PlatformDiscoveryPlanStatus" NOT NULL DEFAULT 'DISCOVERY_PREPARED_NOT_APPROVED',
  "approvedUrls" JSONB NOT NULL,
  "guardrails" JSONB NOT NULL,
  "missingComponents" JSONB NOT NULL,
  "maxWallTimeSeconds" INTEGER NOT NULL DEFAULT 60,
  "maxCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0.01,
  "maxRetries" INTEGER NOT NULL DEFAULT 0,
  "maxAccounts" INTEGER NOT NULL DEFAULT 1,
  "planHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformDiscoveryPlan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PlatformContractCompletion_siteId_key" ON "PlatformContractCompletion"("siteId");
CREATE INDEX "PlatformContractCompletion_status_updatedAt_idx" ON "PlatformContractCompletion"("status", "updatedAt");
CREATE INDEX "PlatformContractCompletion_policyAllowed_status_idx" ON "PlatformContractCompletion"("policyAllowed", "status");
CREATE UNIQUE INDEX "PlatformContractCompletionEvidence_completionId_evidenceHash_key" ON "PlatformContractCompletionEvidence"("completionId", "evidenceHash");
CREATE INDEX "PlatformContractCompletionEvidence_completionId_createdAt_idx" ON "PlatformContractCompletionEvidence"("completionId", "createdAt");
CREATE UNIQUE INDEX "PlatformDiscoveryPlan_planHash_key" ON "PlatformDiscoveryPlan"("planHash");
CREATE INDEX "PlatformDiscoveryPlan_siteId_createdAt_idx" ON "PlatformDiscoveryPlan"("siteId", "createdAt");
CREATE INDEX "PlatformDiscoveryPlan_completionId_createdAt_idx" ON "PlatformDiscoveryPlan"("completionId", "createdAt");
CREATE INDEX "PlatformDiscoveryPlan_status_createdAt_idx" ON "PlatformDiscoveryPlan"("status", "createdAt");

ALTER TABLE "PlatformContractCompletion"
  ADD CONSTRAINT "PlatformContractCompletion_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformContractCompletionEvidence"
  ADD CONSTRAINT "PlatformContractCompletionEvidence_completionId_fkey"
  FOREIGN KEY ("completionId") REFERENCES "PlatformContractCompletion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryPlan"
  ADD CONSTRAINT "PlatformDiscoveryPlan_completionId_fkey"
  FOREIGN KEY ("completionId") REFERENCES "PlatformContractCompletion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryPlan"
  ADD CONSTRAINT "PlatformDiscoveryPlan_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryPlan"
  ADD CONSTRAINT "PlatformDiscoveryPlan_siteAccountCredentialId_fkey"
  FOREIGN KEY ("siteAccountCredentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Prepared discovery plans are immutable declarations. A later approval must
-- create a separate record instead of mutating the plan that was reviewed.
CREATE FUNCTION "prevent_platform_discovery_plan_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'PlatformDiscoveryPlan is immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PlatformDiscoveryPlan_immutable"
  BEFORE UPDATE OR DELETE ON "PlatformDiscoveryPlan"
  FOR EACH ROW EXECUTE FUNCTION "prevent_platform_discovery_plan_mutation"();
