-- Additive durable memory for safe terminal read-only observations.
CREATE TABLE "TerminalReadonlyObservationArtifact" (
  "id" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "canonicalDomain" TEXT NOT NULL,
  "researchBatchId" TEXT,
  "researchBatchDomainResultId" TEXT,
  "sourceIdentity" TEXT NOT NULL,
  "terminalClassification" "ResearchTerminalStatus" NOT NULL,
  "terminalReasonCode" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL DEFAULT 'terminal-readonly-observation-artifact-v1',
  "observationVersion" TEXT NOT NULL DEFAULT 'research-batch-observation-v1',
  "startedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3) NOT NULL,
  "counters" JSONB NOT NULL DEFAULT '{}',
  "requestedUrls" JSONB NOT NULL DEFAULT '[]',
  "successfulUrls" JSONB NOT NULL DEFAULT '[]',
  "failureSummaries" JSONB NOT NULL DEFAULT '[]',
  "policyMetadata" JSONB NOT NULL DEFAULT '{}',
  "authBoundaryMetadata" JSONB NOT NULL DEFAULT '{}',
  "partialFacts" JSONB NOT NULL DEFAULT '[]',
  "sanitizedObservations" JSONB NOT NULL DEFAULT '{}',
  "contentHashes" JSONB NOT NULL DEFAULT '{}',
  "provenance" JSONB NOT NULL DEFAULT '{}',
  "artifactHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TerminalReadonlyObservationArtifact_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TerminalReadonlyObservationArtifact_researchBatchDomainResultId_key" ON "TerminalReadonlyObservationArtifact"("researchBatchDomainResultId");
CREATE UNIQUE INDEX "TerminalReadonlyObservationArtifact_artifactHash_key" ON "TerminalReadonlyObservationArtifact"("artifactHash");
CREATE INDEX "TerminalReadonlyObservationArtifact_domain_createdAt_idx" ON "TerminalReadonlyObservationArtifact"("domain", "createdAt");
CREATE INDEX "TerminalReadonlyObservationArtifact_terminalClassification_createdAt_idx" ON "TerminalReadonlyObservationArtifact"("terminalClassification", "createdAt");
CREATE INDEX "TerminalReadonlyObservationArtifact_sourceIdentity_idx" ON "TerminalReadonlyObservationArtifact"("sourceIdentity");

ALTER TABLE "TerminalReadonlyObservationArtifact" ADD CONSTRAINT "TerminalReadonlyObservationArtifact_researchBatchId_fkey"
  FOREIGN KEY ("researchBatchId") REFERENCES "ResearchBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TerminalReadonlyObservationArtifact" ADD CONSTRAINT "TerminalReadonlyObservationArtifact_researchBatchDomainResultId_fkey"
  FOREIGN KEY ("researchBatchDomainResultId") REFERENCES "ResearchBatchDomainResult"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_terminal_readonly_observation_artifact_mutation"() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'TerminalReadonlyObservationArtifact is immutable'; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "TerminalReadonlyObservationArtifact_immutable"
  BEFORE UPDATE OR DELETE ON "TerminalReadonlyObservationArtifact"
  FOR EACH ROW EXECUTE FUNCTION "prevent_terminal_readonly_observation_artifact_mutation"();
