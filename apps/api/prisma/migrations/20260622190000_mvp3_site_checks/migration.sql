CREATE TYPE "SiteCheckStatus" AS ENUM ('queued', 'running', 'succeeded', 'failed', 'retrying', 'manual_review', 'cancelled');

CREATE TYPE "SiteCheckTrigger" AS ENUM ('manual', 'scheduled', 'error_signal');

CREATE TYPE "RepairRecommendation" AS ENUM ('none', 'fix_selector', 'change_step', 'manual_review', 'disable_site', 'retry_later');

ALTER TABLE "ErrorRecord"
ADD COLUMN "htmlFragment" TEXT,
ADD COLUMN "diagnosticClass" TEXT,
ADD COLUMN "repairRecommendation" "RepairRecommendation",
ADD COLUMN "repairRecommendationReason" TEXT,
ADD COLUMN "diagnosticsSource" TEXT,
ADD COLUMN "diagnosedAt" TIMESTAMP(3);

CREATE TABLE "SiteCheckRun" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "scenarioId" TEXT,
    "jobId" TEXT,
    "errorRecordId" TEXT,
    "trigger" "SiteCheckTrigger" NOT NULL DEFAULT 'manual',
    "status" "SiteCheckStatus" NOT NULL DEFAULT 'queued',
    "scheduledFor" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "stage" TEXT,
    "errorType" TEXT,
    "message" TEXT,
    "diagnosticClass" TEXT,
    "repairRecommendation" "RepairRecommendation",
    "repairRecommendationReason" TEXT,
    "diagnosticsSource" TEXT,
    "screenshotPath" TEXT,
    "tracePath" TEXT,
    "logPath" TEXT,
    "htmlFragment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteCheckRun_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SiteCheckRun_jobId_key" ON "SiteCheckRun"("jobId");
CREATE INDEX "SiteCheckRun_status_scheduledFor_idx" ON "SiteCheckRun"("status", "scheduledFor");
CREATE INDEX "SiteCheckRun_siteId_createdAt_idx" ON "SiteCheckRun"("siteId", "createdAt");

ALTER TABLE "SiteCheckRun"
ADD CONSTRAINT "SiteCheckRun_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SiteCheckRun"
ADD CONSTRAINT "SiteCheckRun_scenarioId_fkey"
FOREIGN KEY ("scenarioId") REFERENCES "SiteScenario"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SiteCheckRun"
ADD CONSTRAINT "SiteCheckRun_jobId_fkey"
FOREIGN KEY ("jobId") REFERENCES "Job"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SiteCheckRun"
ADD CONSTRAINT "SiteCheckRun_errorRecordId_fkey"
FOREIGN KEY ("errorRecordId") REFERENCES "ErrorRecord"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
