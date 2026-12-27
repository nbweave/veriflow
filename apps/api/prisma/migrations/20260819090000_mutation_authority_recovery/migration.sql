-- Make the one-shot execution-consumption lifecycle explicit. Existing rows
-- are RESERVED; the new terminal states are used by canonical settlement and
-- fail-closed recovery of ambiguous mutation dispatch windows.
ALTER TABLE "RegistrationExecutionApprovalConsumption"
  ADD CONSTRAINT "RegistrationExecutionApprovalConsumption_status_check"
  CHECK ("status" IN ('RESERVED', 'CONSUMED', 'CANCELLED', 'QUARANTINED'));

CREATE INDEX "RegistrationExecutionApprovalConsumption_mutationIntentId_idx"
  ON "RegistrationExecutionApprovalConsumption"("mutationIntentId");
