ALTER TABLE "VNextAdapterApproval"
  DROP CONSTRAINT "VNextAdapterApproval_approvedByUserId_fkey",
  ALTER COLUMN "approvedByUserId" DROP NOT NULL;

ALTER TABLE "VNextAdapterApproval"
  ADD CONSTRAINT "VNextAdapterApproval_approvedByUserId_fkey"
  FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
