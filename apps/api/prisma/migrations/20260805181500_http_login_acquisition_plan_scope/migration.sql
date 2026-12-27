-- Phase 11C follow-up: persist the immutable read-only scope separately from
-- the executable model fields. This changes neither candidate data nor queues.
ALTER TABLE "HttpLoginAcquisitionPlan"
  ADD COLUMN "scope" JSONB NOT NULL DEFAULT '{}'::jsonb;
