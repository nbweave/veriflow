-- New research batches retain their project run owner; historical batches remain unowned.
ALTER TABLE "AdapterFactoryBatch" ADD COLUMN "projectRunId" TEXT;
CREATE INDEX "AdapterFactoryBatch_projectRunId_idx" ON "AdapterFactoryBatch"("projectRunId");
ALTER TABLE "AdapterFactoryBatch" ADD CONSTRAINT "AdapterFactoryBatch_projectRunId_fkey"
  FOREIGN KEY ("projectRunId") REFERENCES "ProjectRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
