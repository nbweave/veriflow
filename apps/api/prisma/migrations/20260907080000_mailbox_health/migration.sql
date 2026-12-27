ALTER TABLE "EmailAccount"
  ADD COLUMN "imapHealthStatus" TEXT,
  ADD COLUMN "imapHealthCheckedAt" TIMESTAMP(3),
  ADD COLUMN "imapHealthSecretRef" TEXT,
  ADD COLUMN "imapHealthLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "imapHealthToken" TEXT;
