-- A durable receipt keeps exact reservation provenance immutable; the adjacent
-- lifecycle row is intentionally the only mutable state machine.
CREATE TABLE "RegistrationMailReservationReceipt" (
  "id" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "manifestHash" TEXT NOT NULL,
  "authorityHash" TEXT NOT NULL,
  "snapshotHash" TEXT NOT NULL,
  "registrationPlanHash" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "mailboxBindingHash" TEXT NOT NULL,
  "emailAccountId" TEXT NOT NULL,
  "recipientHash" TEXT NOT NULL,
  "executionOperationHash" TEXT NOT NULL,
  "purposeRevision" TEXT NOT NULL,
  "policyRevision" TEXT NOT NULL,
  "freshnessAfter" TIMESTAMP(3) NOT NULL,
  "allowedHosts" JSONB NOT NULL,
  "allowedHostsHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "reservationHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RegistrationMailReservationReceipt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationMailReservationReceipt_reservationHash_key" ON "RegistrationMailReservationReceipt"("reservationHash");
CREATE INDEX "RegistrationMailReservationReceipt_domain_registrationPlanHash_mailboxBindingHash_idx" ON "RegistrationMailReservationReceipt"("domain", "registrationPlanHash", "mailboxBindingHash");
CREATE INDEX "RegistrationMailReservationReceipt_executionOperationHash_expiresAt_idx" ON "RegistrationMailReservationReceipt"("executionOperationHash", "expiresAt");

CREATE TABLE "RegistrationMailReservationLifecycle" (
  "id" TEXT NOT NULL,
  "receiptId" TEXT NOT NULL,
  "executionOperationHash" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "brokerReservationId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "expiredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RegistrationMailReservationLifecycle_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RegistrationMailReservationLifecycle_receiptId_key" ON "RegistrationMailReservationLifecycle"("receiptId");
CREATE UNIQUE INDEX "RegistrationMailReservationLifecycle_brokerReservationId_key" ON "RegistrationMailReservationLifecycle"("brokerReservationId");
CREATE INDEX "RegistrationMailReservationLifecycle_executionOperationHash_status_expiresAt_idx" ON "RegistrationMailReservationLifecycle"("executionOperationHash", "status", "expiresAt");
CREATE UNIQUE INDEX "RegistrationMailReservationLifecycle_one_live_operation"
  ON "RegistrationMailReservationLifecycle"("executionOperationHash")
  WHERE "status" IN ('RESERVING', 'ACTIVE');
ALTER TABLE "RegistrationMailReservationLifecycle" ADD CONSTRAINT "RegistrationMailReservationLifecycle_receiptId_fkey"
  FOREIGN KEY ("receiptId") REFERENCES "RegistrationMailReservationReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RegistrationMailReservationReceipt" ADD CONSTRAINT "RegistrationMailReservationReceipt_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RegistrationMailReservationReceipt" ADD CONSTRAINT "RegistrationMailReservationReceipt_emailAccountId_fkey"
  FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_registration_mail_reservation_receipt_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Registration mail reservation receipts are immutable'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "RegistrationMailReservationReceipt_immutable"
  BEFORE UPDATE OR DELETE ON "RegistrationMailReservationReceipt"
  FOR EACH ROW EXECUTE FUNCTION "prevent_registration_mail_reservation_receipt_mutation"();

CREATE FUNCTION "guard_registration_mail_reservation_lifecycle"() RETURNS trigger AS $$
BEGIN
  IF NEW."id" <> OLD."id"
    OR NEW."receiptId" <> OLD."receiptId"
    OR NEW."executionOperationHash" <> OLD."executionOperationHash"
    OR NEW."expiresAt" <> OLD."expiresAt"
    OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'Registration mail reservation lifecycle provenance is immutable';
  END IF;
  IF OLD."status" <> 'RESERVING' AND OLD."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Registration mail reservation lifecycle is terminal';
  END IF;
  IF NEW."status" NOT IN ('ACTIVE', 'CONSUMED', 'CANCELLED', 'EXPIRED') THEN
    RAISE EXCEPTION 'Registration mail reservation lifecycle transition is invalid';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "RegistrationMailReservationLifecycle_guard"
  BEFORE UPDATE ON "RegistrationMailReservationLifecycle"
  FOR EACH ROW EXECUTE FUNCTION "guard_registration_mail_reservation_lifecycle"();
