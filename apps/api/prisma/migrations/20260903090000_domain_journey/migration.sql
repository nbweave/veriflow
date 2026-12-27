CREATE TYPE "DomainJourneyStatus" AS ENUM (
  'DISCOVERY_REQUIRED',
  'RESEARCH_QUEUED',
  'CANDIDATE_READY',
  'EXECUTION_QUEUED',
  'VERIFIED_PUBLIC',
  'STOPPED'
);

CREATE TABLE "DomainJourney" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "targetLinkId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "status" "DomainJourneyStatus" NOT NULL DEFAULT 'DISCOVERY_REQUIRED',
  "candidateId" TEXT,
  "runId" TEXT,
  "failureCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DomainJourney_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DomainJourney_projectId_targetLinkId_siteId_key"
  ON "DomainJourney"("projectId", "targetLinkId", "siteId");
CREATE INDEX "DomainJourney_status_updatedAt_idx" ON "DomainJourney"("status", "updatedAt");
CREATE INDEX "DomainJourney_projectId_status_idx" ON "DomainJourney"("projectId", "status");
