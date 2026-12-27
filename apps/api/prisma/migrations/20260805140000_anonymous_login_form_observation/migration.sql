-- Phase 10E: immutable metadata and typed, sanitized evidence for a future
-- separately approved anonymous login-form observation. This migration cannot
-- create a browser run, account reference, approval, queue job, or adapter.
CREATE TYPE "AnonymousLoginFormObservationPlanStatus" AS ENUM (
  'OBSERVATION_PREPARED_NOT_APPROVED', 'OBSERVATION_APPROVED', 'CANCELLED'
);
CREATE TYPE "AnonymousLoginFormEvidenceKind" AS ENUM (
  'LOGIN_FORM', 'LOGIN_FORM_METHOD', 'LOGIN_FORM_ACTION',
  'LOGIN_FIELD_USERNAME', 'LOGIN_FIELD_PASSWORD', 'LOGIN_SUBMIT_TARGET',
  'LOGIN_REDIRECT_CANDIDATE', 'CAPTCHA_MARKER', 'MFA_MARKER', 'HUMAN_GATE'
);

CREATE TABLE "AnonymousLoginFormObservationPlan" (
  "id" TEXT NOT NULL,
  "siteId" TEXT NOT NULL,
  "sourceAdapterVersionId" TEXT NOT NULL,
  "mode" TEXT NOT NULL DEFAULT 'anonymous_login_form_readonly',
  "status" "AnonymousLoginFormObservationPlanStatus" NOT NULL DEFAULT 'OBSERVATION_PREPARED_NOT_APPROVED',
  "approvedUrls" JSONB NOT NULL,
  "guardrails" JSONB NOT NULL,
  "maxWallTimeSeconds" INTEGER NOT NULL DEFAULT 30,
  "maxCostUsd" DECIMAL(12,6) NOT NULL DEFAULT 0.003,
  "maxRetries" INTEGER NOT NULL DEFAULT 0,
  "maxContexts" INTEGER NOT NULL DEFAULT 1,
  "forensicClassification" TEXT NOT NULL,
  "planHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnonymousLoginFormObservationPlan_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AnonymousLoginFormEvidence" (
  "id" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "kind" "AnonymousLoginFormEvidenceKind" NOT NULL,
  "sourceUrl" TEXT NOT NULL,
  "normalizedHost" TEXT,
  "normalizedPath" TEXT,
  "sanitizedDetails" JSONB NOT NULL DEFAULT '{}',
  "evidenceHash" TEXT NOT NULL,
  "schemaVersion" TEXT NOT NULL DEFAULT 'anonymous-login-form-v1',
  "provenance" JSONB NOT NULL DEFAULT '{}',
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnonymousLoginFormEvidence_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AnonymousLoginFormObservationPlan_planHash_key" ON "AnonymousLoginFormObservationPlan"("planHash");
CREATE INDEX "AnonymousLoginFormObservationPlan_siteId_createdAt_idx" ON "AnonymousLoginFormObservationPlan"("siteId", "createdAt");
CREATE INDEX "AnonymousLoginFormObservationPlan_status_createdAt_idx" ON "AnonymousLoginFormObservationPlan"("status", "createdAt");
CREATE UNIQUE INDEX "AnonymousLoginFormEvidence_planId_evidenceHash_key" ON "AnonymousLoginFormEvidence"("planId", "evidenceHash");
CREATE INDEX "AnonymousLoginFormEvidence_planId_kind_createdAt_idx" ON "AnonymousLoginFormEvidence"("planId", "kind", "createdAt");
ALTER TABLE "AnonymousLoginFormObservationPlan" ADD CONSTRAINT "AnonymousLoginFormObservationPlan_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AnonymousLoginFormEvidence" ADD CONSTRAINT "AnonymousLoginFormEvidence_planId_fkey"
  FOREIGN KEY ("planId") REFERENCES "AnonymousLoginFormObservationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION "prevent_anonymous_login_form_plan_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AnonymousLoginFormObservationPlan is immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "AnonymousLoginFormObservationPlan_immutable"
  BEFORE UPDATE OR DELETE ON "AnonymousLoginFormObservationPlan"
  FOR EACH ROW EXECUTE FUNCTION "prevent_anonymous_login_form_plan_mutation"();

CREATE FUNCTION "prevent_anonymous_login_form_evidence_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AnonymousLoginFormEvidence is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "AnonymousLoginFormEvidence_append_only"
  BEFORE UPDATE OR DELETE ON "AnonymousLoginFormEvidence"
  FOR EACH ROW EXECUTE FUNCTION "prevent_anonymous_login_form_evidence_mutation"();
