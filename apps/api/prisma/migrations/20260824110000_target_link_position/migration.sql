BEGIN;

LOCK TABLE "Project" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE "TargetLink" IN ACCESS EXCLUSIVE MODE;

ALTER TABLE "TargetLink" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Project" AS project
    WHERE EXISTS (
      SELECT 1
      FROM "TargetLink" AS target
      WHERE target."projectId" = project."id"
    )
      AND NOT EXISTS (
        SELECT 1
        FROM "TargetLink" AS target
        WHERE target."projectId" = project."id"
          AND target."url" = project."targetUrl"
      )
  ) THEN
    RAISE EXCEPTION 'TargetLink position backfill blocked: Project.targetUrl has no matching TargetLink';
  END IF;
END $$;

WITH ranked AS (
  SELECT
    target."id",
    ROW_NUMBER() OVER (
      PARTITION BY target."projectId"
      ORDER BY
        CASE WHEN target."url" = project."targetUrl" THEN 0 ELSE 1 END,
        target."createdAt" ASC,
        target."id" ASC
    ) - 1 AS "position"
  FROM "TargetLink" AS target
  INNER JOIN "Project" AS project ON project."id" = target."projectId"
)
UPDATE "TargetLink" AS target
SET "position" = ranked."position"
FROM ranked
WHERE target."id" = ranked."id";

CREATE UNIQUE INDEX "TargetLink_projectId_position_key" ON "TargetLink"("projectId", "position");

COMMIT;
