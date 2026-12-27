CREATE TYPE "DiscoveryRunStatus" AS ENUM ('queued', 'running', 'completed', 'failed', 'cancelled');

CREATE TYPE "DiscoveryCandidateStatus" AS ENUM ('found', 'duplicate', 'excluded', 'technical_rejected', 'index_rejected', 'technical_passed', 'pending_ahrefs', 'ahrefs_checked', 'accepted', 'rejected', 'manual_review', 'intake_created');

CREATE TYPE "DiscoveryExclusionScope" AS ENUM ('global', 'project');

CREATE TABLE "DiscoveryRun" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "DiscoveryRunStatus" NOT NULL DEFAULT 'queued',
    "topics" TEXT[] NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'en',
    "region" TEXT,
    "targetUrl" TEXT NOT NULL,
    "anchor" TEXT,
    "description" TEXT,
    "sources" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "manualUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "generatedQueries" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "filters" JSONB,
    "limits" JSONB,
    "stats" JSONB,
    "dryRun" BOOLEAN NOT NULL DEFAULT true,
    "respectRobots" BOOLEAN NOT NULL DEFAULT true,
    "error" TEXT,
    "createdBy" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscoveryRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DiscoveryCandidate" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "normalizedUrl" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" "DiscoveryCandidateStatus" NOT NULL DEFAULT 'found',
    "stage" TEXT NOT NULL DEFAULT 'found',
    "engine" TEXT,
    "httpStatus" INTEGER,
    "fetchedUrl" TEXT,
    "title" TEXT,
    "technicalSignals" JSONB,
    "indexability" JSONB,
    "ahrefsMetrics" JSONB,
    "rejectionReason" TEXT,
    "siteIntakeCandidateId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscoveryCandidate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DiscoveryExclusion" (
    "id" TEXT NOT NULL,
    "scope" "DiscoveryExclusionScope" NOT NULL DEFAULT 'global',
    "projectId" TEXT,
    "domain" TEXT,
    "url" TEXT,
    "reason" TEXT NOT NULL,
    "sourceCandidateId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscoveryExclusion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AhrefsMetricCache" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'ahrefs',
    "domain" TEXT NOT NULL,
    "url" TEXT,
    "metrics" JSONB NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "rawResponseRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AhrefsMetricCache_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DiscoveryRun_status_createdAt_idx" ON "DiscoveryRun"("status", "createdAt");

CREATE INDEX "DiscoveryRun_createdBy_idx" ON "DiscoveryRun"("createdBy");

CREATE UNIQUE INDEX "DiscoveryCandidate_siteIntakeCandidateId_key" ON "DiscoveryCandidate"("siteIntakeCandidateId");

CREATE UNIQUE INDEX "DiscoveryCandidate_runId_normalizedUrl_key" ON "DiscoveryCandidate"("runId", "normalizedUrl");

CREATE INDEX "DiscoveryCandidate_runId_status_idx" ON "DiscoveryCandidate"("runId", "status");

CREATE INDEX "DiscoveryCandidate_domain_idx" ON "DiscoveryCandidate"("domain");

CREATE INDEX "DiscoveryExclusion_scope_projectId_idx" ON "DiscoveryExclusion"("scope", "projectId");

CREATE INDEX "DiscoveryExclusion_domain_idx" ON "DiscoveryExclusion"("domain");

CREATE INDEX "DiscoveryExclusion_url_idx" ON "DiscoveryExclusion"("url");

CREATE INDEX "DiscoveryExclusion_expiresAt_idx" ON "DiscoveryExclusion"("expiresAt");

CREATE INDEX "DiscoveryExclusion_createdBy_idx" ON "DiscoveryExclusion"("createdBy");

CREATE UNIQUE INDEX "AhrefsMetricCache_provider_domain_url_key" ON "AhrefsMetricCache"("provider", "domain", "url");

CREATE INDEX "AhrefsMetricCache_domain_idx" ON "AhrefsMetricCache"("domain");

CREATE INDEX "AhrefsMetricCache_expiresAt_idx" ON "AhrefsMetricCache"("expiresAt");

ALTER TABLE "DiscoveryRun" ADD CONSTRAINT "DiscoveryRun_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DiscoveryCandidate" ADD CONSTRAINT "DiscoveryCandidate_runId_fkey" FOREIGN KEY ("runId") REFERENCES "DiscoveryRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DiscoveryCandidate" ADD CONSTRAINT "DiscoveryCandidate_siteIntakeCandidateId_fkey" FOREIGN KEY ("siteIntakeCandidateId") REFERENCES "SiteIntakeCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DiscoveryExclusion" ADD CONSTRAINT "DiscoveryExclusion_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DiscoveryExclusion" ADD CONSTRAINT "DiscoveryExclusion_sourceCandidateId_fkey" FOREIGN KEY ("sourceCandidateId") REFERENCES "DiscoveryCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DiscoveryExclusion" ADD CONSTRAINT "DiscoveryExclusion_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
