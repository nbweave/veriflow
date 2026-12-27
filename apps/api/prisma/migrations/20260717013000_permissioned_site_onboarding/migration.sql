-- Keep permission evidence queryable and versioned instead of relying only on
-- a mutable Site string and append-only notes.
CREATE TABLE "SitePermissionEvidence" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "evidenceType" TEXT NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "registrySource" TEXT NOT NULL,
    "registryDigest" TEXT NOT NULL,
    "registryRow" INTEGER NOT NULL,
    "scope" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "documentHash" TEXT,
    "validUntil" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "note" TEXT,
    "appliedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SitePermissionEvidence_pkey" PRIMARY KEY ("id")
);

-- Store references to an external/local secret provider. Raw CMS credentials
-- are deliberately not stored in PostgreSQL or permission CSV files.
CREATE TABLE "SitePublishingCredential" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "cmsFamily" TEXT NOT NULL,
    "authMethod" TEXT NOT NULL,
    "vaultRef" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "apiBaseUrl" TEXT,
    "status" TEXT NOT NULL DEFAULT 'candidate',
    "lastProbeStatus" TEXT,
    "lastProbeDetail" TEXT,
    "lastProbedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SitePublishingCredential_pkey" PRIMARY KEY ("id")
);

-- The registry digest is the replay key. The receipt is written last in the
-- same serializable transaction as sites, evidence and credential references.
CREATE TABLE "SiteOnboardingReceipt" (
    "digest" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "entryCount" INTEGER NOT NULL,
    "summary" JSONB NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SiteOnboardingReceipt_pkey" PRIMARY KEY ("digest")
);

CREATE UNIQUE INDEX "SitePermissionEvidence_siteId_registryDigest_key"
ON "SitePermissionEvidence"("siteId", "registryDigest");

CREATE INDEX "SitePermissionEvidence_evidenceType_revokedAt_validUntil_idx"
ON "SitePermissionEvidence"("evidenceType", "revokedAt", "validUntil");

CREATE UNIQUE INDEX "SitePublishingCredential_siteId_cmsFamily_version_key"
ON "SitePublishingCredential"("siteId", "cmsFamily", "version");

CREATE INDEX "SitePublishingCredential_cmsFamily_status_idx"
ON "SitePublishingCredential"("cmsFamily", "status");

CREATE INDEX "SitePublishingCredential_siteId_status_cmsFamily_idx"
ON "SitePublishingCredential"("siteId", "status", "cmsFamily");

CREATE INDEX "SiteOnboardingReceipt_createdAt_idx"
ON "SiteOnboardingReceipt"("createdAt");

ALTER TABLE "SitePermissionEvidence"
ADD CONSTRAINT "SitePermissionEvidence_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SitePermissionEvidence"
ADD CONSTRAINT "SitePermissionEvidence_appliedByUserId_fkey"
FOREIGN KEY ("appliedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SitePublishingCredential"
ADD CONSTRAINT "SitePublishingCredential_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SiteOnboardingReceipt"
ADD CONSTRAINT "SiteOnboardingReceipt_createdByUserId_fkey"
FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Old candidate imports sometimes enabled automation while carrying only a
-- provenance label. Bring production data back behind the same permission
-- invariant enforced by API and worker admission.
UPDATE "Site"
SET "automationAllowed" = false
WHERE "automationAllowed" = true
  AND COALESCE("permissionSource", '') !~* '^(owned|synthetic|site-owner-approved|written-permission|terms-permit-automation):[[:space:]]*[^[:space:]]';
