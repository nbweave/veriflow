CREATE TABLE "SiteAccountCredential" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "emailAccountId" TEXT NOT NULL,
    "secretRef" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteAccountCredential_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SiteAccountCredential_secretRef_key"
ON "SiteAccountCredential"("secretRef");

CREATE UNIQUE INDEX "SiteAccountCredential_siteId_emailAccountId_key"
ON "SiteAccountCredential"("siteId", "emailAccountId");

CREATE INDEX "SiteAccountCredential_emailAccountId_idx"
ON "SiteAccountCredential"("emailAccountId");

ALTER TABLE "SiteAccountCredential"
ADD CONSTRAINT "SiteAccountCredential_siteId_fkey"
FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SiteAccountCredential"
ADD CONSTRAINT "SiteAccountCredential_emailAccountId_fkey"
FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
