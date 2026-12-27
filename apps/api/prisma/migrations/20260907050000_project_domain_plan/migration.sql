ALTER TABLE "ProjectRun" ADD COLUMN "domainPlan" JSONB,
                         ADD COLUMN "domainPlanHash" TEXT;
CREATE UNIQUE INDEX "ProjectRun_domainPlanHash_key" ON "ProjectRun"("domainPlanHash");
