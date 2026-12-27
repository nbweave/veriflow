CREATE TABLE "LoginMutationReviewApproval" (
  "id" TEXT NOT NULL,
  "envelopeId" TEXT NOT NULL,
  "envelopeVersion" INTEGER NOT NULL,
  "envelopeHash" TEXT NOT NULL,
  "observationRunId" TEXT NOT NULL,
  "observationEvidenceHash" TEXT NOT NULL,
  "submitEvidenceHash" TEXT NOT NULL,
  "adapterVersionId" TEXT NOT NULL,
  "releaseSha" TEXT NOT NULL,
  "approvedByUserId" TEXT NOT NULL,
  "oneShot" BOOLEAN NOT NULL DEFAULT true,
  "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "approvalHash" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginMutationReviewApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LoginMutationReviewApproval_approvalHash_key" ON "LoginMutationReviewApproval"("approvalHash");
CREATE INDEX "LoginMutationReviewApproval_envelopeId_status_expiresAt_idx" ON "LoginMutationReviewApproval"("envelopeId", "status", "expiresAt");
CREATE INDEX "LoginMutationReviewApproval_observationRunId_status_idx" ON "LoginMutationReviewApproval"("observationRunId", "status");

ALTER TABLE "LoginMutationReviewApproval" ADD CONSTRAINT "LoginMutationReviewApproval_envelopeId_fkey" FOREIGN KEY ("envelopeId") REFERENCES "LoginMutationEnvelope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LoginMutationReviewApproval" ADD CONSTRAINT "LoginMutationReviewApproval_observationRunId_fkey" FOREIGN KEY ("observationRunId") REFERENCES "AnonymousLoginFormObservationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LoginMutationReviewApproval" ADD CONSTRAINT "LoginMutationReviewApproval_adapterVersionId_fkey" FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LoginMutationReviewApproval" ADD CONSTRAINT "LoginMutationReviewApproval_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
