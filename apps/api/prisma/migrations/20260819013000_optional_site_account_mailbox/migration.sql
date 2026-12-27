ALTER TABLE "SiteAccountCredential"
  ALTER COLUMN "emailAccountId" DROP NOT NULL;

ALTER TABLE "SiteAccountCredential"
  ADD COLUMN "registrationPlanHash" TEXT,
  ADD COLUMN "registrationBindingHash" TEXT,
  ADD COLUMN "registrationOwnerIdentity" TEXT,
  ADD COLUMN "registrationLeaseId" TEXT,
  ADD COLUMN "registrationReceiptId" TEXT;

DROP INDEX "SiteAccountCredential_siteId_emailAccountId_key";

CREATE UNIQUE INDEX "SiteAccountCredential_siteId_emailAccountId_key"
  ON "SiteAccountCredential"("siteId", "emailAccountId")
  WHERE "emailAccountId" IS NOT NULL;
