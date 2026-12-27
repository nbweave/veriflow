-- Registration-specific mailbox ownership: mutable lease plus immutable receipt.
CREATE TYPE "RegistrationMailboxLeaseStatus" AS ENUM ('active', 'expired', 'released');
CREATE TYPE "RegistrationMailboxLeaseReleaseReason" AS ENUM ('registration_aborted', 'approval_denied', 'captcha_unavailable', 'pre_submit_failure', 'lease_expired', 'operator_release');

CREATE TABLE "RegistrationMailboxLease" (
  "id" TEXT NOT NULL, "ownerIdentity" TEXT NOT NULL, "domain" TEXT NOT NULL, "siteId" TEXT NOT NULL,
  "registrationPlanHash" TEXT NOT NULL, "emailAccountId" TEXT NOT NULL, "status" "RegistrationMailboxLeaseStatus" NOT NULL DEFAULT 'active',
  "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "expiresAt" TIMESTAMP(3) NOT NULL, "releasedAt" TIMESTAMP(3),
  "releaseReason" "RegistrationMailboxLeaseReleaseReason", "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "RegistrationMailboxLease_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationMailboxLease_ownerIdentity_key" ON "RegistrationMailboxLease"("ownerIdentity");
CREATE INDEX "RegistrationMailboxLease_emailAccountId_status_expiresAt_idx" ON "RegistrationMailboxLease"("emailAccountId", "status", "expiresAt");
CREATE INDEX "RegistrationMailboxLease_domain_registrationPlanHash_idx" ON "RegistrationMailboxLease"("domain", "registrationPlanHash");
CREATE UNIQUE INDEX "RegistrationMailboxLease_one_active_email" ON "RegistrationMailboxLease"("emailAccountId") WHERE "status" = 'active';
ALTER TABLE "RegistrationMailboxLease" ADD CONSTRAINT "RegistrationMailboxLease_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RegistrationMailboxLease" ADD CONSTRAINT "RegistrationMailboxLease_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "RegistrationMailboxAllocationReceipt" (
  "id" TEXT NOT NULL, "schemaVersion" TEXT NOT NULL, "ownerIdentity" TEXT NOT NULL, "domain" TEXT NOT NULL,
  "siteId" TEXT NOT NULL, "registrationPlanHash" TEXT NOT NULL, "emailAccountId" TEXT NOT NULL, "leaseId" TEXT NOT NULL,
  "selectionPolicyRevision" TEXT NOT NULL, "selectionRank" INTEGER NOT NULL, "allocationHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "RegistrationMailboxAllocationReceipt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationMailboxAllocationReceipt_ownerIdentity_key" ON "RegistrationMailboxAllocationReceipt"("ownerIdentity");
CREATE UNIQUE INDEX "RegistrationMailboxAllocationReceipt_leaseId_key" ON "RegistrationMailboxAllocationReceipt"("leaseId");
CREATE UNIQUE INDEX "RegistrationMailboxAllocationReceipt_allocationHash_key" ON "RegistrationMailboxAllocationReceipt"("allocationHash");
CREATE INDEX "RegistrationMailboxAllocationReceipt_domain_registrationPlanHash_createdAt_idx" ON "RegistrationMailboxAllocationReceipt"("domain", "registrationPlanHash", "createdAt");
ALTER TABLE "RegistrationMailboxAllocationReceipt" ADD CONSTRAINT "RegistrationMailboxAllocationReceipt_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "RegistrationMailboxLease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE FUNCTION "prevent_registration_mailbox_receipt_mutation"() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'Registration mailbox allocation receipts are immutable'; END; $$ LANGUAGE plpgsql;
CREATE TRIGGER "RegistrationMailboxAllocationReceipt_immutable" BEFORE UPDATE OR DELETE ON "RegistrationMailboxAllocationReceipt" FOR EACH ROW EXECUTE FUNCTION "prevent_registration_mailbox_receipt_mutation"();
