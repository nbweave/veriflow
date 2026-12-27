-- Phase 5C: additive persisted, deterministic HTTP-enrichment readiness.
-- No legacy status, account, placement, evidence, draft or run is changed.
ALTER TABLE "AdapterFactoryCandidate"
  ADD COLUMN "readinessScore" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "readinessReasons" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "exclusionReasons" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "evidenceFreshness" TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN "networkHealth" TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN "recommendedMode" TEXT NOT NULL DEFAULT 'HTTP_LOW_CONFIDENCE',
  ADD COLUMN "readinessCalculatedAt" TIMESTAMP(3);

CREATE INDEX "AdapterFactoryCandidate_recommendedMode_readinessScore_idx"
  ON "AdapterFactoryCandidate"("recommendedMode", "readinessScore");
