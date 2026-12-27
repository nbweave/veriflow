CREATE TYPE "CrowdDispatchState" AS ENUM (
  'blocked',
  'ready',
  'dispatching',
  'dispatched',
  'cancelled',
  'dead_letter'
);

CREATE TABLE "CrowdDispatchOutbox" (
  "id" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "approvalId" TEXT NOT NULL,
  "state" "CrowdDispatchState" NOT NULL DEFAULT 'blocked',
  "adapterKey" TEXT,
  "action" "CrowdOpportunityAction" NOT NULL,
  "payload" JSONB NOT NULL,
  "snapshotHash" TEXT NOT NULL,
  "dedupeKey" TEXT NOT NULL,
  "blockedReasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "availableAt" TIMESTAMP(3),
  "dispatchedAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "CrowdDispatchOutbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CrowdDispatchOutbox_approvalId_key" ON "CrowdDispatchOutbox"("approvalId");
CREATE UNIQUE INDEX "CrowdDispatchOutbox_dedupeKey_key" ON "CrowdDispatchOutbox"("dedupeKey");
CREATE INDEX "CrowdDispatchOutbox_planId_state_createdAt_idx" ON "CrowdDispatchOutbox"("planId", "state", "createdAt");
CREATE INDEX "CrowdDispatchOutbox_state_availableAt_idx" ON "CrowdDispatchOutbox"("state", "availableAt");

ALTER TABLE "CrowdDispatchOutbox"
  ADD CONSTRAINT "CrowdDispatchOutbox_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "CrowdPlacementPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CrowdDispatchOutbox"
  ADD CONSTRAINT "CrowdDispatchOutbox_approvalId_fkey"
  FOREIGN KEY ("approvalId") REFERENCES "ForumApproval"("id") ON DELETE CASCADE ON UPDATE CASCADE;
