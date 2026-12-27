-- Additive only: one new table for owner-approved, one-time e-mail activations of a submitted browser account
-- (FIXTURE-ACTIVATION-WORKFLOW-20261003). No existing table, column, row or index is changed. Rolling the application
-- back to a release without this table's reader leaves the table unread and harmless. Its credential foreign key is
-- RESTRICT, as AccountRecoveryReauthorization's is, so a credential (or, through the existing cascade, its site) that
-- holds an activation record can no longer be deleted.
-- CreateTable
CREATE TABLE "AccountActivationAuthorization" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "originalRegistrationIntentId" TEXT NOT NULL,
    "originalRunId" TEXT NOT NULL,
    "reservationLifecycleId" TEXT NOT NULL,
    "reservationReceiptId" TEXT NOT NULL,
    "emailAccountId" TEXT NOT NULL,
    "recipientHash" TEXT NOT NULL,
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
    "mailWaitWorkRef" TEXT,
    "mailWaitStartedAt" TIMESTAMP(3),
    "submitMutationIntentId" TEXT,
    "submitAdmittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountActivationAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountActivationAuthorization_requestKey_key" ON "AccountActivationAuthorization"("requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "AccountActivationAuthorization_authorizationHash_key" ON "AccountActivationAuthorization"("authorizationHash");

-- CreateIndex
CREATE UNIQUE INDEX "AccountActivationAuthorization_consumedByConveyorId_key" ON "AccountActivationAuthorization"("consumedByConveyorId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountActivationAuthorization_mailWaitWorkRef_key" ON "AccountActivationAuthorization"("mailWaitWorkRef");

-- CreateIndex
CREATE UNIQUE INDEX "AccountActivationAuthorization_submitMutationIntentId_key" ON "AccountActivationAuthorization"("submitMutationIntentId");

-- CreateIndex
CREATE INDEX "AccountActivationAuthorization_credentialId_status_idx" ON "AccountActivationAuthorization"("credentialId", "status");

-- CreateIndex
CREATE INDEX "AccountActivationAuthorization_reservationLifecycleId_idx" ON "AccountActivationAuthorization"("reservationLifecycleId");

-- AddForeignKey
ALTER TABLE "AccountActivationAuthorization" ADD CONSTRAINT "AccountActivationAuthorization_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "SiteAccountCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountActivationAuthorization" ADD CONSTRAINT "AccountActivationAuthorization_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

