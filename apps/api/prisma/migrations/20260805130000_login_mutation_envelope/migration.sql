CREATE TYPE "LoginMutationEnvelopeStatus" AS ENUM ('NEEDS_REVIEW', 'REVIEWED', 'REVOKED');
CREATE TABLE "LoginMutationEnvelope" (
  "id" TEXT NOT NULL, "adapterVersionId" TEXT NOT NULL, "loginPageUrl" TEXT NOT NULL,
  "allowedMethod" TEXT NOT NULL, "allowedHost" TEXT NOT NULL, "allowedPath" TEXT,
  "allowedQueryPolicy" TEXT NOT NULL DEFAULT 'none', "maxPostCount" INTEGER NOT NULL DEFAULT 1,
  "allowedBeforeAssertionOnly" BOOLEAN NOT NULL DEFAULT true, "expectedSubmitEvidenceHash" TEXT,
  "expectedFieldEvidenceHashes" JSONB NOT NULL DEFAULT '[]', "allowedRedirectHosts" JSONB NOT NULL DEFAULT '[]',
  "allowedRedirectPaths" JSONB NOT NULL DEFAULT '[]', "loginAssertionId" TEXT NOT NULL,
  "envelopeVersion" INTEGER NOT NULL DEFAULT 1, "envelopeHash" TEXT NOT NULL,
  "status" "LoginMutationEnvelopeStatus" NOT NULL DEFAULT 'NEEDS_REVIEW', "reviewedAt" TIMESTAMP(3),
  "reviewedBy" TEXT, "provenance" JSONB NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LoginMutationEnvelope_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LoginMutationEnvelope_envelopeHash_key" ON "LoginMutationEnvelope"("envelopeHash");
CREATE UNIQUE INDEX "LoginMutationEnvelope_adapterVersionId_envelopeVersion_key" ON "LoginMutationEnvelope"("adapterVersionId", "envelopeVersion");
CREATE INDEX "LoginMutationEnvelope_adapterVersionId_status_idx" ON "LoginMutationEnvelope"("adapterVersionId", "status");
ALTER TABLE "PlatformDiscoveryApproval" ADD COLUMN "loginMutationEnvelopeId" TEXT, ADD COLUMN "loginMutationEnvelopeVersion" INTEGER, ADD COLUMN "loginMutationEnvelopeHash" TEXT, ADD COLUMN "loginMutationMaxPostCount" INTEGER, ADD COLUMN "loginMutationAllowedPath" TEXT, ADD COLUMN "loginMutationSubmitEvidenceHash" TEXT;
ALTER TABLE "PlatformDiscoveryApproval" ADD CONSTRAINT "PlatformDiscoveryApproval_loginMutationEnvelopeId_fkey" FOREIGN KEY ("loginMutationEnvelopeId") REFERENCES "LoginMutationEnvelope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
