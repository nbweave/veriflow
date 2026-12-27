ALTER TABLE "PlatformDiscoveryApproval"
  ADD COLUMN "loginMutationAdapterVersionId" TEXT;

ALTER TABLE "ProductionCleanLoginApproval"
  ADD COLUMN "releaseSha" TEXT,
  ADD COLUMN "oneShot" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
  ADD COLUMN "consumedAt" TIMESTAMP(3),
  ADD COLUMN "loginMutationEnvelopeId" TEXT,
  ADD COLUMN "loginMutationEnvelopeVersion" INTEGER,
  ADD COLUMN "loginMutationEnvelopeHash" TEXT,
  ADD COLUMN "loginMutationSubmitEvidenceHash" TEXT,
  ADD COLUMN "accountSecretReference" TEXT;

ALTER TABLE "ProductionFullFlowApproval"
  ADD COLUMN "releaseSha" TEXT,
  ADD COLUMN "oneShot" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "loginMutationEnvelopeId" TEXT,
  ADD COLUMN "loginMutationEnvelopeVersion" INTEGER,
  ADD COLUMN "loginMutationEnvelopeHash" TEXT,
  ADD COLUMN "loginMutationSubmitEvidenceHash" TEXT,
  ADD COLUMN "accountSecretReference" TEXT,
  ADD COLUMN "authStateReference" TEXT,
  ADD COLUMN "placementTarget" TEXT;

ALTER TABLE "ProductionCleanLoginApproval" ADD CONSTRAINT "ProductionCleanLoginApproval_loginMutationEnvelopeId_fkey" FOREIGN KEY ("loginMutationEnvelopeId") REFERENCES "LoginMutationEnvelope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionFullFlowApproval" ADD CONSTRAINT "ProductionFullFlowApproval_loginMutationEnvelopeId_fkey" FOREIGN KEY ("loginMutationEnvelopeId") REFERENCES "LoginMutationEnvelope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "ProductionCleanLoginApproval_status_expiresAt_idx" ON "ProductionCleanLoginApproval"("status", "expiresAt");
