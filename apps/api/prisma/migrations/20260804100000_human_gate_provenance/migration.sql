-- Phase 6B: additive, immutable human-gate provenance. No legacy Site flag,
-- candidate status, account, adapter, queue or execution table is modified.
CREATE TABLE "HumanGateProvenance" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT,
  "observedAt" TIMESTAMP(3),
  "normalizedValue" TEXT NOT NULL,
  "confidence" DOUBLE PRECISION NOT NULL,
  "verificationLevel" TEXT NOT NULL,
  "evidenceHash" TEXT,
  "reason" TEXT NOT NULL,
  "observed" BOOLEAN NOT NULL DEFAULT false,
  "blocksObservation" BOOLEAN NOT NULL DEFAULT false,
  "blocksDraft" BOOLEAN NOT NULL DEFAULT false,
  "blocksSandbox" BOOLEAN NOT NULL DEFAULT false,
  "blocksExecution" BOOLEAN NOT NULL DEFAULT false,
  "provenanceHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HumanGateProvenance_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "HumanGateProvenance_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "HumanGateProvenance_provenanceHash_key" ON "HumanGateProvenance"("provenanceHash");
CREATE INDEX "HumanGateProvenance_siteId_createdAt_idx" ON "HumanGateProvenance"("siteId", "createdAt");
CREATE INDEX "HumanGateProvenance_state_verificationLevel_idx" ON "HumanGateProvenance"("state", "verificationLevel");
