-- Additive, local-sandbox-only validation records. No Adapter, PlatformRun,
-- account, job or production execution relationship is created.
CREATE TYPE "AiSyntheticSandboxFamily" AS ENUM ('registration', 'magic_link', 'placement');
CREATE TYPE "AiSyntheticSandboxStatus" AS ENUM ('needs_review', 'approved', 'passed', 'failed_selector', 'failed_assertion', 'blocked_human_gate', 'blocked_security', 'runtime_error');

CREATE TABLE "AiSyntheticSandboxValidation" (
    "id" TEXT NOT NULL,
    "sourceDraftId" TEXT NOT NULL,
  "fixtureFamily" "AiSyntheticSandboxFamily" NOT NULL,
  "fixtureId" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "promptVersion" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "proposal" JSONB NOT NULL,
  "materializedContract" JSONB NOT NULL,
  "evidenceCoverage" DOUBLE PRECISION NOT NULL,
  "finalConfidence" DOUBLE PRECISION NOT NULL,
  "actionCount" INTEGER NOT NULL,
  "aiCalls" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "repairRequired" BOOLEAN NOT NULL DEFAULT false,
  "status" "AiSyntheticSandboxStatus" NOT NULL DEFAULT 'needs_review',
  "actionTimeline" JSONB NOT NULL DEFAULT '[]',
  "diagnostics" JSONB NOT NULL DEFAULT '{}',
  "runtimeMs" INTEGER,
  "screenshotPath" TEXT,
  "tracePath" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AiSyntheticSandboxValidation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiSyntheticSandboxValidation_sourceDraftId_key" ON "AiSyntheticSandboxValidation"("sourceDraftId");
CREATE INDEX "AiSyntheticSandboxValidation_fixtureFamily_createdAt_idx" ON "AiSyntheticSandboxValidation"("fixtureFamily", "createdAt");
CREATE INDEX "AiSyntheticSandboxValidation_status_createdAt_idx" ON "AiSyntheticSandboxValidation"("status", "createdAt");
