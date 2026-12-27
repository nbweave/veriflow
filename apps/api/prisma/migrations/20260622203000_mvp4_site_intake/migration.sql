CREATE TYPE "SiteIntakeCandidateStatus" AS ENUM ('added', 'duplicate', 'invalid', 'testing', 'passed', 'failed', 'manual_review', 'promoted');

CREATE TYPE "SiteIntakeTestStatus" AS ENUM ('not_started', 'queued', 'running', 'passed', 'failed', 'manual_review');

CREATE TABLE "SiteIntakeBatch" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "targetUrl" TEXT NOT NULL,
    "anchor" TEXT,
    "description" TEXT,
    "requestedTests" INTEGER NOT NULL DEFAULT 10,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteIntakeBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SiteIntakeCandidate" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "siteId" TEXT,
    "scenarioId" TEXT,
    "url" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "status" "SiteIntakeCandidateStatus" NOT NULL DEFAULT 'added',
    "testStatus" "SiteIntakeTestStatus" NOT NULL DEFAULT 'not_started',
    "analysis" JSONB,
    "draftSchema" JSONB,
    "reason" TEXT,
    "requestedTests" INTEGER NOT NULL DEFAULT 10,
    "queuedTests" INTEGER NOT NULL DEFAULT 0,
    "passedTests" INTEGER NOT NULL DEFAULT 0,
    "failedTests" INTEGER NOT NULL DEFAULT 0,
    "manualReviewTests" INTEGER NOT NULL DEFAULT 0,
    "jobIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteIntakeCandidate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SiteIntakeCandidate_batchId_domain_key" ON "SiteIntakeCandidate"("batchId", "domain");

CREATE INDEX "SiteIntakeCandidate_status_testStatus_idx" ON "SiteIntakeCandidate"("status", "testStatus");

CREATE INDEX "SiteIntakeCandidate_siteId_idx" ON "SiteIntakeCandidate"("siteId");

ALTER TABLE "SiteIntakeCandidate" ADD CONSTRAINT "SiteIntakeCandidate_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SiteIntakeBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SiteIntakeCandidate" ADD CONSTRAINT "SiteIntakeCandidate_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SiteIntakeCandidate" ADD CONSTRAINT "SiteIntakeCandidate_scenarioId_fkey" FOREIGN KEY ("scenarioId") REFERENCES "SiteScenario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
