ALTER TABLE "Project"
  ADD COLUMN "maxBudgetUsd" DECIMAL(12, 6) NOT NULL DEFAULT 0.26;

ALTER TABLE "ProjectRun"
  ADD COLUMN "budgetMaxUsd" DECIMAL(12, 6) NOT NULL DEFAULT 0;

UPDATE "Project"
SET "maxBudgetUsd" = LEAST(100, GREATEST(0.26, "requiredLinks" * 0.26));

ALTER TABLE "Project"
  ADD CONSTRAINT "Project_maxBudgetUsd_check"
  CHECK ("maxBudgetUsd" >= 0.26 AND "maxBudgetUsd" <= 100);

ALTER TABLE "ProjectRun"
  ADD CONSTRAINT "ProjectRun_budgetMaxUsd_check"
  CHECK ("budgetMaxUsd" >= 0 AND "budgetMaxUsd" <= 0.26);
