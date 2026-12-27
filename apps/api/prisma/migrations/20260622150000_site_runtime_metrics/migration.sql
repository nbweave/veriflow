CREATE TABLE "SiteMetrics" (
    "siteId" TEXT NOT NULL,
    "totalRuns" INTEGER NOT NULL DEFAULT 0,
    "successfulRuns" INTEGER NOT NULL DEFAULT 0,
    "failedRuns" INTEGER NOT NULL DEFAULT 0,
    "retryableFailures" INTEGER NOT NULL DEFAULT 0,
    "manualReviewFailures" INTEGER NOT NULL DEFAULT 0,
    "averageDurationMs" INTEGER,
    "lastDurationMs" INTEGER,
    "fastestDurationMs" INTEGER,
    "slowestDurationMs" INTEGER,
    "lastOutcome" TEXT,
    "lastErrorStage" TEXT,
    "lastErrorType" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteMetrics_pkey" PRIMARY KEY ("siteId")
);

ALTER TABLE "SiteMetrics"
ADD CONSTRAINT "SiteMetrics_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
