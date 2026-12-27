ALTER TYPE "ProjectStatus" ADD VALUE IF NOT EXISTS 'planning' BEFORE 'queued';
ALTER TYPE "ProjectStatus" ADD VALUE IF NOT EXISTS 'awaiting_approval' BEFORE 'queued';
ALTER TYPE "ProjectRunStatus" ADD VALUE IF NOT EXISTS 'planning' BEFORE 'queued';
ALTER TYPE "ProjectRunStatus" ADD VALUE IF NOT EXISTS 'awaiting_approval' BEFORE 'queued';

CREATE TYPE "ProjectPlacementWorkflow" AS ENUM ('direct', 'forum_approval');
CREATE TYPE "CrowdPlanRunStatus" AS ENUM ('collecting', 'awaiting_approval', 'completed', 'cancelled', 'manual_review');
CREATE TYPE "CrowdPlacementPlanStatus" AS ENUM ('collecting', 'drafted', 'awaiting_approval', 'approved', 'rejected', 'changes_requested', 'expired', 'revoked', 'cancelled', 'manual_review');
CREATE TYPE "CrowdOpportunityAction" AS ENUM ('reply_existing', 'create_topic', 'skip', 'manual_review');
CREATE TYPE "CrowdOpportunityStatus" AS ENUM ('candidate', 'eligible', 'rejected', 'selected', 'stale');
CREATE TYPE "ForumApprovalDecision" AS ENUM ('approved', 'rejected', 'changes_requested');
CREATE TYPE "CrowdVerificationStatus" AS ENUM ('pending_moderation', 'public', 'missing', 'removed', 'manual_review');

ALTER TABLE "Project"
ADD COLUMN "placementWorkflow" "ProjectPlacementWorkflow" NOT NULL DEFAULT 'direct';

CREATE TABLE "CrowdPlanRun" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "projectRunId" TEXT NOT NULL,
    "createdById" TEXT,
    "status" "CrowdPlanRunStatus" NOT NULL DEFAULT 'collecting',
    "parameters" JSONB,
    "counters" JSONB,
    "cost" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrowdPlanRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CrowdPlacementPlan" (
    "id" TEXT NOT NULL,
    "planRunId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "projectRunId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "targetLinkId" TEXT NOT NULL,
    "seedUrl" TEXT,
    "status" "CrowdPlacementPlanStatus" NOT NULL DEFAULT 'collecting',
    "statusReason" TEXT,
    "selectedOpportunityId" TEXT,
    "selectedDraftRevisionId" TEXT,
    "activeApprovalId" TEXT,
    "policyVersion" TEXT NOT NULL DEFAULT 'crowd-shadow-v1',
    "riskFlags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrowdPlacementPlan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CrowdOpportunity" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "sourceDiscoveryCandidateId" TEXT,
    "canonicalUrl" TEXT NOT NULL,
    "contextType" TEXT NOT NULL,
    "engine" TEXT,
    "recommendedAction" "CrowdOpportunityAction" NOT NULL,
    "status" "CrowdOpportunityStatus" NOT NULL DEFAULT 'candidate',
    "relevanceScore" DOUBLE PRECISION,
    "confidence" DOUBLE PRECISION,
    "reasonCodes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "contextHash" TEXT NOT NULL,
    "termsPolicyHash" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrowdOpportunity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CrowdOpportunityObservation" (
    "id" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "title" TEXT,
    "contextExcerpt" TEXT,
    "language" TEXT,
    "activityAt" TIMESTAMP(3),
    "formAvailable" BOOLEAN NOT NULL,
    "isLocked" BOOLEAN NOT NULL,
    "moderationState" TEXT,
    "evidence" JSONB,
    "contextHash" TEXT NOT NULL,
    "analyzerVersion" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrowdOpportunityObservation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ForumDraftRevision" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "action" "CrowdOpportunityAction" NOT NULL,
    "title" TEXT,
    "body" TEXT NOT NULL,
    "targetUrl" TEXT NOT NULL,
    "disclosure" TEXT,
    "identityRef" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "contextHash" TEXT NOT NULL,
    "generatorVersion" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "evaluation" JSONB NOT NULL,
    "cost" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ForumDraftRevision_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ForumApproval" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "draftRevisionId" TEXT NOT NULL,
    "decision" "ForumApprovalDecision" NOT NULL,
    "operatorId" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "scenarioId" TEXT,
    "scenarioVersion" INTEGER,
    "permissionEvidenceId" TEXT,
    "termsPolicyHash" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revocationReason" TEXT,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ForumApproval_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CrowdVerificationCheck" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "status" "CrowdVerificationStatus" NOT NULL,
    "permalink" TEXT,
    "externalPostId" TEXT,
    "expectedTargetUrl" TEXT NOT NULL,
    "expectedLinkFound" BOOLEAN NOT NULL DEFAULT false,
    "evidence" JSONB,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrowdVerificationCheck_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CrowdPlanRun_projectId_status_createdAt_idx" ON "CrowdPlanRun"("projectId", "status", "createdAt");
CREATE INDEX "CrowdPlanRun_projectRunId_idx" ON "CrowdPlanRun"("projectRunId");
CREATE INDEX "CrowdPlanRun_createdById_idx" ON "CrowdPlanRun"("createdById");

CREATE UNIQUE INDEX "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" ON "CrowdPlacementPlan"("projectRunId", "targetLinkId", "siteId");
CREATE INDEX "CrowdPlacementPlan_planRunId_status_idx" ON "CrowdPlacementPlan"("planRunId", "status");
CREATE INDEX "CrowdPlacementPlan_projectId_status_createdAt_idx" ON "CrowdPlacementPlan"("projectId", "status", "createdAt");
CREATE INDEX "CrowdPlacementPlan_siteId_idx" ON "CrowdPlacementPlan"("siteId");
CREATE INDEX "CrowdPlacementPlan_selectedOpportunityId_idx" ON "CrowdPlacementPlan"("selectedOpportunityId");
CREATE INDEX "CrowdPlacementPlan_selectedDraftRevisionId_idx" ON "CrowdPlacementPlan"("selectedDraftRevisionId");
CREATE UNIQUE INDEX "CrowdPlacementPlan_activeApprovalId_key" ON "CrowdPlacementPlan"("activeApprovalId");

CREATE UNIQUE INDEX "CrowdOpportunity_planId_canonicalUrl_contextHash_key" ON "CrowdOpportunity"("planId", "canonicalUrl", "contextHash");
CREATE INDEX "CrowdOpportunity_planId_status_idx" ON "CrowdOpportunity"("planId", "status");
CREATE INDEX "CrowdOpportunity_sourceDiscoveryCandidateId_idx" ON "CrowdOpportunity"("sourceDiscoveryCandidateId");

CREATE INDEX "CrowdOpportunityObservation_opportunityId_observedAt_idx" ON "CrowdOpportunityObservation"("opportunityId", "observedAt");
CREATE INDEX "CrowdOpportunityObservation_contextHash_idx" ON "CrowdOpportunityObservation"("contextHash");

CREATE UNIQUE INDEX "ForumDraftRevision_planId_revision_key" ON "ForumDraftRevision"("planId", "revision");
CREATE INDEX "ForumDraftRevision_opportunityId_idx" ON "ForumDraftRevision"("opportunityId");
CREATE INDEX "ForumDraftRevision_contentHash_idx" ON "ForumDraftRevision"("contentHash");
CREATE INDEX "ForumDraftRevision_createdById_idx" ON "ForumDraftRevision"("createdById");

CREATE UNIQUE INDEX "ForumApproval_idempotencyKey_key" ON "ForumApproval"("idempotencyKey");
CREATE INDEX "ForumApproval_planId_decision_revokedAt_idx" ON "ForumApproval"("planId", "decision", "revokedAt");
CREATE INDEX "ForumApproval_opportunityId_idx" ON "ForumApproval"("opportunityId");
CREATE INDEX "ForumApproval_draftRevisionId_idx" ON "ForumApproval"("draftRevisionId");
CREATE INDEX "ForumApproval_operatorId_idx" ON "ForumApproval"("operatorId");
CREATE INDEX "ForumApproval_scenarioId_idx" ON "ForumApproval"("scenarioId");
CREATE INDEX "ForumApproval_permissionEvidenceId_idx" ON "ForumApproval"("permissionEvidenceId");

CREATE INDEX "CrowdVerificationCheck_planId_checkedAt_idx" ON "CrowdVerificationCheck"("planId", "checkedAt");
CREATE INDEX "CrowdVerificationCheck_status_checkedAt_idx" ON "CrowdVerificationCheck"("status", "checkedAt");

ALTER TABLE "CrowdPlanRun" ADD CONSTRAINT "CrowdPlanRun_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdPlanRun" ADD CONSTRAINT "CrowdPlanRun_projectRunId_fkey" FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdPlanRun" ADD CONSTRAINT "CrowdPlanRun_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_planRunId_fkey" FOREIGN KEY ("planRunId") REFERENCES "CrowdPlanRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_projectRunId_fkey" FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_targetLinkId_fkey" FOREIGN KEY ("targetLinkId") REFERENCES "TargetLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CrowdOpportunity" ADD CONSTRAINT "CrowdOpportunity_planId_fkey" FOREIGN KEY ("planId") REFERENCES "CrowdPlacementPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrowdOpportunity" ADD CONSTRAINT "CrowdOpportunity_sourceDiscoveryCandidateId_fkey" FOREIGN KEY ("sourceDiscoveryCandidateId") REFERENCES "DiscoveryCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrowdOpportunityObservation" ADD CONSTRAINT "CrowdOpportunityObservation_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "CrowdOpportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ForumDraftRevision" ADD CONSTRAINT "ForumDraftRevision_planId_fkey" FOREIGN KEY ("planId") REFERENCES "CrowdPlacementPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ForumDraftRevision" ADD CONSTRAINT "ForumDraftRevision_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "CrowdOpportunity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForumDraftRevision" ADD CONSTRAINT "ForumDraftRevision_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_planId_fkey" FOREIGN KEY ("planId") REFERENCES "CrowdPlacementPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "CrowdOpportunity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_draftRevisionId_fkey" FOREIGN KEY ("draftRevisionId") REFERENCES "ForumDraftRevision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_scenarioId_fkey" FOREIGN KEY ("scenarioId") REFERENCES "SiteScenario"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForumApproval" ADD CONSTRAINT "ForumApproval_permissionEvidenceId_fkey" FOREIGN KEY ("permissionEvidenceId") REFERENCES "SitePermissionEvidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CrowdVerificationCheck" ADD CONSTRAINT "CrowdVerificationCheck_planId_fkey" FOREIGN KEY ("planId") REFERENCES "CrowdPlacementPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_selectedOpportunityId_fkey" FOREIGN KEY ("selectedOpportunityId") REFERENCES "CrowdOpportunity"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_selectedDraftRevisionId_fkey" FOREIGN KEY ("selectedDraftRevisionId") REFERENCES "ForumDraftRevision"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrowdPlacementPlan" ADD CONSTRAINT "CrowdPlacementPlan_activeApprovalId_fkey" FOREIGN KEY ("activeApprovalId") REFERENCES "ForumApproval"("id") ON DELETE SET NULL ON UPDATE CASCADE;
