ALTER TABLE "DiscoveryRun" ADD COLUMN "projectId" TEXT;

CREATE INDEX "DiscoveryRun_projectId_idx" ON "DiscoveryRun"("projectId");

ALTER TABLE "DiscoveryRun" ADD CONSTRAINT "DiscoveryRun_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
