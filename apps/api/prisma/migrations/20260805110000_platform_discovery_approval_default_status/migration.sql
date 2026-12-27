-- PostgreSQL commits enum additions at the migration boundary. Keep this
-- default change in the next additive migration so it never uses a new value
-- in the same transaction that introduced it.
ALTER TABLE "PlatformDiscoveryApproval"
  ALTER COLUMN "status" SET DEFAULT 'APPROVED_NOT_STARTED';
