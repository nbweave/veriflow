BEGIN;

ALTER TABLE "VNextCandidateCanaryAuthority"
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check",
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check" CHECK (
        (("accountRouteKind" = 'FRESH_REGISTRATION' AND "maxRegistrationSubmissions" = 1) OR
         ("accountRouteKind" IN ('ACCOUNTLESS', 'EXISTING_CREDENTIAL') AND "maxRegistrationSubmissions" = 0)) AND
        "maxPlacementMutations" = 1 AND
        "maxCaptchaSolves" BETWEEN 0 AND 2 AND
        "maxRetries" = 0 AND
        "oneShot" = true
    );

ALTER TABLE "VNextCandidateCanaryAuthority"
    DROP CONSTRAINT "VNextCandidateCanaryAuthority_captcha_hydration_check",
    ADD CONSTRAINT "VNextCandidateCanaryAuthority_captcha_hydration_check" CHECK (
        "captchaHydrationRequestFingerprint" IS NULL
        OR (
            "maxCaptchaSolves" BETWEEN 1 AND 2
            AND "captchaHydrationRequestFingerprint" ~ '^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$'
        )
    );

COMMIT;
