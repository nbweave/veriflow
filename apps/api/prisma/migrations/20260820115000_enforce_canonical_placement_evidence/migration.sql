-- Release 2 may enforce the canonical writer contract because the immediately
-- preceding finalized release already persists publicLinkClass for both VNext
-- anonymous verification sources. Historical unclassified rows stay readable
-- and non-countable through NOT VALID.
ALTER TABLE "PlacementEvidence"
  ADD CONSTRAINT "PlacementEvidence_vnext_verified_public_class_check"
  CHECK (
    "sourceLane" <> 'VNEXT'
    OR "verificationSource" NOT IN ('vnext_anonymous_browser', 'agent_anonymous_public_verifier')
    OR "verificationStatus" <> 'verified'
    OR (
      "publicLinkClass" IS NOT NULL
      AND "publicLinkClass" IN ('strict_dofollow', 'public_nofollow', 'non_indexable')
    )
  ) NOT VALID;
