-- Idempotent batches retain their public nonces so a retried request returns
-- the same instructions. Verification does not authorize publication by
-- itself: a verified proof must be consumed atomically by authorized onboarding.
CREATE TABLE "SiteOwnershipVerificationBatch" (
    "id" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "source" TEXT NOT NULL,
    "idempotencyKeyHash" TEXT NOT NULL,
    "requestDigest" TEXT NOT NULL,
    "entryCount" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "authorityConfirmedAt" TIMESTAMP(3) NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SiteOwnershipVerificationBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SiteOwnershipChallenge" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "hostAscii" TEXT NOT NULL,
    "siteDomain" TEXT NOT NULL,
    "methods" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "scope" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "publicNonce" TEXT NOT NULL,
    "expectedValueHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "proofValidUntil" TIMESTAMP(3),
    "verifiedMethod" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "lastFailureCode" TEXT,
    "lastObservationHash" TEXT,
    "consumedAt" TIMESTAMP(3),
    "consumedByRegistryDigest" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SiteOwnershipChallenge_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "SitePermissionEvidence" ADD COLUMN "ownershipChallengeId" TEXT;

CREATE UNIQUE INDEX "SiteOwnershipVerificationBatch_createdByUserId_idempotencyKeyHash_key"
ON "SiteOwnershipVerificationBatch"("createdByUserId", "idempotencyKeyHash");
CREATE INDEX "SiteOwnershipVerificationBatch_createdAt_idx" ON "SiteOwnershipVerificationBatch"("createdAt");
CREATE UNIQUE INDEX "SiteOwnershipChallenge_batchId_hostAscii_key" ON "SiteOwnershipChallenge"("batchId", "hostAscii");
CREATE INDEX "SiteOwnershipChallenge_status_nextAttemptAt_idx" ON "SiteOwnershipChallenge"("status", "nextAttemptAt");
CREATE INDEX "SiteOwnershipChallenge_hostAscii_status_idx" ON "SiteOwnershipChallenge"("hostAscii", "status");
CREATE UNIQUE INDEX "SitePermissionEvidence_ownershipChallengeId_key" ON "SitePermissionEvidence"("ownershipChallengeId");

ALTER TABLE "SiteOwnershipVerificationBatch"
ADD CONSTRAINT "SiteOwnershipVerificationBatch_createdByUserId_fkey"
FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SiteOwnershipChallenge"
ADD CONSTRAINT "SiteOwnershipChallenge_batchId_fkey"
FOREIGN KEY ("batchId") REFERENCES "SiteOwnershipVerificationBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SitePermissionEvidence"
ADD CONSTRAINT "SitePermissionEvidence_ownershipChallengeId_fkey"
FOREIGN KEY ("ownershipChallengeId") REFERENCES "SiteOwnershipChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
