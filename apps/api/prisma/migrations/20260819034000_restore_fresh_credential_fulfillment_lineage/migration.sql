-- A clean-login projection briefly rewrote fresh VNext credential ownership
-- from the fulfillment identity to the parent conveyor intent. Restore the
-- exact fulfillment authority recorded by the credential's settled mutation.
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
