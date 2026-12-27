-- CreateTable
CREATE TABLE "LearningWave" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "stage" INTEGER NOT NULL,
    "batchSize" INTEGER NOT NULL,
    "maxConcurrency" INTEGER NOT NULL DEFAULT 6,
    "targetUrl" TEXT NOT NULL,
    "anchor" TEXT,
    "description" TEXT,
    "config" JSONB,
    "counts" JSONB,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LearningWave_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ScenarioPattern" (
    "id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "placementType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'learning',
    "recipe" JSONB NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "successCount" INTEGER NOT NULL DEFAULT 0,
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "consecutiveFailureCount" INTEGER NOT NULL DEFAULT 0,
    "successfulDomains" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "failedDomains" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastErrorClass" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ScenarioPattern_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LearningAttempt" (
    "id" TEXT NOT NULL,
    "waveId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "patternId" TEXT,
    "domain" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "stage" INTEGER NOT NULL,
    "attemptNo" INTEGER NOT NULL DEFAULT 1,
    "jobId" TEXT,
    "targetUrl" TEXT NOT NULL,
    "anchor" TEXT,
    "placedUrl" TEXT,
    "aiDecision" JSONB,
    "recipe" JSONB,
    "diagnosticClass" TEXT,
    "reason" TEXT,
    "screenshotPath" TEXT,
    "tracePath" TEXT,
    "logPath" TEXT,
    "delayedVerificationAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LearningAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LearningWave_status_createdAt_idx" ON "LearningWave"("status", "createdAt");
CREATE UNIQUE INDEX "ScenarioPattern_fingerprint_placementType_key" ON "ScenarioPattern"("fingerprint", "placementType");
CREATE INDEX "ScenarioPattern_status_successCount_idx" ON "ScenarioPattern"("status", "successCount");
CREATE INDEX "LearningAttempt_status_delayedVerificationAt_idx" ON "LearningAttempt"("status", "delayedVerificationAt");
CREATE INDEX "LearningAttempt_candidateId_createdAt_idx" ON "LearningAttempt"("candidateId", "createdAt");
CREATE INDEX "LearningAttempt_waveId_status_idx" ON "LearningAttempt"("waveId", "status");
CREATE INDEX "LearningAttempt_jobId_idx" ON "LearningAttempt"("jobId");

ALTER TABLE "LearningAttempt" ADD CONSTRAINT "LearningAttempt_waveId_fkey" FOREIGN KEY ("waveId") REFERENCES "LearningWave"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LearningAttempt" ADD CONSTRAINT "LearningAttempt_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "SiteIntakeCandidate"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LearningAttempt" ADD CONSTRAINT "LearningAttempt_patternId_fkey" FOREIGN KEY ("patternId") REFERENCES "ScenarioPattern"("id") ON DELETE SET NULL ON UPDATE CASCADE;
