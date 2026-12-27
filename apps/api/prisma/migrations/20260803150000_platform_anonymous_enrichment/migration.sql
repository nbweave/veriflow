-- Additive Phase 4C anonymous, read-only enrichment ledger.
CREATE TYPE "AnonymousEnrichmentMode" AS ENUM ('http', 'playwright');

CREATE TABLE "AnonymousSiteEnrichment" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "mode" "AnonymousEnrichmentMode" NOT NULL,
  "finalUrl" TEXT,
  "httpStatus" INTEGER,
  "redirectHosts" JSONB NOT NULL DEFAULT '[]',
  "title" TEXT,
  "observedEntrypoints" JSONB NOT NULL DEFAULT '{}',
  "observedTargets" JSONB NOT NULL DEFAULT '[]',
  "forms" JSONB NOT NULL DEFAULT '[]',
  "buttons" JSONB NOT NULL DEFAULT '[]',
  "labels" JSONB NOT NULL DEFAULT '[]',
  "roles" JSONB NOT NULL DEFAULT '[]',
  "placeholders" JSONB NOT NULL DEFAULT '[]',
  "captchaMarkers" JSONB NOT NULL DEFAULT '[]',
  "successMarkers" JSONB NOT NULL DEFAULT '[]',
  "placementSurfaces" JSONB NOT NULL DEFAULT '[]',
  "policyUncertain" BOOLEAN NOT NULL DEFAULT true,
  "blockedReason" TEXT,
  "sanitizationVersion" TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  "screenshotPath" TEXT,
  "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "httpCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "browserSeconds" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "AnonymousSiteEnrichment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AnonymousSiteEnrichment_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "AnonymousSiteEnrichment_siteId_observedAt_idx" ON "AnonymousSiteEnrichment"("siteId", "observedAt");
CREATE INDEX "AnonymousSiteEnrichment_mode_observedAt_idx" ON "AnonymousSiteEnrichment"("mode", "observedAt");
CREATE INDEX "AnonymousSiteEnrichment_contentHash_idx" ON "AnonymousSiteEnrichment"("contentHash");
