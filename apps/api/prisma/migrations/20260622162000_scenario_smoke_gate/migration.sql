ALTER TABLE "SiteScenario"
ADD COLUMN "lastSmokeStatus" TEXT,
ADD COLUMN "lastSmokeJobId" TEXT,
ADD COLUMN "lastSmokeAt" TIMESTAMP(3),
ADD COLUMN "lastSmokeMessage" TEXT;
