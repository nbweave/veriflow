-- Phase 11: additive DB-only Discovery Factory ledger. This migration does
-- not backfill, schedule, or execute any discovery work.
CREATE TYPE "PlatformDiscoveryType" AS ENUM (
  'LOGIN_FORM',
  'LOGIN_MUTATION',
  'PLACEMENT_SURFACE',
  'PUBLIC_VERIFICATION',
  'PROFILE_SURFACE',
  'API_SURFACE'
);

CREATE TYPE "PlatformDiscoveryFactoryStatus" AS ENUM (
  'READY_FOR_DISCOVERY',
  'LOGIN_DISCOVERY',
  'PLACEMENT_DISCOVERY',
  'PUBLIC_DISCOVERY',
  'AI_COMPLETION',
  'REVIEW',
  'CANARY',
  'BLOCKED'
);

CREATE TABLE "PlatformDiscoveryFactoryRecord" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "discoveryType" "PlatformDiscoveryType" NOT NULL,
  "status" "PlatformDiscoveryFactoryStatus" NOT NULL DEFAULT 'READY_FOR_DISCOVERY',
  "idempotencyKey" TEXT NOT NULL,
  "estimatedCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "actualCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
  "utilityScore" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "coverageBefore" JSONB NOT NULL DEFAULT '{}',
  "coverageAfter" JSONB NOT NULL DEFAULT '{}',
  "evidenceReferences" JSONB NOT NULL DEFAULT '[]',
  "blockedReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "PlatformDiscoveryFactoryRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PlatformDiscoveryFactoryRecord_idempotencyKey_key" ON "PlatformDiscoveryFactoryRecord"("idempotencyKey");
CREATE INDEX "PlatformDiscoveryFactoryRecord_siteId_discoveryType_createdAt_idx" ON "PlatformDiscoveryFactoryRecord"("siteId", "discoveryType", "createdAt");
CREATE INDEX "PlatformDiscoveryFactoryRecord_status_utilityScore_idx" ON "PlatformDiscoveryFactoryRecord"("status", "utilityScore");
ALTER TABLE "PlatformDiscoveryFactoryRecord" ADD CONSTRAINT "PlatformDiscoveryFactoryRecord_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
