ALTER TABLE "PlacementConveyorAttempt"
  ADD CONSTRAINT "PlacementConveyorAttempt_outcome_check_v2"
  CHECK ("outcome" IS NULL OR "outcome" IN (
    'VERIFIED_PUBLIC', 'HUMAN_ASSISTED', 'REGISTRATION_COMPLETE', 'ACCOUNT_PROVEN', 'READONLY_DISCOVERY_COMPLETE',
    'HUMAN_REQUIRED', 'POLICY_BLOCKED', 'REGISTRATION_FAILED', 'LOGIN_FAILED',
    'PLACEMENT_FAILED', 'VERIFICATION_FAILED', 'BUDGET_EXHAUSTED', 'UNSUPPORTED', 'INTERNAL_ERROR'
  )) NOT VALID;

ALTER TABLE "PlacementConveyorAttempt"
  VALIDATE CONSTRAINT "PlacementConveyorAttempt_outcome_check_v2";

ALTER TABLE "PlacementConveyorAttempt"
  DROP CONSTRAINT "PlacementConveyorAttempt_outcome_check";

ALTER TABLE "PlacementConveyorAttempt"
  RENAME CONSTRAINT "PlacementConveyorAttempt_outcome_check_v2"
  TO "PlacementConveyorAttempt_outcome_check";
