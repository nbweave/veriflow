-- AI Adapter Factory Reasoner: additive, immutable, execution-free reports.
-- No relation to adapters, approvals, jobs, runs, accounts, or placements.
CREATE TABLE "AiReasoningReport" (
  "id" TEXT NOT NULL,
  "reasoningKey" TEXT NOT NULL,
  "reportHash" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "snapshotHash" TEXT NOT NULL,
  "draftHash" TEXT NOT NULL,
  "planHash" TEXT NOT NULL,
  "siteEvidencePackageHash" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "promptVersion" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "providerRequestId" TEXT,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "report" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiReasoningReport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiReasoningReport_reasoningKey_key" ON "AiReasoningReport"("reasoningKey");
CREATE UNIQUE INDEX "AiReasoningReport_reportHash_key" ON "AiReasoningReport"("reportHash");
CREATE INDEX "AiReasoningReport_domain_createdAt_idx" ON "AiReasoningReport"("domain", "createdAt");
CREATE INDEX "AiReasoningReport_status_createdAt_idx" ON "AiReasoningReport"("status", "createdAt");
CREATE INDEX "AiReasoningReport_snapshotHash_draftHash_planHash_idx" ON "AiReasoningReport"("snapshotHash", "draftHash", "planHash");

CREATE FUNCTION "prevent_ai_reasoning_report_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AiReasoningReport is immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "AiReasoningReport_immutable"
  BEFORE UPDATE OR DELETE ON "AiReasoningReport"
  FOR EACH ROW EXECUTE FUNCTION "prevent_ai_reasoning_report_mutation"();
