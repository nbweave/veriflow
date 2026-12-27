BEGIN;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "VNextCandidateCanaryAuthority"
        WHERE NOT (
            ("accountRouteKind" = 'FRESH_REGISTRATION' AND "maxRegistrationSubmissions" = 1) OR
            ("accountRouteKind" IN ('ACCOUNTLESS', 'EXISTING_CREDENTIAL') AND "maxRegistrationSubmissions" = 0)
        )
    ) THEN
        RAISE EXCEPTION 'candidate canary authority registration bounds require explicit historical reconciliation';
    END IF;
END $$;

ALTER TABLE "VNextCandidateCanaryAuthority"
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check",
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_hashes_check",
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_account_route_check",
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check" CHECK (
        (("accountRouteKind" = 'FRESH_REGISTRATION' AND "maxRegistrationSubmissions" = 1) OR
         ("accountRouteKind" IN ('ACCOUNTLESS', 'EXISTING_CREDENTIAL') AND "maxRegistrationSubmissions" = 0)) AND
        "maxPlacementMutations" = 1 AND
        "maxCaptchaSolves" = 0 AND
        "maxRetries" = 0 AND
        "oneShot" = true
    ),
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_hashes_check" CHECK (
        "approvalHash" ~ '^[0-9a-f]{64}$' AND
        "manifestHash" ~ '^[0-9a-f]{64}$' AND
        "snapshotHash" ~ '^[0-9a-f]{64}$' AND
        "candidateHash" ~ '^sha256:[0-9a-f]{64}$' AND
        "candidateRef" ~ '^adapter-candidate-draft:[0-9a-f]{64}$' AND
        "targetContentHash" ~ '^[0-9a-f]{64}$' AND
        "accountRouteRef" ~ '^(accountless|credential|registration-plan):' AND
        ("credentialLineageHash" IS NULL OR "credentialLineageHash" ~ '^[0-9a-f]{64}$') AND
        ("freshRegistrationPlanHash" IS NULL OR "freshRegistrationPlanHash" ~ '^[0-9a-f]{64}$')
    ),
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_account_route_check" CHECK (
        ("accountRouteKind" = 'ACCOUNTLESS' AND "credentialId" IS NULL AND "credentialLineageHash" IS NULL AND "freshRegistrationPlanHash" IS NULL AND "accountRouteRef" ~ '^accountless:') OR
        ("accountRouteKind" = 'EXISTING_CREDENTIAL' AND "credentialId" IS NOT NULL AND "credentialLineageHash" IS NOT NULL AND "freshRegistrationPlanHash" IS NULL AND "accountRouteRef" ~ '^credential:') OR
        ("accountRouteKind" = 'FRESH_REGISTRATION' AND "credentialId" IS NULL AND "credentialLineageHash" IS NULL AND "freshRegistrationPlanHash" IS NOT NULL AND "accountRouteRef" ~ '^registration-plan:')
    );

COMMIT;
