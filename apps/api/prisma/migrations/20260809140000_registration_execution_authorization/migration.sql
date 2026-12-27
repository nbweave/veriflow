-- Explicit bounded registration authorization. Immutable approval facts are
-- separated from a future mutable one-shot consumption claim.
CREATE TABLE "RegistrationExecutionApproval" (
  "id" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "manifestHash" TEXT NOT NULL,
  "authorityHash" TEXT NOT NULL,
  "snapshotHash" TEXT NOT NULL,
  "registrationPlanHash" TEXT NOT NULL,
  "captchaBindingHash" TEXT NOT NULL,
  "solverReadinessHash" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "policyRevision" TEXT NOT NULL,
  "maxExecutionAttempts" INTEGER NOT NULL DEFAULT 1,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "approvedByUserId" TEXT NOT NULL,
  "approvalProvenance" JSONB NOT NULL DEFAULT '{}',
  "approvalHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RegistrationExecutionApproval_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationExecutionApproval_approvalHash_key" ON "RegistrationExecutionApproval"("approvalHash");
CREATE INDEX "RegistrationExecutionApproval_domain_manifestHash_authorityHash_expiresAt_idx" ON "RegistrationExecutionApproval"("domain", "manifestHash", "authorityHash", "expiresAt");
CREATE INDEX "RegistrationExecutionApproval_registrationPlanHash_captchaBindingHash_solverReadinessHash_idx" ON "RegistrationExecutionApproval"("registrationPlanHash", "captchaBindingHash", "solverReadinessHash");
ALTER TABLE "RegistrationExecutionApproval" ADD CONSTRAINT "RegistrationExecutionApproval_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "RegistrationExecutionApprovalConsumption" (
  "id" TEXT NOT NULL,
  "approvalId" TEXT NOT NULL,
  "executionKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "consumedAt" TIMESTAMP(3),
  CONSTRAINT "RegistrationExecutionApprovalConsumption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationExecutionApprovalConsumption_approvalId_key" ON "RegistrationExecutionApprovalConsumption"("approvalId");
CREATE UNIQUE INDEX "RegistrationExecutionApprovalConsumption_executionKey_key" ON "RegistrationExecutionApprovalConsumption"("executionKey");
CREATE INDEX "RegistrationExecutionApprovalConsumption_status_reservedAt_idx" ON "RegistrationExecutionApprovalConsumption"("status", "reservedAt");
ALTER TABLE "RegistrationExecutionApprovalConsumption" ADD CONSTRAINT "RegistrationExecutionApprovalConsumption_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "RegistrationExecutionApproval"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_registration_execution_approval_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Registration execution approvals are immutable'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "RegistrationExecutionApproval_immutable" BEFORE UPDATE OR DELETE ON "RegistrationExecutionApproval"
  FOR EACH ROW EXECUTE FUNCTION "prevent_registration_execution_approval_mutation"();
