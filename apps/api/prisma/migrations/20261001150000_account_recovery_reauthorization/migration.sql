-- Additive only: one new table for owner-approved, one-time recovery reauthorizations (codex seq 384). No existing table,
-- column, row or index is changed. Rolling the application back to a release without this table's reader leaves the
-- table unread and harmless. Its credential foreign key is RESTRICT, as ProductionCleanLoginApproval's is, so a credential
-- (or, through the existing cascade, its site) that holds a reauthorization record can no longer be deleted.
-- CreateTable
CREATE TABLE "AccountRecoveryReauthorization" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "originalRegistrationIntentId" TEXT NOT NULL,
    "originalRunId" TEXT NOT NULL,
    "priorConveyorId" TEXT NOT NULL,
    "priorAttemptId" TEXT NOT NULL,
    "priorLoginIntentId" TEXT NOT NULL,
    "priorOutcomeCode" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "releaseSha" TEXT NOT NULL,
    "approvedByUserId" TEXT NOT NULL,
    "ownerDecisionRef" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "authorizationHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'APPROVED_NOT_STARTED',
    "consumedAt" TIMESTAMP(3),
    "consumedByConveyorId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountRecoveryReauthorization_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountRecoveryReauthorization_requestKey_key" ON "AccountRecoveryReauthorization"("requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AccountRecoveryReauthorization_authorizationHash_key" ON "AccountRecoveryReauthorization"("authorizationHash");

-- CreateIndex
CREATE UNIQUE INDEX "AccountRecoveryReauthorization_consumedByConveyorId_key" ON "AccountRecoveryReauthorization"("consumedByConveyorId");

-- CreateIndex
CREATE INDEX "AccountRecoveryReauthorization_credentialId_status_idx" ON "AccountRecoveryReauthorization"("credentialId", "status");

-- AddForeignKey
ALTER TABLE "AccountRecoveryReauthorization" ADD CONSTRAINT "AccountRecoveryReauthorization_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountRecoveryReauthorization" ADD CONSTRAINT "AccountRecoveryReauthorization_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

