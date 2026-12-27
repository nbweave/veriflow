ALTER TABLE "VNextCandidateCanaryAuthority"
ADD COLUMN "captchaHydrationRequestFingerprint" TEXT;

ALTER TABLE "VNextCandidateCanaryAuthority"
ADD CONSTRAINT "VNextCandidateCanaryAuthority_captcha_hydration_check" CHECK (
  "captchaHydrationRequestFingerprint" IS NULL
  OR (
    "maxCaptchaSolves" = 1
    AND "captchaHydrationRequestFingerprint" ~ '^hr_post_same_xhr_small_[a-f0-9]{64}_proof_[a-f0-9]{64}$'
  )
);
