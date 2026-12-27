BEGIN;

LOCK TABLE "VNextCandidateCanaryAuthority" IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "VNextCandidateCanaryAuthority"
        WHERE "status" = 'RUNNING'
          AND "accountRouteKind" = 'FRESH_REGISTRATION'
    ) THEN
        RAISE EXCEPTION 'registration authority plan lineage migration requires zero running fresh-registration authorities';
    END IF;
END $$;

ALTER TABLE "SiteAccountCredential"
    ADD COLUMN "registrationAuthorityPlanHash" TEXT;

COMMIT;
