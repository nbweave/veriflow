BEGIN;

CREATE TYPE "VNextCandidateCanaryRevocationOrigin" AS ENUM ('OPERATOR', 'SYSTEM');

LOCK TABLE "VNextCandidateCanaryAuthority" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE "VNextCandidateCanaryAuthority"
ADD COLUMN "revocationOrigin" "VNextCandidateCanaryRevocationOrigin";

UPDATE "VNextCandidateCanaryAuthority"
SET "revocationOrigin" = 'OPERATOR'
WHERE "status" = 'REVOKED';

ALTER TABLE "VNextCandidateCanaryAuthority"
DROP CONSTRAINT "VNextCandidateCanaryAuthority_lifecycle_check";

ALTER TABLE "VNextCandidateCanaryAuthority"
ADD CONSTRAINT "VNextCandidateCanaryAuthority_lifecycle_check" CHECK (
    ("status" = 'APPROVED_NOT_STARTED' AND "claimedAt" IS NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL AND "revocationOrigin" IS NULL AND "revocationReason" IS NULL) OR
    ("status" = 'RUNNING' AND "attemptId" IS NOT NULL AND "claimedAt" IS NOT NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL AND "revocationOrigin" IS NULL AND "revocationReason" IS NULL) OR
    ("status" IN ('CONSUMED', 'FAILED') AND "attemptId" IS NOT NULL AND "settledAt" IS NOT NULL AND "outcome" IS NOT NULL AND "ambiguous" = false AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL AND "revocationOrigin" IS NULL AND "revocationReason" IS NULL) OR
    ("status" = 'QUARANTINED' AND "attemptId" IS NOT NULL AND "settledAt" IS NOT NULL AND "outcome" IS NOT NULL AND "ambiguous" = true AND "revokedAt" IS NULL AND "revokedByUserId" IS NULL AND "revocationOrigin" IS NULL AND "revocationReason" IS NULL) OR
    ("status" = 'REVOKED' AND "attemptId" IS NULL AND "claimedAt" IS NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NOT NULL AND "revocationReason" IS NOT NULL AND (
        ("revocationOrigin" = 'OPERATOR' AND "revokedByUserId" IS NOT NULL) OR
        ("revocationOrigin" = 'SYSTEM' AND "revokedByUserId" IS NULL)
    ))
);

COMMIT;
