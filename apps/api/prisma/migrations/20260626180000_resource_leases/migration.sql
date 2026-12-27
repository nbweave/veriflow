CREATE TYPE "ResourceLeaseKind" AS ENUM ('site', 'proxy', 'email');

CREATE TYPE "ResourceLeaseStatus" AS ENUM ('active', 'released', 'expired');

CREATE TABLE "ResourceLease" (
    "id" TEXT NOT NULL,
    "kind" "ResourceLeaseKind" NOT NULL,
    "resourceId" TEXT NOT NULL,
    "status" "ResourceLeaseStatus" NOT NULL DEFAULT 'active',
    "projectId" TEXT NOT NULL,
    "jobId" TEXT,
    "siteId" TEXT,
    "proxyEndpointId" TEXT,
    "emailAccountId" TEXT,
    "reason" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResourceLease_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ResourceLease_active_kind_resource_key" ON "ResourceLease"("kind", "resourceId") WHERE "status" = 'active';
CREATE INDEX "ResourceLease_kind_resourceId_status_idx" ON "ResourceLease"("kind", "resourceId", "status");
CREATE INDEX "ResourceLease_status_expiresAt_idx" ON "ResourceLease"("status", "expiresAt");
CREATE INDEX "ResourceLease_projectId_idx" ON "ResourceLease"("projectId");
CREATE INDEX "ResourceLease_jobId_idx" ON "ResourceLease"("jobId");

ALTER TABLE "ResourceLease" ADD CONSTRAINT "ResourceLease_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResourceLease" ADD CONSTRAINT "ResourceLease_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResourceLease" ADD CONSTRAINT "ResourceLease_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResourceLease" ADD CONSTRAINT "ResourceLease_proxyEndpointId_fkey" FOREIGN KEY ("proxyEndpointId") REFERENCES "ProxyEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ResourceLease" ADD CONSTRAINT "ResourceLease_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
