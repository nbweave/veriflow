ALTER TABLE "PlacementMutationIntent"
  DROP CONSTRAINT "PlacementMutationIntent_status_check";

ALTER TABLE "PlacementMutationIntent"
  ADD CONSTRAINT "PlacementMutationIntent_status_check"
  CHECK ("status" IN ('PREPARED', 'DISPATCHED', 'VERIFIED', 'SETTLED', 'CANCELLED', 'RECONCILIATION_REQUIRED', 'QUARANTINED'));
