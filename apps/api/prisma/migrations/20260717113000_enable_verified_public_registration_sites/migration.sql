-- A previously verified public placement can be restored to automatic
-- selection after public-registration evidence has been recorded. Require an
-- active scenario, current structured evidence and coherent public-link proof.
UPDATE "Site" AS site
SET "automationAllowed" = TRUE
WHERE site."status" = 'active'
  AND site."automationAllowed" = FALSE
  AND site."publicLinkClass" IN ('strict_dofollow', 'public_nofollow', 'non_indexable')
  AND site."publicLinkVerifiedAt" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "SiteScenario" AS scenario
    WHERE scenario."siteId" = site."id"
      AND scenario."status" = 'active'
  )
  AND EXISTS (
    SELECT 1
    FROM "SitePermissionEvidence" AS evidence
    WHERE evidence."siteId" = site."id"
      AND evidence."revokedAt" IS NULL
      AND (evidence."validUntil" IS NULL OR evidence."validUntil" > NOW())
      AND evidence."scope" @> ARRAY['content:publish', 'automation:execute']::TEXT[]
  );
