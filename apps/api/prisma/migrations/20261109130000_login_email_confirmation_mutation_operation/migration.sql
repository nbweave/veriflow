-- Root2692 login e-mail confirmation: admission records the login's one
-- confirmation as a PlacementMutationIntent with operation
-- 'LOGIN_EMAIL_CONFIRMATION_SUBMIT', but the m1 operation check allows only
-- the four original operations. Against that check such an insert fails with
-- SQLSTATE 23514, which Prisma reports as an unknown request error without a
-- code (reproduced locally on a disposable database). This source mismatch
-- matches the live admit failure's diagnostic. Whether the live database still
-- has this exact check, and which statement failed live, were not observed.
--
-- Widening only: every existing row already satisfies the old check. The check
-- is replaced in ONE statement, so a failed ADD cannot leave the table without
-- it, however a runner batches statements. Like the other checks on this
-- table, it lives only in migration SQL.
ALTER TABLE "PlacementMutationIntent"
  DROP CONSTRAINT "PlacementMutationIntent_operation_check",
  ADD CONSTRAINT "PlacementMutationIntent_operation_check"
  CHECK ("operation" IN ('REGISTRATION_SUBMIT', 'EMAIL_VERIFICATION_SUBMIT', 'LOGIN_SUBMIT', 'PLACEMENT_WRITE', 'LOGIN_EMAIL_CONFIRMATION_SUBMIT'));
