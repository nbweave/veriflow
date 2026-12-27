-- Add bounded extraction telemetry without altering historical observations.
ALTER TABLE "BrowserPageObservation"
  ADD COLUMN "completedStages" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "timedOutStage" TEXT,
  ADD COLUMN "partialEvidenceAvailable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "partialEvidenceCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "extractionDisposition" TEXT NOT NULL DEFAULT 'pending';

CREATE TABLE "BrowserPageEvidenceCheckpoint" (
  "id" TEXT NOT NULL,
  "browserPageObservationId" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3) NOT NULL,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "extractedCount" INTEGER NOT NULL DEFAULT 0,
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  "timeout" BOOLEAN NOT NULL DEFAULT false,
  "sanitizedFailure" TEXT,
  "evidenceHash" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BrowserPageEvidenceCheckpoint_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BrowserPageEvidenceCheckpoint_browserPageObservationId_fkey"
    FOREIGN KEY ("browserPageObservationId") REFERENCES "BrowserPageObservation"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BrowserPageEvidenceCheckpoint_browserPageObservationId_stage_key"
  ON "BrowserPageEvidenceCheckpoint"("browserPageObservationId", "stage");
CREATE INDEX "BrowserPageEvidenceCheckpoint_browserPageObservationId_createdAt_idx"
  ON "BrowserPageEvidenceCheckpoint"("browserPageObservationId", "createdAt");
