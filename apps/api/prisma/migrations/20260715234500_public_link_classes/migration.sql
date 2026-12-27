CREATE TYPE "PublicLinkClass" AS ENUM ('strict_dofollow', 'public_nofollow', 'non_indexable', 'blocked');
CREATE TYPE "ProjectPlacementPolicy" AS ENUM ('strict_only', 'allow_placement_only');

ALTER TABLE "Project"
ADD COLUMN "placementPolicy" "ProjectPlacementPolicy" NOT NULL DEFAULT 'strict_only';

ALTER TABLE "Site"
ADD COLUMN "publicLinkClass" "PublicLinkClass",
ADD COLUMN "publicLinkReason" TEXT,
ADD COLUMN "publicLinkVerifiedAt" TIMESTAMP(3),
ADD COLUMN "publicLinkSourceJobId" TEXT;

ALTER TABLE "Placement"
ADD COLUMN "publicLinkClass" "PublicLinkClass",
ADD COLUMN "publicLinkReason" TEXT,
ADD COLUMN "publicLinkVerifiedAt" TIMESTAMP(3);

CREATE INDEX "Site_status_publicLinkClass_idx"
ON "Site"("status", "publicLinkClass");

CREATE INDEX "Placement_publicLinkClass_placedAt_idx"
ON "Placement"("publicLinkClass", "placedAt");

ALTER TABLE "Site"
ADD CONSTRAINT "Site_publicLinkSourceJobId_fkey"
FOREIGN KEY ("publicLinkSourceJobId") REFERENCES "Job"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
