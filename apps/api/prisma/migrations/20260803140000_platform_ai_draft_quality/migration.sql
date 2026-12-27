-- Additive Phase 4B review-only quality records. They never create an Adapter.
CREATE TYPE "AdapterDraftReviewVerdict" AS ENUM ('usable_for_local_fixture', 'needs_enrichment', 'insufficient_information', 'unsafe', 'irrelevant_candidate');
CREATE TYPE "AdapterDraftSandboxStatus" AS ENUM ('passed', 'failed_schema', 'failed_selector', 'failed_assertion', 'blocked_human_gate', 'blocked_security');

ALTER TABLE "AdapterDraft"
  ADD COLUMN "modelConfidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "evidenceCoverage" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "validationScore" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "finalConfidence" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "enrichment" JSONB,
  ADD COLUMN "enrichmentHash" TEXT;

CREATE TABLE "AdapterDraftReview" (
  "id" TEXT NOT NULL, "draftId" TEXT NOT NULL, "reviewer" TEXT NOT NULL,
  "verdict" "AdapterDraftReviewVerdict" NOT NULL, "fieldIssues" JSONB NOT NULL,
  "missingInformation" JSONB NOT NULL, "securityIssues" JSONB NOT NULL,
  "suggestedCorrections" JSONB NOT NULL, "promptVersion" TEXT NOT NULL,
  "modelComparison" JSONB, "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterDraftReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdapterDraftReview_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "AdapterDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AdapterDraftReview_draftId_reviewedAt_idx" ON "AdapterDraftReview"("draftId", "reviewedAt");
CREATE INDEX "AdapterDraftReview_verdict_reviewedAt_idx" ON "AdapterDraftReview"("verdict", "reviewedAt");

CREATE TABLE "AdapterDraftSandboxResult" (
  "id" TEXT NOT NULL, "draftId" TEXT NOT NULL, "status" "AdapterDraftSandboxStatus" NOT NULL,
  "actionResults" JSONB NOT NULL, "screenshotPath" TEXT, "tracePath" TEXT, "finalUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdapterDraftSandboxResult_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdapterDraftSandboxResult_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "AdapterDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AdapterDraftSandboxResult_draftId_createdAt_idx" ON "AdapterDraftSandboxResult"("draftId", "createdAt");
