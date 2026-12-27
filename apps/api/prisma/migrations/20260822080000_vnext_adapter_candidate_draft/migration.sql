CREATE TYPE "VNextAdapterCandidateDraftStatus" AS ENUM ('GENERATING', 'DRAFT', 'STATIC_VALIDATED', 'INVALID', 'REJECTED', 'CANARY_ELIGIBLE');

CREATE TABLE "VNextAdapterCandidateDraft" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "acceptedEvidenceManifestId" TEXT NOT NULL,
    "manifestHash" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "attemptOrdinal" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "candidateRef" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "contract" JSONB NOT NULL,
    "validation" JSONB NOT NULL,
    "missingInformation" JSONB NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "providerRequestId" TEXT,
    "providerDurationMs" INTEGER,
    "generationLeaseToken" TEXT,
    "generationLeaseExpiresAt" TIMESTAMP(3),
    "status" "VNextAdapterCandidateDraftStatus" NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VNextAdapterCandidateDraft_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "VNextAdapterCandidateDraft_idempotencyKey_key" ON "VNextAdapterCandidateDraft"("idempotencyKey");
CREATE UNIQUE INDEX "VNextAdapterCandidateDraft_candidateRef_key" ON "VNextAdapterCandidateDraft"("candidateRef");
CREATE UNIQUE INDEX "VNextAdapterCandidateDraft_acceptedEvidenceManifestId_manifestHash_snapshotHash_promptVersion_attemptOrdinal_key" ON "VNextAdapterCandidateDraft"("acceptedEvidenceManifestId", "manifestHash", "snapshotHash", "promptVersion", "attemptOrdinal");
CREATE INDEX "VNextAdapterCandidateDraft_siteId_status_createdAt_idx" ON "VNextAdapterCandidateDraft"("siteId", "status", "createdAt");
CREATE INDEX "VNextAdapterCandidateDraft_status_generationLeaseExpiresAt_idx" ON "VNextAdapterCandidateDraft"("status", "generationLeaseExpiresAt");

ALTER TABLE "VNextAdapterCandidateDraft" ADD CONSTRAINT "VNextAdapterCandidateDraft_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
