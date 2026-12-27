ALTER TABLE "AnonymousLoginFormObservationPlan"
  ADD COLUMN "planVersion" INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX "AnonymousLoginFormObservationPlan_siteId_sourceAdapterVersi_key"
  ON "AnonymousLoginFormObservationPlan"("siteId", "sourceAdapterVersionId", "planVersion");
