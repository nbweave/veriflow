-- Additive product ownership link. Existing standalone conveyors remain valid;
-- project-created conveyors must bind both the run and its deterministic slot.
CREATE TYPE "ProjectRunExecutionOwner" AS ENUM ('legacy', 'vnext', 'crowd');

ALTER TABLE "ProjectRun"
  ADD COLUMN "executionOwner" "ProjectRunExecutionOwner" NOT NULL DEFAULT 'legacy',
  ADD COLUMN "executionAdmittedAt" TIMESTAMP(3),
  ADD COLUMN "executionReconciledAt" TIMESTAMP(3);

UPDATE "ProjectRun" AS run
SET "executionOwner" = 'crowd'
FROM "Project" AS project
WHERE run."projectId" = project."id"
  AND project."placementWorkflow" = 'forum_approval';

ALTER TABLE "PlacementConveyor"
  DROP CONSTRAINT "PlacementConveyor_status_check",
  ADD CONSTRAINT "PlacementConveyor_status_check"
  CHECK ("status" IN ('ADMISSION_PENDING', 'RUNNING', 'STOP_REQUESTED', 'STOPPED', 'COMPLETED'));

ALTER TABLE "PlacementConveyor"
  ADD COLUMN "projectRunId" TEXT,
  ADD COLUMN "projectRunSlot" INTEGER;

ALTER TABLE "PlacementConveyor"
  ADD CONSTRAINT "PlacementConveyor_projectRunId_fkey"
  FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PlacementConveyor"
  ADD CONSTRAINT "PlacementConveyor_project_run_slot_pair_check"
  CHECK (
    ("projectRunId" IS NULL AND "projectRunSlot" IS NULL)
    OR ("projectRunId" IS NOT NULL AND "projectRunSlot" IS NOT NULL AND "projectRunSlot" >= 0)
  );

CREATE UNIQUE INDEX "PlacementConveyor_projectRunId_projectRunSlot_key"
  ON "PlacementConveyor"("projectRunId", "projectRunSlot");

CREATE INDEX "PlacementConveyor_projectRunId_status_idx"
  ON "PlacementConveyor"("projectRunId", "status");

CREATE INDEX "ProjectRun_executionOwner_status_executionReconciledAt_idx"
  ON "ProjectRun"("executionOwner", "status", "executionReconciledAt");

-- Project ownership is part of the frozen source intent. It must never be
-- rebound after admission, even between two otherwise valid project runs.
CREATE OR REPLACE FUNCTION "guard_placement_conveyor_policy"() RETURNS trigger AS $$
BEGIN
  IF NEW."idempotencyKey" <> OLD."idempotencyKey"
    OR NEW."intakeBatchId" <> OLD."intakeBatchId"
    OR NEW."targetLinkId" <> OLD."targetLinkId"
    OR NEW."concurrency" <> OLD."concurrency"
    OR NEW."inputDomains" <> OLD."inputDomains"
    OR NEW."policy" <> OLD."policy"
    OR NEW."createdAt" <> OLD."createdAt"
    OR NEW."projectRunId" IS DISTINCT FROM OLD."projectRunId"
    OR NEW."projectRunSlot" IS DISTINCT FROM OLD."projectRunSlot" THEN
    RAISE EXCEPTION 'Placement conveyor policy, source intent, and project ownership are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
