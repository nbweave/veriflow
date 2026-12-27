ALTER TYPE "ExecutorType" ADD VALUE IF NOT EXISTS 'cms_api';

CREATE TYPE "JobPurpose" AS ENUM (
  'production_placement',
  'scenario_smoke',
  'site_check',
  'candidate_test',
  'learning',
  'registration_probe',
  'authenticated_mapping',
  'authenticated_placement',
  'cms_publication_canary'
);

ALTER TABLE "Job"
ADD COLUMN "sitePublishingCredentialId" TEXT,
ADD COLUMN "sitePermissionEvidenceId" TEXT,
ADD COLUMN "purpose" "JobPurpose" NOT NULL DEFAULT 'production_placement';

UPDATE "Job" SET "purpose" = 'scenario_smoke'
WHERE COALESCE("selectionReason", '') LIKE '%scenario_smoke:%';
UPDATE "Job" SET "purpose" = 'site_check'
WHERE COALESCE("selectionReason", '') LIKE '%site_check:%';
UPDATE "Job" SET "purpose" = 'candidate_test'
WHERE COALESCE("selectionReason", '') LIKE '%candidate_test:%';
UPDATE "Job" SET "purpose" = 'learning'
WHERE COALESCE("selectionReason", '') LIKE '%learning_attempt:%';
UPDATE "Job" SET "purpose" = 'registration_probe'
WHERE COALESCE("selectionReason", '') LIKE '%registration_probe:%';
UPDATE "Job" SET "purpose" = 'authenticated_mapping'
WHERE COALESCE("selectionReason", '') LIKE '%authenticated_mapping:%';
UPDATE "Job" SET "purpose" = 'authenticated_placement'
WHERE COALESCE("selectionReason", '') LIKE '%authenticated_placement:%';

CREATE INDEX "Job_sitePublishingCredentialId_idx"
ON "Job"("sitePublishingCredentialId");

CREATE INDEX "Job_sitePermissionEvidenceId_idx"
ON "Job"("sitePermissionEvidenceId");

ALTER TABLE "Job"
ADD CONSTRAINT "Job_sitePublishingCredentialId_fkey"
FOREIGN KEY ("sitePublishingCredentialId") REFERENCES "SitePublishingCredential"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Job"
ADD CONSTRAINT "Job_sitePermissionEvidenceId_fkey"
FOREIGN KEY ("sitePermissionEvidenceId") REFERENCES "SitePermissionEvidence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
