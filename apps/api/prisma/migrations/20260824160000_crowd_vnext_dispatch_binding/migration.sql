ALTER TABLE "CrowdDispatchOutbox"
  ADD COLUMN "placementConveyorId" TEXT,
  ADD COLUMN "vnextPreparationAttempts" INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX "CrowdDispatchOutbox_placementConveyorId_key"
  ON "CrowdDispatchOutbox"("placementConveyorId");

ALTER TABLE "CrowdDispatchOutbox"
  ADD CONSTRAINT "CrowdDispatchOutbox_placementConveyorId_fkey"
  FOREIGN KEY ("placementConveyorId") REFERENCES "PlacementConveyor"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
