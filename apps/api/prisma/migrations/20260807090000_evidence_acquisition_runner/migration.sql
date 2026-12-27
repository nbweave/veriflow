-- Bounded evidence acquisition: additive append-only run ledger and package lineage.
ALTER TABLE "SiteEvidencePackage" ALTER COLUMN "resultId" DROP NOT NULL;
ALTER TABLE "SiteEvidencePackage" ADD COLUMN "acquisitionRunId" TEXT;

CREATE TABLE "EvidenceAcquisitionPlanRecord" (
  "id" TEXT NOT NULL, "planHash" TEXT NOT NULL, "domain" TEXT NOT NULL, "plan" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvidenceAcquisitionPlanRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvidenceAcquisitionPlanRecord_planHash_key" ON "EvidenceAcquisitionPlanRecord"("planHash");
CREATE INDEX "EvidenceAcquisitionPlanRecord_domain_createdAt_idx" ON "EvidenceAcquisitionPlanRecord"("domain", "createdAt");

CREATE TABLE "EvidenceAcquisitionRun" (
  "id" TEXT NOT NULL, "planId" TEXT NOT NULL, "runKey" TEXT NOT NULL, "status" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3),
  "counters" JSONB NOT NULL DEFAULT '{}', "resultHash" TEXT,
  CONSTRAINT "EvidenceAcquisitionRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvidenceAcquisitionRun_runKey_key" ON "EvidenceAcquisitionRun"("runKey");
CREATE INDEX "EvidenceAcquisitionRun_planId_startedAt_idx" ON "EvidenceAcquisitionRun"("planId", "startedAt");

CREATE TABLE "EvidenceAcquisitionStepRun" (
  "id" TEXT NOT NULL, "runId" TEXT NOT NULL, "stepId" TEXT NOT NULL, "stepOrder" INTEGER NOT NULL,
  "stepType" TEXT NOT NULL, "stepIndex" INTEGER NOT NULL, "requestedUrl" TEXT NOT NULL, "finalUrl" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL, "finishedAt" TIMESTAMP(3) NOT NULL, "durationMs" INTEGER NOT NULL,
  "httpStatus" INTEGER, "contentType" TEXT, "evidenceBytes" INTEGER NOT NULL DEFAULT 0, "contentHash" TEXT,
  "outcome" TEXT NOT NULL, "failureCode" TEXT, "source" TEXT NOT NULL, "evidencePackageId" TEXT,
  "provenance" JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT "EvidenceAcquisitionStepRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvidenceAcquisitionStepRun_runId_stepId_stepIndex_key" ON "EvidenceAcquisitionStepRun"("runId", "stepId", "stepIndex");
CREATE UNIQUE INDEX "EvidenceAcquisitionStepRun_evidencePackageId_key" ON "EvidenceAcquisitionStepRun"("evidencePackageId");
CREATE INDEX "EvidenceAcquisitionStepRun_runId_stepOrder_stepIndex_idx" ON "EvidenceAcquisitionStepRun"("runId", "stepOrder", "stepIndex");

CREATE TABLE "EvidenceAcquisitionArtifact" (
  "id" TEXT NOT NULL, "sourceIdentity" TEXT NOT NULL, "contentHash" TEXT NOT NULL, "packageId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "EvidenceAcquisitionArtifact_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EvidenceAcquisitionArtifact_packageId_key" ON "EvidenceAcquisitionArtifact"("packageId");
CREATE UNIQUE INDEX "EvidenceAcquisitionArtifact_sourceIdentity_contentHash_key" ON "EvidenceAcquisitionArtifact"("sourceIdentity", "contentHash");

ALTER TABLE "EvidenceAcquisitionRun" ADD CONSTRAINT "EvidenceAcquisitionRun_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "EvidenceAcquisitionPlanRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EvidenceAcquisitionStepRun" ADD CONSTRAINT "EvidenceAcquisitionStepRun_runId_fkey"
  FOREIGN KEY ("runId") REFERENCES "EvidenceAcquisitionRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EvidenceAcquisitionStepRun" ADD CONSTRAINT "EvidenceAcquisitionStepRun_evidencePackageId_fkey"
  FOREIGN KEY ("evidencePackageId") REFERENCES "SiteEvidencePackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SiteEvidencePackage" ADD CONSTRAINT "SiteEvidencePackage_acquisitionRunId_fkey"
  FOREIGN KEY ("acquisitionRunId") REFERENCES "EvidenceAcquisitionRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_evidence_acquisition_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Evidence acquisition records are immutable'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "EvidenceAcquisitionPlanRecord_immutable" BEFORE UPDATE OR DELETE ON "EvidenceAcquisitionPlanRecord"
  FOR EACH ROW EXECUTE FUNCTION "prevent_evidence_acquisition_mutation"();
CREATE TRIGGER "EvidenceAcquisitionStepRun_immutable" BEFORE UPDATE OR DELETE ON "EvidenceAcquisitionStepRun"
  FOR EACH ROW EXECUTE FUNCTION "prevent_evidence_acquisition_mutation"();
CREATE TRIGGER "EvidenceAcquisitionArtifact_immutable" BEFORE UPDATE OR DELETE ON "EvidenceAcquisitionArtifact"
  FOR EACH ROW EXECUTE FUNCTION "prevent_evidence_acquisition_mutation"();
