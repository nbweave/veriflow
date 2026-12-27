-- Append-only, redacted ledger for authenticated read-only discovery. No
-- existing run, approval, credential or legacy execution data is modified.
CREATE TABLE "PlatformDiscoveryPageObservation" (
  "id" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "finalUrl" TEXT NOT NULL,
  "httpStatus" INTEGER,
  "evidence" JSONB NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformDiscoveryPageObservation_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlatformDiscoveryEvidence" (
  "id" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "pageObservationId" TEXT,
  "kind" TEXT NOT NULL,
  "pageUrl" TEXT NOT NULL,
  "evidenceHash" TEXT NOT NULL,
  "roleOrType" TEXT,
  "sanitizedLabel" TEXT,
  "observedControl" TEXT,
  "mutationRequired" BOOLEAN NOT NULL DEFAULT false,
  "schemaVersion" TEXT NOT NULL DEFAULT 'authenticated-discovery-v1',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformDiscoveryEvidence_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlatformDiscoveryPageObservation_runId_sequence_key" ON "PlatformDiscoveryPageObservation"("runId", "sequence");
CREATE UNIQUE INDEX "PlatformDiscoveryPageObservation_runId_evidenceHash_key" ON "PlatformDiscoveryPageObservation"("runId", "evidenceHash");
CREATE INDEX "PlatformDiscoveryPageObservation_runId_createdAt_idx" ON "PlatformDiscoveryPageObservation"("runId", "createdAt");
CREATE UNIQUE INDEX "PlatformDiscoveryEvidence_runId_evidenceHash_key" ON "PlatformDiscoveryEvidence"("runId", "evidenceHash");
CREATE INDEX "PlatformDiscoveryEvidence_runId_kind_createdAt_idx" ON "PlatformDiscoveryEvidence"("runId", "kind", "createdAt");
ALTER TABLE "PlatformDiscoveryPageObservation" ADD CONSTRAINT "PlatformDiscoveryPageObservation_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformDiscoveryRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PlatformDiscoveryEvidence" ADD CONSTRAINT "PlatformDiscoveryEvidence_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PlatformDiscoveryRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
