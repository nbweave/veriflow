-- Explicit, append-only qualification and authoritative evidence selection.
CREATE TYPE "EvidenceQualificationVerdict" AS ENUM ('ACCEPTED', 'REJECTED');

CREATE TABLE "EvidenceQualification" (
  "id" TEXT NOT NULL,
  "packageId" TEXT NOT NULL,
  "packageHash" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "verdict" "EvidenceQualificationVerdict" NOT NULL,
  "reasonCode" TEXT NOT NULL,
  "reasonDetail" TEXT,
  "extractorVersion" TEXT NOT NULL,
  "validatorRevision" TEXT NOT NULL,
  "sourceContentHash" TEXT,
  "sourceIdentity" TEXT,
  "supersedingPackageId" TEXT,
  "supersedingPackageHash" TEXT,
  "runId" TEXT,
  "stepRunId" TEXT,
  "provenanceVersion" TEXT,
  "qualificationHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvidenceQualification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvidenceQualification_qualificationHash_key" ON "EvidenceQualification"("qualificationHash");
CREATE INDEX "EvidenceQualification_packageId_createdAt_idx" ON "EvidenceQualification"("packageId", "createdAt");
CREATE INDEX "EvidenceQualification_domain_createdAt_idx" ON "EvidenceQualification"("domain", "createdAt");

CREATE TABLE "AcceptedEvidenceManifest" (
  "id" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL DEFAULT 'accepted-evidence-manifest-v1',
  "packages" JSONB NOT NULL,
  "manifestHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AcceptedEvidenceManifest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AcceptedEvidenceManifest_manifestHash_key" ON "AcceptedEvidenceManifest"("manifestHash");
CREATE INDEX "AcceptedEvidenceManifest_domain_createdAt_idx" ON "AcceptedEvidenceManifest"("domain", "createdAt");

ALTER TABLE "EvidenceQualification" ADD CONSTRAINT "EvidenceQualification_packageId_fkey"
  FOREIGN KEY ("packageId") REFERENCES "SiteEvidencePackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EvidenceQualification" ADD CONSTRAINT "EvidenceQualification_supersedingPackageId_fkey"
  FOREIGN KEY ("supersedingPackageId") REFERENCES "SiteEvidencePackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EvidenceQualification" ADD CONSTRAINT "EvidenceQualification_runId_fkey"
  FOREIGN KEY ("runId") REFERENCES "EvidenceAcquisitionRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EvidenceQualification" ADD CONSTRAINT "EvidenceQualification_stepRunId_fkey"
  FOREIGN KEY ("stepRunId") REFERENCES "EvidenceAcquisitionStepRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_evidence_qualification_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Evidence qualification records are immutable'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "EvidenceQualification_immutable" BEFORE UPDATE OR DELETE ON "EvidenceQualification"
  FOR EACH ROW EXECUTE FUNCTION "prevent_evidence_qualification_mutation"();
CREATE TRIGGER "AcceptedEvidenceManifest_immutable" BEFORE UPDATE OR DELETE ON "AcceptedEvidenceManifest"
  FOR EACH ROW EXECUTE FUNCTION "prevent_evidence_qualification_mutation"();
