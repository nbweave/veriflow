ALTER TABLE "CrowdPlacementPlan"
  ADD COLUMN "collectionRequest" JSONB,
  ADD COLUMN "collectionQueuedAt" TIMESTAMP(3),
  ADD COLUMN "collectionStartedAt" TIMESTAMP(3),
  ADD COLUMN "collectionFinishedAt" TIMESTAMP(3);

CREATE INDEX "CrowdPlacementPlan_statusReason_collectionQueuedAt_idx"
  ON "CrowdPlacementPlan"("statusReason", "collectionQueuedAt");

ALTER TABLE "ForumApproval"
  ADD COLUMN "requestDigest" TEXT;
