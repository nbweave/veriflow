-- Phase 7C: additive immutable per-page L1 evidence. Existing observations
-- remain untouched; new page rows cascade only when their parent is removed.
CREATE TABLE "BrowserPageObservation" (
  "id" TEXT NOT NULL,
  "browserSiteObservationId" TEXT NOT NULL,
  "approvedUrl" TEXT NOT NULL,
  "finalUrl" TEXT,
  "sequence" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "httpStatus" INTEGER,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3) NOT NULL,
  "navigationMs" INTEGER NOT NULL DEFAULT 0,
  "hydrationMs" INTEGER NOT NULL DEFAULT 0,
  "extractionMs" INTEGER NOT NULL DEFAULT 0,
  "artifactMs" INTEGER NOT NULL DEFAULT 0,
  "cleanupMs" INTEGER NOT NULL DEFAULT 0,
  "forms" JSONB NOT NULL DEFAULT '[]',
  "semanticTargets" JSONB NOT NULL DEFAULT '[]',
  "typedEvidence" JSONB NOT NULL DEFAULT '[]',
  "evidenceHash" TEXT NOT NULL,
  "captchaMarkers" JSONB NOT NULL DEFAULT '[]',
  "botWallMarkers" JSONB NOT NULL DEFAULT '[]',
  "humanGateMarkers" JSONB NOT NULL DEFAULT '[]',
  "externalRequests" INTEGER NOT NULL DEFAULT 0,
  "blockedRequests" INTEGER NOT NULL DEFAULT 0,
  "screenshotPath" TEXT,
  "screenshotSizeBytes" INTEGER,
  "screenshotChecksum" TEXT,
  "tracePath" TEXT,
  "failureCategory" TEXT,
  "failureDetail" TEXT,
  "pageContentHash" TEXT NOT NULL,
  "sanitizationVersion" TEXT NOT NULL,
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  "artifactIncomplete" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "BrowserPageObservation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BrowserPageObservation_browserSiteObservationId_fkey" FOREIGN KEY ("browserSiteObservationId") REFERENCES "BrowserSiteObservation"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BrowserPageObservation_observation_sequence_key" ON "BrowserPageObservation"("browserSiteObservationId", "sequence");
CREATE UNIQUE INDEX "BrowserPageObservation_observation_approvedUrl_key" ON "BrowserPageObservation"("browserSiteObservationId", "approvedUrl");
CREATE INDEX "BrowserPageObservation_observation_completedAt_idx" ON "BrowserPageObservation"("browserSiteObservationId", "completedAt");
