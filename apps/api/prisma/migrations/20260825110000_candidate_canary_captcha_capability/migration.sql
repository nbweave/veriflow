BEGIN;

ALTER TABLE "VNextCandidateCanaryAuthority"
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check",
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check" CHECK (
        (("accountRouteKind" = 'FRESH_REGISTRATION' AND "maxRegistrationSubmissions" = 1) OR
         ("accountRouteKind" IN ('ACCOUNTLESS', 'EXISTING_CREDENTIAL') AND "maxRegistrationSubmissions" = 0)) AND
        "maxPlacementMutations" = 1 AND
        "maxCaptchaSolves" BETWEEN 0 AND 1 AND
        "maxRetries" = 0 AND
        "oneShot" = true
    );

COMMIT;
