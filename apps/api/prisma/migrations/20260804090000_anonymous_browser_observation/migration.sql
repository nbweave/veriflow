-- Phase 6A: additive, L1 anonymous browser observations only.
-- No legacy run, account, credential, adapter or placement table is changed.
ALTER TYPE "AdapterFactoryCandidateStatus" ADD VALUE IF NOT EXISTS 'BROWSER_REVIEW_REQUIRED';

ALTER TABLE "AdapterFactoryBatch"
  ADD COLUMN "maxBrowserSeconds" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "maxPagesPerSite" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "BrowserSiteObservation" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "batchId" TEXT,
  "sourceUrl" TEXT NOT NULL,
  "finalUrl" TEXT,
  "mode" TEXT NOT NULL DEFAULT 'anonymous_browser',
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "browserVersion" TEXT,
  "pageStatus" INTEGER,
  "redirectHosts" JSONB NOT NULL DEFAULT '[]',
  "title" TEXT,
  "frameworkHints" JSONB NOT NULL DEFAULT '[]',
  "observedEntrypoints" JSONB NOT NULL DEFAULT '{}',
  "semanticTargets" JSONB NOT NULL DEFAULT '[]',
  "forms" JSONB NOT NULL DEFAULT '[]',
  "inputs" JSONB NOT NULL DEFAULT '[]',
  "buttons" JSONB NOT NULL DEFAULT '[]',
  "roles" JSONB NOT NULL DEFAULT '[]',
  "labels" JSONB NOT NULL DEFAULT '[]',
  "placeholders" JSONB NOT NULL DEFAULT '[]',
  "captchaMarkers" JSONB NOT NULL DEFAULT '[]',
  "botWallMarkers" JSONB NOT NULL DEFAULT '[]',
  "assertionMarkers" JSONB NOT NULL DEFAULT '[]',
  "evidence" JSONB NOT NULL DEFAULT '[]',
  "hydrationDetected" BOOLEAN NOT NULL DEFAULT false,
  "policyStatus" TEXT NOT NULL DEFAULT 'unknown',
  "blockedReason" TEXT,
  "screenshotPath" TEXT,
  "tracePath" TEXT,
  "durationMs" INTEGER NOT NULL DEFAULT 0,
  "browserSeconds" INTEGER NOT NULL DEFAULT 0,
  "externalRequestCount" INTEGER NOT NULL DEFAULT 0,
  "blockedRequestCount" INTEGER NOT NULL DEFAULT 0,
  "initialCookieCount" INTEGER NOT NULL DEFAULT 0,
  "contentHash" TEXT NOT NULL,
  "sanitizationVersion" TEXT NOT NULL,
  CONSTRAINT "BrowserSiteObservation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BrowserSiteObservation_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "BrowserSiteObservation_siteId_observedAt_idx" ON "BrowserSiteObservation"("siteId", "observedAt");
CREATE INDEX "BrowserSiteObservation_batchId_observedAt_idx" ON "BrowserSiteObservation"("batchId", "observedAt");
CREATE INDEX "BrowserSiteObservation_contentHash_idx" ON "BrowserSiteObservation"("contentHash");
