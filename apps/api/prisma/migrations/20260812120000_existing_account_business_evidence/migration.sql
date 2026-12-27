ALTER TABLE "PlatformAccount"
ADD COLUMN "siteAccountCredentialId" TEXT;

ALTER TABLE "PlacementEvidence"
ALTER COLUMN "adapterVersionId" DROP NOT NULL,
ADD COLUMN "verificationSource" TEXT NOT NULL DEFAULT 'adapter',
ADD COLUMN "verificationStatus" TEXT NOT NULL DEFAULT 'verified';

CREATE INDEX "PlatformAccount_siteAccountCredentialId_createdAt_idx"
ON "PlatformAccount"("siteAccountCredentialId", "createdAt");

ALTER TABLE "PlatformAccount"
ADD CONSTRAINT "PlatformAccount_siteAccountCredentialId_fkey"
FOREIGN KEY ("siteAccountCredentialId") REFERENCES "SiteAccountCredential"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
