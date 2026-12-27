-- Phase 11C: append-only login-link evidence and unapproved HTTP-only plans.
-- This migration creates no evidence, plan, browser, queue, or execution work.
CREATE TYPE "LoginEntrypointEvidenceKind" AS ENUM ('LOGIN_ENTRYPOINT_LINK', 'LOGIN_FORM_ENTRYPOINT', 'ACCOUNT_ACCESS_LINK', 'EXTERNAL_SSO_LINK', 'REGISTRATION_LINK', 'AMBIGUOUS_AUTH_LINK');
CREATE TYPE "HttpLoginAcquisitionPlanStatus" AS ENUM ('HTTP_ACQUISITION_PREPARED_NOT_APPROVED', 'BLOCKED', 'CANCELLED');

CREATE TABLE "LoginEntrypointEvidence" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "kind" "LoginEntrypointEvidenceKind" NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "targetUrl" TEXT NOT NULL,
  "normalizedHost" TEXT NOT NULL,
  "normalizedPath" TEXT NOT NULL,
  "sanitizedLabel" TEXT,
  "rel" TEXT,
  "role" TEXT,
  "evidenceHash" TEXT NOT NULL,
  "extractionVersion" TEXT NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginEntrypointEvidence_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LoginEntrypointEvidence_evidenceHash_key" ON "LoginEntrypointEvidence"("evidenceHash");
CREATE INDEX "LoginEntrypointEvidence_siteId_kind_observedAt_idx" ON "LoginEntrypointEvidence"("siteId", "kind", "observedAt");
ALTER TABLE "LoginEntrypointEvidence" ADD CONSTRAINT "LoginEntrypointEvidence_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "HttpLoginAcquisitionPlan" (
  "id" TEXT NOT NULL,
  "candidateIds" JSONB NOT NULL,
  "candidateUrls" JSONB NOT NULL,
  "releaseSha" TEXT NOT NULL,
  "maxPagesPerSite" INTEGER NOT NULL,
  "maxRequestsTotal" INTEGER NOT NULL,
  "maxCostPerSite" DECIMAL(12,6) NOT NULL,
  "maxCostTotal" DECIMAL(12,6) NOT NULL,
  "concurrency" INTEGER NOT NULL,
  "retries" INTEGER NOT NULL,
  "status" "HttpLoginAcquisitionPlanStatus" NOT NULL DEFAULT 'HTTP_ACQUISITION_PREPARED_NOT_APPROVED',
  "planHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HttpLoginAcquisitionPlan_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "HttpLoginAcquisitionPlan_planHash_key" ON "HttpLoginAcquisitionPlan"("planHash");
CREATE INDEX "HttpLoginAcquisitionPlan_status_createdAt_idx" ON "HttpLoginAcquisitionPlan"("status", "createdAt");
