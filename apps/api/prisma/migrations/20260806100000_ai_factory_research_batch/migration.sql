-- AI Adapter Factory ResearchBatch: additive, anonymous, read-only evidence
-- acquisition. It creates no adapter, approval, account, job, run, or placement.
CREATE TYPE "ResearchBatchStatus" AS ENUM ('PENDING', 'RUNNING', 'STOPPED', 'COMPLETED');
CREATE TYPE "ResearchDomainWorkStatus" AS ENUM ('PENDING', 'RUNNING', 'TERMINAL');
CREATE TYPE "ResearchTerminalStatus" AS ENUM (
  'EVIDENCE_READY',
  'AUTHENTICATED_DISCOVERY_REQUIRED',
  'POLICY_REVIEW_REQUIRED',
  'HUMAN_GATE',
  'UNSUPPORTED_SITE',
  'TECHNICAL_BLOCKER'
);

ALTER TABLE "AnonymousSiteEnrichment"
  ADD COLUMN "visitedUrls" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "redirects" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "pageSummaries" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "frameworkHints" JSONB NOT NULL DEFAULT '[]';

CREATE TABLE "ResearchBatch" (
  "id" TEXT NOT NULL,
  "status" "ResearchBatchStatus" NOT NULL DEFAULT 'PENDING',
  "schemaVersion" TEXT NOT NULL DEFAULT 'research-batch-v1',
  "idempotencyKey" TEXT NOT NULL,
  "selectionHash" TEXT NOT NULL,
  "concurrency" INTEGER NOT NULL DEFAULT 2,
  "maxHttpRequests" INTEGER NOT NULL DEFAULT 60,
  "maxHttpRequestsPerDomain" INTEGER NOT NULL DEFAULT 6,
  "maxBrowserRequests" INTEGER NOT NULL DEFAULT 48,
  "maxBrowserRequestsPerDomain" INTEGER NOT NULL DEFAULT 12,
  "maxBrowserContexts" INTEGER NOT NULL DEFAULT 4,
  "maxBrowserContextsPerDomain" INTEGER NOT NULL DEFAULT 1,
  "leaseSeconds" INTEGER NOT NULL DEFAULT 120,
  "httpRequestsReserved" INTEGER NOT NULL DEFAULT 0,
  "httpRequestsUsed" INTEGER NOT NULL DEFAULT 0,
  "browserRequestsReserved" INTEGER NOT NULL DEFAULT 0,
  "browserRequestsUsed" INTEGER NOT NULL DEFAULT 0,
  "browserContextsReserved" INTEGER NOT NULL DEFAULT 0,
  "browserContextsUsed" INTEGER NOT NULL DEFAULT 0,
  "stopRequestedAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ResearchBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ResearchBatchDomainResult" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "ordinal" INTEGER NOT NULL,
  "domain" TEXT NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "workStatus" "ResearchDomainWorkStatus" NOT NULL DEFAULT 'PENDING',
  "phase" TEXT NOT NULL DEFAULT 'POLICY_PREFLIGHT',
  "terminalStatus" "ResearchTerminalStatus",
  "blockerCode" TEXT,
  "blockerDetail" JSONB,
  "selectionSnapshot" JSONB NOT NULL DEFAULT '{}',
  "httpEnrichmentId" TEXT,
  "browserObservationId" TEXT,
  "httpRequestsReserved" INTEGER NOT NULL DEFAULT 0,
  "httpRequestsUsed" INTEGER NOT NULL DEFAULT 0,
  "browserRequestsReserved" INTEGER NOT NULL DEFAULT 0,
  "browserRequestsUsed" INTEGER NOT NULL DEFAULT 0,
  "browserContextsReserved" INTEGER NOT NULL DEFAULT 0,
  "browserContextsUsed" INTEGER NOT NULL DEFAULT 0,
  "leaseOwner" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "resultHash" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ResearchBatchDomainResult_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SiteEvidencePackage" (
  "id" TEXT NOT NULL,
  "resultId" TEXT NOT NULL,
  "domain" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL DEFAULT 'site-evidence-package-v1',
  "terminalStatus" "ResearchTerminalStatus" NOT NULL,
  "visitedUrls" JSONB NOT NULL DEFAULT '[]',
  "redirects" JSONB NOT NULL DEFAULT '[]',
  "facts" JSONB NOT NULL DEFAULT '[]',
  "provenance" JSONB NOT NULL DEFAULT '{}',
  "counters" JSONB NOT NULL DEFAULT '{}',
  "packageHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SiteEvidencePackage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ResearchBatch_idempotencyKey_key" ON "ResearchBatch"("idempotencyKey");
CREATE INDEX "ResearchBatch_status_createdAt_idx" ON "ResearchBatch"("status", "createdAt");
CREATE UNIQUE INDEX "ResearchBatchDomainResult_batchId_domain_key" ON "ResearchBatchDomainResult"("batchId", "domain");
CREATE UNIQUE INDEX "ResearchBatchDomainResult_batchId_ordinal_key" ON "ResearchBatchDomainResult"("batchId", "ordinal");
CREATE INDEX "ResearchBatchDomainResult_batchId_workStatus_ordinal_idx" ON "ResearchBatchDomainResult"("batchId", "workStatus", "ordinal");
CREATE INDEX "ResearchBatchDomainResult_siteId_createdAt_idx" ON "ResearchBatchDomainResult"("siteId", "createdAt");
CREATE INDEX "ResearchBatchDomainResult_leaseExpiresAt_idx" ON "ResearchBatchDomainResult"("leaseExpiresAt");
CREATE UNIQUE INDEX "SiteEvidencePackage_resultId_key" ON "SiteEvidencePackage"("resultId");
CREATE UNIQUE INDEX "SiteEvidencePackage_packageHash_key" ON "SiteEvidencePackage"("packageHash");
CREATE INDEX "SiteEvidencePackage_domain_createdAt_idx" ON "SiteEvidencePackage"("domain", "createdAt");
CREATE INDEX "SiteEvidencePackage_terminalStatus_createdAt_idx" ON "SiteEvidencePackage"("terminalStatus", "createdAt");

ALTER TABLE "ResearchBatchDomainResult" ADD CONSTRAINT "ResearchBatchDomainResult_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "ResearchBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ResearchBatchDomainResult" ADD CONSTRAINT "ResearchBatchDomainResult_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SiteEvidencePackage" ADD CONSTRAINT "SiteEvidencePackage_resultId_fkey"
  FOREIGN KEY ("resultId") REFERENCES "ResearchBatchDomainResult"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_site_evidence_package_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SiteEvidencePackage is immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "SiteEvidencePackage_immutable"
  BEFORE UPDATE OR DELETE ON "SiteEvidencePackage"
  FOR EACH ROW EXECUTE FUNCTION "prevent_site_evidence_package_mutation"();
