-- Append-only observation history. Both links are deliberately optional so
-- diagnostic evidence survives a candidate/site cleanup (ON DELETE SET NULL).
CREATE TABLE "SiteObservation" (
    "id" TEXT NOT NULL,
    "siteId" TEXT,
    "candidateId" TEXT,
    "stage" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "analyzerVersion" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "finalUrl" TEXT,
    "domHash" TEXT,
    "screenshotRef" TEXT,
    "facts" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SiteObservation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SiteObservation_candidateId_observedAt_idx"
ON "SiteObservation"("candidateId", "observedAt");

CREATE INDEX "SiteObservation_siteId_observedAt_idx"
ON "SiteObservation"("siteId", "observedAt");

CREATE INDEX "SiteObservation_stage_outcome_observedAt_idx"
ON "SiteObservation"("stage", "outcome", "observedAt");

ALTER TABLE "SiteObservation"
ADD CONSTRAINT "SiteObservation_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SiteObservation"
ADD CONSTRAINT "SiteObservation_candidateId_fkey"
FOREIGN KEY ("candidateId") REFERENCES "SiteIntakeCandidate"("id") ON DELETE SET NULL ON UPDATE CASCADE;
