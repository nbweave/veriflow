-- Link quality is represented by publicLinkClass. Site.status=active now means
-- the site is verified and available for automatic project selection,
-- regardless of dofollow/nofollow/indexability. Keep the placement_only enum
-- value for backward compatibility with old reports and imports.
UPDATE "Site"
SET "status" = 'active'
WHERE "status" = 'placement_only'
  AND "publicLinkClass" IN ('public_nofollow', 'non_indexable');
