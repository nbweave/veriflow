ALTER TYPE "JobStatus" ADD VALUE IF NOT EXISTS 'dead_letter';

CREATE TYPE "LegacyHistoryKind" AS ENUM ('placement', 'error');
CREATE TYPE "LegacyImportStatus" AS ENUM ('staged', 'imported', 'needs_mapping', 'rejected');

CREATE TABLE "LegacyHistoryRecord" (
    "id" TEXT NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "kind" "LegacyHistoryKind" NOT NULL,
    "status" "LegacyImportStatus" NOT NULL DEFAULT 'staged',
    "domain" TEXT,
    "projectNumber" TEXT,
    "targetUrl" TEXT,
    "placedUrl" TEXT,
    "anchor" TEXT,
    "stage" TEXT,
    "message" TEXT,
    "artifactPath" TEXT,
    "raw" JSONB NOT NULL,
    "placementId" TEXT,
    "errorRecordId" TEXT,
    "importedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LegacyHistoryRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LegacyHistoryRecord_sourceRef_key" ON "LegacyHistoryRecord"("sourceRef");
CREATE INDEX "LegacyHistoryRecord_kind_status_idx" ON "LegacyHistoryRecord"("kind", "status");
CREATE INDEX "LegacyHistoryRecord_domain_idx" ON "LegacyHistoryRecord"("domain");
