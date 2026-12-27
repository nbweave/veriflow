-- Additive, nullable evidence columns keep all existing immutable records
-- readable while allowing the GET-only registration audit to persist a
-- redacted structural observation. No page HTML, tokens, selectors, or
-- screenshots are backfilled into this table.
ALTER TABLE "SiteObservation"
ADD COLUMN "evidenceVersion" TEXT,
ADD COLUMN "formCount" INTEGER,
ADD COLUMN "fieldCount" INTEGER,
ADD COLUMN "fieldCounts" JSONB,
ADD COLUMN "observationHash" TEXT;

CREATE INDEX "SiteObservation_stage_analyzerVersion_observedAt_idx"
ON "SiteObservation"("stage", "analyzerVersion", "observedAt");
