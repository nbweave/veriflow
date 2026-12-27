CREATE TYPE "RepairReviewStatus" AS ENUM ('pending', 'approved', 'rejected', 'applied');

ALTER TABLE "SiteCheckRun"
ADD COLUMN "repairReviewStatus" "RepairReviewStatus",
ADD COLUMN "repairReviewNote" TEXT,
ADD COLUMN "repairReviewedBy" TEXT,
ADD COLUMN "repairReviewedAt" TIMESTAMP(3);
