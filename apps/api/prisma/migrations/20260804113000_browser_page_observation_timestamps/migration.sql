-- Phase 7C follow-up: stage timestamps and trace/artifact disposition.
-- Additive only; existing aggregate and immutable page observations stay intact.
ALTER TABLE "BrowserSiteObservation"
  ADD COLUMN "traceStatus" TEXT,
  ADD COLUMN "artifactIncomplete" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "BrowserPageObservation"
  ADD COLUMN "navigationStartedAt" TIMESTAMP(3),
  ADD COLUMN "responseReceivedAt" TIMESTAMP(3),
  ADD COLUMN "domContentLoadedAt" TIMESTAMP(3),
  ADD COLUMN "hydrationStartedAt" TIMESTAMP(3),
  ADD COLUMN "hydrationCompletedAt" TIMESTAMP(3),
  ADD COLUMN "extractionStartedAt" TIMESTAMP(3),
  ADD COLUMN "extractionCompletedAt" TIMESTAMP(3),
  ADD COLUMN "screenshotStartedAt" TIMESTAMP(3),
  ADD COLUMN "screenshotCompletedAt" TIMESTAMP(3),
  ADD COLUMN "pageCleanupStartedAt" TIMESTAMP(3),
  ADD COLUMN "pageCleanupCompletedAt" TIMESTAMP(3);
