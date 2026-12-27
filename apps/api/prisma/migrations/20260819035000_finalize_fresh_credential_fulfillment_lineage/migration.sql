-- Catch credentials confirmed after the first backfill but before the runtime
-- projection began preserving the fulfillment identity itself.
UPDATE "SiteAccountCredential" AS credential
SET "intentId" = mutation."fulfillmentRef"
FROM "PlacementMutationIntent" AS mutation
WHERE credential."mutationIntentId" = mutation.id
  AND credential."runId" = mutation."runId"
  AND credential."sourceLane" = 'VNEXT'
  AND credential.status = 'confirmed'
  AND credential."registrationPlanHash" IS NOT NULL
  AND credential."registrationOwnerIdentity" IS NOT NULL
  AND credential."intentId" IS DISTINCT FROM mutation."fulfillmentRef";
