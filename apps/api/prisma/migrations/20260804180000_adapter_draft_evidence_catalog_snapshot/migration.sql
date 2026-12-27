-- Phase 8C: immutable, sanitized browser-evidence catalog snapshots.
-- Additive only; existing drafts remain unchanged until an explicit DB-only
-- backfill creates their derived snapshot.
CREATE TABLE "AdapterDraftEvidenceCatalogSnapshot" (
  "id" TEXT NOT NULL,
  "draftId" TEXT NOT NULL,
  "sourceBrowserSiteObservationId" TEXT NOT NULL,
  "sourcePageObservationIds" TEXT[] NOT NULL,
  "sourceCheckpointIds" TEXT[] NOT NULL,
  "catalogSchemaVersion" TEXT NOT NULL,
  "evidenceItems" JSONB NOT NULL,
  "evidenceHashes" TEXT[] NOT NULL,
  "observedUrls" TEXT[] NOT NULL,
  "catalogHash" TEXT NOT NULL,
  "materializationHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterDraftEvidenceCatalogSnapshot_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdapterDraftEvidenceCatalogSnapshot_draftId_fkey"
    FOREIGN KEY ("draftId") REFERENCES "AdapterDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "AdapterDraftEvidenceCatalogSnapshot_draftId_catalogHash_key"
  ON "AdapterDraftEvidenceCatalogSnapshot"("draftId", "catalogHash");
CREATE INDEX "AdapterDraftEvidenceCatalogSnapshot_sourceBrowserSiteObservationId_createdAt_idx"
  ON "AdapterDraftEvidenceCatalogSnapshot"("sourceBrowserSiteObservationId", "createdAt");
