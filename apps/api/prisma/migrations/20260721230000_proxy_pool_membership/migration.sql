-- Connect legacy proxy endpoints to an explicit operational pool without
-- invalidating the previous application release. The relation remains
-- nullable for expand/contract compatibility, while the new runtime only
-- selects endpoints whose pool is active and approved for placement.
ALTER TABLE "ProxyEndpoint" ADD COLUMN "poolId" TEXT;

INSERT INTO "ProxyPool" (
  "id", "name", "provider", "type", "status", "allowedUse", "errorCount", "costModel", "createdAt", "updatedAt"
)
SELECT
  'pool_legacy_default',
  'Legacy production proxies',
  'legacy',
  'mixed',
  'active',
  'placement',
  0,
  'provider_contract',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE EXISTS (SELECT 1 FROM "ProxyEndpoint")
  AND NOT EXISTS (SELECT 1 FROM "ProxyPool" WHERE "id" = 'pool_legacy_default');

UPDATE "ProxyEndpoint"
SET
  "poolId" = 'pool_legacy_default',
  "allowedUse" = COALESCE(NULLIF("allowedUse", ''), 'placement')
WHERE "poolId" IS NULL
  AND EXISTS (SELECT 1 FROM "ProxyPool" WHERE "id" = 'pool_legacy_default');

CREATE INDEX "ProxyEndpoint_poolId_status_idx" ON "ProxyEndpoint"("poolId", "status");

ALTER TABLE "ProxyEndpoint"
  ADD CONSTRAINT "ProxyEndpoint_poolId_fkey"
  FOREIGN KEY ("poolId") REFERENCES "ProxyPool"("id") ON DELETE SET NULL ON UPDATE CASCADE;
