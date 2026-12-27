-- VNext adapters require an explicit operator approval before routing.
-- No existing adapter or binding is grandfathered by this migration.
CREATE TABLE "VNextAdapterApproval" (
  "id" TEXT NOT NULL,
  "adapterVersionId" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "contractHash" TEXT NOT NULL,
  "candidateRef" TEXT NOT NULL,
  "publicEvidenceId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "approvedByUserId" TEXT NOT NULL,
  "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedByUserId" TEXT,
  "revokedAt" TIMESTAMP(3),
  "revocationReason" TEXT,
  CONSTRAINT "VNextAdapterApproval_reason_check" CHECK (char_length("reason") BETWEEN 3 AND 1000),
  CONSTRAINT "VNextAdapterApproval_domain_check" CHECK ("domain" = lower("domain") AND char_length("domain") BETWEEN 1 AND 253),
  CONSTRAINT "VNextAdapterApproval_revocation_check" CHECK (
    ("revokedByUserId" IS NULL AND "revokedAt" IS NULL AND "revocationReason" IS NULL)
    OR ("revokedByUserId" IS NOT NULL AND "revokedAt" IS NOT NULL AND char_length("revocationReason") BETWEEN 3 AND 1000)
  ),
  CONSTRAINT "VNextAdapterApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "VNextAdapterApproval_adapterVersionId_key" ON "VNextAdapterApproval"("adapterVersionId");
CREATE UNIQUE INDEX "VNextAdapterApproval_one_active_domain_key" ON "VNextAdapterApproval"("domain") WHERE "revokedAt" IS NULL;
CREATE INDEX "VNextAdapterApproval_domain_revokedAt_idx" ON "VNextAdapterApproval"("domain", "revokedAt");
CREATE INDEX "VNextAdapterApproval_approvedAt_idx" ON "VNextAdapterApproval"("approvedAt");

ALTER TABLE "VNextAdapterApproval" ADD CONSTRAINT "VNextAdapterApproval_adapterVersionId_fkey"
  FOREIGN KEY ("adapterVersionId") REFERENCES "AdapterVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextAdapterApproval" ADD CONSTRAINT "VNextAdapterApproval_approvedByUserId_fkey"
  FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VNextAdapterApproval" ADD CONSTRAINT "VNextAdapterApproval_revokedByUserId_fkey"
  FOREIGN KEY ("revokedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION "prevent_approved_vnext_adapter_version_rewrite"()
RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "VNextAdapterApproval" WHERE "adapterVersionId" = OLD."id")
    AND (NEW."adapterId", NEW."version", NEW."contract", NEW."sourceLane")
      IS DISTINCT FROM (OLD."adapterId", OLD."version", OLD."contract", OLD."sourceLane") THEN
    RAISE EXCEPTION 'APPROVED_VNEXT_ADAPTER_VERSION_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AdapterVersion_approved_vnext_immutable"
BEFORE UPDATE ON "AdapterVersion"
FOR EACH ROW EXECUTE FUNCTION "prevent_approved_vnext_adapter_version_rewrite"();
