CREATE TYPE "SiteAccountCredentialStatus" AS ENUM (
    'allocated',
    'submitted',
    'confirmed'
);

ALTER TABLE "SiteAccountCredential"
ADD COLUMN "status" "SiteAccountCredentialStatus" NOT NULL DEFAULT 'allocated',
ADD COLUMN "firstSubmittedAt" TIMESTAMP(3),
ADD COLUMN "confirmedAt" TIMESTAMP(3),
ADD COLUMN "lastAttemptAt" TIMESTAMP(3);

-- A credential is confirmed only when the same site/email identity has a
-- persisted registration success or a succeeded registration-probe job.
UPDATE "SiteAccountCredential" AS credential
SET
    "status" = 'confirmed',
    "confirmedAt" = credential."updatedAt",
    "firstSubmittedAt" = COALESCE(credential."firstSubmittedAt", credential."updatedAt"),
    "lastAttemptAt" = COALESCE(credential."lastAttemptAt", credential."updatedAt")
WHERE EXISTS (
    SELECT 1
    FROM "SiteIntakeCandidate" AS candidate
    WHERE candidate."siteId" = credential."siteId"
      AND candidate."analysis" #>> '{sprint500Registration,status}' = 'registered'
      AND candidate."analysis" #>> '{sprint500Registration,emailAccountId}' = credential."emailAccountId"
)
OR EXISTS (
    SELECT 1
    FROM "Job" AS job
    WHERE job."siteId" = credential."siteId"
      AND job."emailAccountId" = credential."emailAccountId"
      AND job."purpose" = 'registration_probe'
      AND job."status" = 'succeeded'
);

-- An observed form submission means a remote account may exist. Keep these
-- identities on the guarded recovery path even when the final outcome was not
-- confirmed. Merely allocating and storing a password is not submission
-- evidence and remains in the allocated state.
UPDATE "SiteAccountCredential" AS credential
SET
    "status" = 'submitted',
    "firstSubmittedAt" = COALESCE(credential."firstSubmittedAt", credential."updatedAt"),
    "lastAttemptAt" = COALESCE(credential."lastAttemptAt", credential."updatedAt")
WHERE credential."status" = 'allocated'
  AND EXISTS (
      SELECT 1
      FROM "SiteIntakeCandidate" AS candidate
      WHERE candidate."siteId" = credential."siteId"
        AND candidate."analysis" #>> '{sprint500Registration,emailAccountId}' = credential."emailAccountId"
        AND (
            candidate."analysis" #>> '{sprint500Registration,submitAttempted}' = 'true'
            OR NULLIF(candidate."analysis" #>> '{sprint500Registration,firstSubmitAttemptedAt}', '') IS NOT NULL
            OR NULLIF(candidate."analysis" #>> '{sprint500Registration,lastSubmitAttemptedAt}', '') IS NOT NULL
        )
  );

CREATE INDEX "SiteAccountCredential_status_idx"
ON "SiteAccountCredential"("status");

CREATE INDEX "SiteAccountCredential_siteId_status_idx"
ON "SiteAccountCredential"("siteId", "status");
