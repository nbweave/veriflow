ALTER TABLE "AdapterFactoryBatchEvent"
  ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "AdapterFactoryBatchEvent_idempotencyKey_key"
  ON "AdapterFactoryBatchEvent"("idempotencyKey");
