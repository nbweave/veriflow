-- Canonical public-link quality must be queryable without the temporary
-- legacy Placement projection. Verified VNext evidence is backfilled from the
-- projection when available, then from its immutable observed rel assertion.
ALTER TABLE "PlacementEvidence"
  ADD COLUMN "publicLinkClass" "PublicLinkClass";

UPDATE "PlacementEvidence" AS evidence
SET "publicLinkClass" = placement."publicLinkClass"
FROM "Placement" AS placement
WHERE evidence."sourceLane" = 'VNEXT'
  AND evidence."verificationSource" IN ('vnext_anonymous_browser', 'agent_anonymous_public_verifier')
  AND evidence."verificationStatus" = 'verified'
  AND placement."sourceLane" = 'VNEXT'
  AND placement."runId" = evidence."runId"
  AND placement."publicLinkClass" IS NOT NULL;

UPDATE "PlacementEvidence" AS evidence
SET "publicLinkClass" = CASE
  WHEN EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(COALESCE(evidence."matchedAssertions"->'observedRel', '[]'::jsonb)) AS rel(value)
    WHERE lower(rel.value) IN ('nofollow', 'ugc', 'sponsored')
  ) THEN 'public_nofollow'::"PublicLinkClass"
  ELSE 'strict_dofollow'::"PublicLinkClass"
END
WHERE evidence."sourceLane" = 'VNEXT'
  AND evidence."verificationSource" = 'vnext_anonymous_browser'
  AND evidence."verificationStatus" = 'verified'
  AND evidence."publicLinkClass" IS NULL
  AND jsonb_typeof(evidence."matchedAssertions"->'observedRel') = 'array';

UPDATE "PlacementEvidence" AS evidence
SET "publicLinkClass" = (evidence."matchedAssertions"->>'classification')::"PublicLinkClass"
WHERE evidence."sourceLane" = 'VNEXT'
  AND evidence."verificationSource" = 'agent_anonymous_public_verifier'
  AND evidence."verificationStatus" = 'verified'
  AND evidence."publicLinkClass" IS NULL
  AND evidence."matchedAssertions"->>'classification' IN ('strict_dofollow', 'public_nofollow', 'non_indexable');

-- Historical canonical rows without an observed rel assertion remain NULL and
-- non-countable. Enforcement is intentionally deferred to the next release so
-- the previously deployed writer remains rollback-compatible with this
-- additive column/backfill migration.

CREATE INDEX "PlacementEvidence_sourceLane_verificationStatus_checkedAt_idx"
  ON "PlacementEvidence"("sourceLane", "verificationStatus", "checkedAt");
