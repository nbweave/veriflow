CREATE TABLE "ProductionFullFlowApproval" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "platformAccountId" TEXT NOT NULL,
    "siteAccountCredentialId" TEXT NOT NULL,
    "adapterId" TEXT NOT NULL,
    "adapterVersionId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "entityVersion" INTEGER NOT NULL,
    "entityProfile" JSONB NOT NULL,
    "approvedByUserId" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "policyReference" TEXT NOT NULL,
    "maxBudgetUsd" DECIMAL(12,6) NOT NULL,
    "approvalHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductionFullFlowApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProductionFullFlowApproval_approvalHash_key" ON "ProductionFullFlowApproval"("approvalHash");
CREATE INDEX "ProductionFullFlowApproval_runId_expiresAt_status_idx" ON "ProductionFullFlowApproval"("runId", "expiresAt", "status");
CREATE INDEX "ProductionFullFlowApproval_siteId_expiresAt_status_idx" ON "ProductionFullFlowApproval"("siteId", "expiresAt", "status");

ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_platformAccountId_fkey" FOREIGN KEY ("platformAccountId") REFERENCES "PlatformAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_siteAccountCredentialId_fkey" FOREIGN KEY ("siteAccountCredentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_adapterId_fkey" FOREIGN KEY ("adapterId") REFERENCES "Adapter"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
