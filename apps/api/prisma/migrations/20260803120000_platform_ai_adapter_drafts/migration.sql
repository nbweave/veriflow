-- Additive, review-only storage. No Adapter/AdapterVersion is created from a draft.
CREATE TYPE "AdapterDraftStatus" AS ENUM ('draft', 'invalid', 'needs_review', 'approved_for_sandbox', 'rejected');

CREATE TABLE "AdapterDraft" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "sourceFingerprintVersion" INTEGER NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "promptVersion" TEXT NOT NULL,
  "proposedContract" JSONB NOT NULL,
  "proposedDsl" JSONB NOT NULL,
  "confidence" DOUBLE PRECISION NOT NULL,
  "assumptions" JSONB NOT NULL,
  "missingInformation" JSONB NOT NULL,
  "humanGates" JSONB NOT NULL,
  "schemaValidation" JSONB NOT NULL,
  "securityValidation" JSONB NOT NULL,
  "inputTokens" INTEGER NOT NULL DEFAULT 0,
  "outputTokens" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "status" "AdapterDraftStatus" NOT NULL DEFAULT 'needs_review',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdapterDraft_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdapterDraft_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AdapterDraft_idempotencyKey_key" ON "AdapterDraft"("idempotencyKey");
CREATE INDEX "AdapterDraft_siteId_createdAt_idx" ON "AdapterDraft"("siteId", "createdAt");
CREATE INDEX "AdapterDraft_status_createdAt_idx" ON "AdapterDraft"("status", "createdAt");
