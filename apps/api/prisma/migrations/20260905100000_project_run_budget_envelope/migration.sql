-- A ProjectRun reserves the envelope remaining from its parent Project.
-- The original canary-only ceiling prevented a normal multi-link project
-- from starting even though Project.maxBudgetUsd permits up to $100.
ALTER TABLE "ProjectRun"
  DROP CONSTRAINT "ProjectRun_budgetMaxUsd_check";

ALTER TABLE "ProjectRun"
  ADD CONSTRAINT "ProjectRun_budgetMaxUsd_check"
  CHECK ("budgetMaxUsd" >= 0 AND "budgetMaxUsd" <= 100);
