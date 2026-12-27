ALTER TABLE "Job"
ADD COLUMN "proxyEndpointId" TEXT;

ALTER TABLE "EmailAccount"
ADD COLUMN "secretRef" TEXT,
ADD COLUMN "sourceFile" TEXT;

CREATE TABLE "ProxyEndpoint" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL,
    "protocol" TEXT NOT NULL DEFAULT 'http',
    "provider" TEXT,
    "type" TEXT,
    "country" TEXT,
    "status" TEXT NOT NULL DEFAULT 'candidate',
    "allowedUse" TEXT,
    "usernameMasked" TEXT,
    "secretRef" TEXT,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "lastCheckedAt" TIMESTAMP(3),
    "sourceFile" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProxyEndpoint_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProxyEndpoint_secretRef_key" ON "ProxyEndpoint"("secretRef");
CREATE UNIQUE INDEX "ProxyEndpoint_host_port_protocol_key" ON "ProxyEndpoint"("host", "port", "protocol");
CREATE INDEX "ProxyEndpoint_status_idx" ON "ProxyEndpoint"("status");
CREATE UNIQUE INDEX "EmailAccount_secretRef_key" ON "EmailAccount"("secretRef");

ALTER TABLE "Job"
ADD CONSTRAINT "Job_proxyEndpointId_fkey"
FOREIGN KEY ("proxyEndpointId") REFERENCES "ProxyEndpoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;
