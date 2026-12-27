-- Project runs preserve every scheduling attempt independently. Existing jobs
-- deliberately remain unassigned so this migration is safe for populated
-- installations and does not invent historical run boundaries.
CREATE TYPE "ProjectRunStatus" AS ENUM (
  'queued',
  'running',
  'paused',
  'stopped',
  'completed',
  'manual_review',
  'insufficient_sites'
);

CREATE TYPE "ProjectRunSelectionOutcome" AS ENUM ('selected', 'rejected');

CREATE TABLE "ProjectRun" (
  "id" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "status" "ProjectRunStatus" NOT NULL DEFAULT 'queued',
  "startedById" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "pausedAt" TIMESTAMP(3),
  "stoppedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "ProjectRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProjectRunSelectionDecision" (
  "id" TEXT NOT NULL,
  "projectRunId" TEXT NOT NULL,
  "siteId" TEXT,
  "outcome" "ProjectRunSelectionOutcome" NOT NULL,
  "reason" TEXT,
  "details" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ProjectRunSelectionDecision_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Job" ADD COLUMN "projectRunId" TEXT;

DROP INDEX "Job_projectId_siteId_key";

CREATE UNIQUE INDEX "ProjectRun_projectId_sequence_key" ON "ProjectRun"("projectId", "sequence");
CREATE INDEX "ProjectRun_projectId_status_idx" ON "ProjectRun"("projectId", "status");
CREATE INDEX "ProjectRun_startedById_idx" ON "ProjectRun"("startedById");

CREATE UNIQUE INDEX "ProjectRunSelectionDecision_projectRunId_siteId_key"
  ON "ProjectRunSelectionDecision"("projectRunId", "siteId");
CREATE INDEX "ProjectRunSelectionDecision_projectRunId_outcome_idx"
  ON "ProjectRunSelectionDecision"("projectRunId", "outcome");
CREATE INDEX "ProjectRunSelectionDecision_siteId_idx"
  ON "ProjectRunSelectionDecision"("siteId");

CREATE UNIQUE INDEX "Job_projectRunId_siteId_key" ON "Job"("projectRunId", "siteId");
CREATE UNIQUE INDEX "Job_legacy_projectId_siteId_key"
  ON "Job"("projectId", "siteId") WHERE "projectRunId" IS NULL;
CREATE INDEX "Job_projectId_siteId_idx" ON "Job"("projectId", "siteId");
CREATE INDEX "Job_projectRunId_status_idx" ON "Job"("projectRunId", "status");

ALTER TABLE "ProjectRun"
  ADD CONSTRAINT "ProjectRun_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ProjectRun"
  ADD CONSTRAINT "ProjectRun_startedById_fkey"
  FOREIGN KEY ("startedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ProjectRunSelectionDecision"
  ADD CONSTRAINT "ProjectRunSelectionDecision_projectRunId_fkey"
  FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ProjectRunSelectionDecision"
  ADD CONSTRAINT "ProjectRunSelectionDecision_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Job"
  ADD CONSTRAINT "Job_projectRunId_fkey"
  FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
