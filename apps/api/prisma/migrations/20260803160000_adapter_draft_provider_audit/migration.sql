-- Additive audit metadata for review-only Responses drafts. These columns do
-- not authorize sandbox or production execution and contain no prompt/body.
ALTER TABLE "AdapterDraft"
  ADD COLUMN "providerRequestId" TEXT,
  ADD COLUMN "providerClientRequestId" TEXT,
  ADD COLUMN "providerDurationMs" INTEGER,
  ADD COLUMN "qualityMetrics" JSONB;
