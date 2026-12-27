-- Additive Phase 3C gate. It authorizes only a single clean-login probe.
CREATE TABLE "ProductionCleanLoginApproval" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "siteAccountCredentialId" TEXT NOT NULL,
  "adapterId" TEXT NOT NULL,
  "adapterVersionId" TEXT NOT NULL,
  "allowedStage" TEXT NOT NULL DEFAULT 'clean_login',
  "approvedByUserId" TEXT NOT NULL,
  "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "policyReference" TEXT NOT NULL,
  "maxBudgetUsd" DECIMAL(12,6) NOT NULL DEFAULT 1,
  "approvalHash" TEXT NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProductionCleanLoginApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProductionCleanLoginApproval_approvalHash_key" ON "ProductionCleanLoginApproval"("approvalHash");
CREATE INDEX "ProductionCleanLoginApproval_siteId_expiresAt_revokedAt_idx" ON "ProductionCleanLoginApproval"("siteId", "expiresAt", "revokedAt");
CREATE INDEX "ProductionCleanLoginApproval_siteAccountCredentialId_expiresAt_idx" ON "ProductionCleanLoginApproval"("siteAccountCredentialId", "expiresAt");

ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_siteAccountCredentialId_fkey" FOREIGN KEY ("siteAccountCredentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
