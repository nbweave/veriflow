CREATE TYPE "VNextCandidateCanaryAuthorityStatus" AS ENUM (
    'APPROVED_NOT_STARTED',
    'RUNNING',
    'CONSUMED',
    'FAILED',
    'QUARANTINED',
    'REVOKED'
);

CREATE TYPE "VNextCandidateCanaryAccountRouteKind" AS ENUM ('EXISTING_CREDENTIAL', 'FRESH_REGISTRATION');

CREATE TABLE "VNextCandidateCanaryAuthority" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "approvalHash" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "candidateRef" TEXT NOT NULL,
    "candidateHash" TEXT NOT NULL,
    "acceptedEvidenceManifestId" TEXT NOT NULL,
    "manifestHash" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "permissionEvidenceId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "targetLinkId" TEXT NOT NULL,
    "targetContentHash" TEXT NOT NULL,
    "publicLinkClass" "PublicLinkClass" NOT NULL,
    "accountRouteKind" "VNextCandidateCanaryAccountRouteKind" NOT NULL,
    "accountRouteRef" TEXT NOT NULL,
    "credentialId" TEXT,
    "credentialLineageHash" TEXT,
    "freshRegistrationPlanHash" TEXT,
    "releaseSha" TEXT NOT NULL,
    "approvedByUserId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "maxBudgetUsd" DECIMAL(12,6) NOT NULL,
    "maxRegistrationSubmissions" INTEGER NOT NULL DEFAULT 1,
    "maxPlacementMutations" INTEGER NOT NULL DEFAULT 1,
    "maxCaptchaSolves" INTEGER NOT NULL DEFAULT 0,
    "maxRetries" INTEGER NOT NULL DEFAULT 0,
    "oneShot" BOOLEAN NOT NULL DEFAULT true,
    "status" "VNextCandidateCanaryAuthorityStatus" NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
    "attemptId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "outcome" TEXT,
    "ambiguous" BOOLEAN NOT NULL DEFAULT false,
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" TEXT,
    "revocationReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VNextCandidateCanaryAuthority_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "VNextCandidateCanaryAuthority_budget_check" CHECK ("maxBudgetUsd" >= 0 AND "maxBudgetUsd" <= 0.26),
    CONSTRAINT "VNextCandidateCanaryAuthority_bounds_check" CHECK (
        "maxRegistrationSubmissions" = 1 AND
        "maxPlacementMutations" = 1 AND
        "maxCaptchaSolves" = 0 AND
        "maxRetries" = 0 AND
        "oneShot" = true
    ),
    CONSTRAINT "VNextCandidateCanaryAuthority_release_sha_check" CHECK ("releaseSha" ~ '^[0-9a-f]{40}$'),
    CONSTRAINT "VNextCandidateCanaryAuthority_public_link_class_check" CHECK ("publicLinkClass" IN ('strict_dofollow', 'public_nofollow')),
    CONSTRAINT "VNextCandidateCanaryAuthority_hashes_check" CHECK (
        "approvalHash" ~ '^[0-9a-f]{64}$' AND
        "manifestHash" ~ '^[0-9a-f]{64}$' AND
        "snapshotHash" ~ '^[0-9a-f]{64}$' AND
        "candidateHash" ~ '^sha256:[0-9a-f]{64}$' AND
        "candidateRef" ~ '^adapter-candidate-draft:[0-9a-f]{64}$' AND
        "targetContentHash" ~ '^[0-9a-f]{64}$' AND
        "accountRouteRef" ~ '^(credential|registration-plan):' AND
        ("credentialLineageHash" IS NULL OR "credentialLineageHash" ~ '^[0-9a-f]{64}$') AND
        ("freshRegistrationPlanHash" IS NULL OR "freshRegistrationPlanHash" ~ '^[0-9a-f]{64}$')
    ),
    CONSTRAINT "VNextCandidateCanaryAuthority_account_route_check" CHECK (
        ("accountRouteKind" = 'EXISTING_CREDENTIAL' AND "credentialId" IS NOT NULL AND "credentialLineageHash" IS NOT NULL AND "freshRegistrationPlanHash" IS NULL) OR
        ("accountRouteKind" = 'FRESH_REGISTRATION' AND "credentialId" IS NULL AND "credentialLineageHash" IS NULL AND "freshRegistrationPlanHash" IS NOT NULL)
    ),
    CONSTRAINT "VNextCandidateCanaryAuthority_lifecycle_check" CHECK (
        ("status" = 'APPROVED_NOT_STARTED' AND "claimedAt" IS NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NULL) OR
        ("status" = 'RUNNING' AND "attemptId" IS NOT NULL AND "claimedAt" IS NOT NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NULL) OR
        ("status" IN ('CONSUMED', 'FAILED') AND "attemptId" IS NOT NULL AND "settledAt" IS NOT NULL AND "outcome" IS NOT NULL AND "ambiguous" = false AND "revokedAt" IS NULL) OR
        ("status" = 'QUARANTINED' AND "attemptId" IS NOT NULL AND "settledAt" IS NOT NULL AND "outcome" IS NOT NULL AND "ambiguous" = true AND "revokedAt" IS NULL) OR
        ("status" = 'REVOKED' AND "attemptId" IS NULL AND "claimedAt" IS NULL AND "settledAt" IS NULL AND "outcome" IS NULL AND "revokedAt" IS NOT NULL AND "revokedByUserId" IS NOT NULL AND "revocationReason" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "VNextCandidateCanaryAuthority_idempotencyKey_key" ON "VNextCandidateCanaryAuthority"("idempotencyKey");
CREATE UNIQUE INDEX "VNextCandidateCanaryAuthority_approvalHash_key" ON "VNextCandidateCanaryAuthority"("approvalHash");
CREATE UNIQUE INDEX "VNextCandidateCanaryAuthority_attemptId_key" ON "VNextCandidateCanaryAuthority"("attemptId");
CREATE INDEX "VNextCandidateCanaryAuthority_candidateId_status_expiresAt_idx" ON "VNextCandidateCanaryAuthority"("candidateId", "status", "expiresAt");
CREATE INDEX "VNextCandidateCanaryAuthority_siteId_targetLinkId_status_idx" ON "VNextCandidateCanaryAuthority"("siteId", "targetLinkId", "status");
CREATE INDEX "VNextCandidateCanaryAuthority_projectId_createdAt_idx" ON "VNextCandidateCanaryAuthority"("projectId", "createdAt");

ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "VNextAdapterCandidateDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_permissionEvidenceId_fkey" FOREIGN KEY ("permissionEvidenceId") REFERENCES "SitePermissionEvidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_targetLinkId_fkey" FOREIGN KEY ("targetLinkId") REFERENCES "TargetLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_revokedByUserId_fkey" FOREIGN KEY ("revokedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextCandidateCanaryAuthority" ADD CONSTRAINT "VNextCandidateCanaryAuthority_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "PlacementConveyorAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
