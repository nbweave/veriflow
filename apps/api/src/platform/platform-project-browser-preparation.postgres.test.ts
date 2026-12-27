import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { zeroCounters } from "./platform-anonymous-browser-observation.service";
import { allowsConveyorReadonlyResearch, CONVEYOR_BROWSER_RESEARCH_LIMITS } from "./platform-conveyor-readonly-research-authority";
import { createSiteLaboratoryCandidatePlan, SITE_LABORATORY_PREPARATION_SOURCE } from "./site-laboratory-contract";

const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("autonomous project browser preparation on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => { await prisma.$connect(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it("creates, admits and settles one browser child without a user on the parent", async () => {
    const h = await fixture();
    expect(h.parent.approvedById).toBeNull();
    const child = await h.factory.prepareProjectBrowser(h.parent.id, h.site.id);
    expect(child).toMatchObject({ status: "completed", projectRunId: h.run.id, approvedById: null });
    expect(h.observer.observeSelected).toHaveBeenCalledTimes(1);
    const observation = h.observer.observeSelected.mock.calls[0]![0];
    expect(allowsConveyorReadonlyResearch(observation.researchAuthority, "BROWSER", { siteId: h.site.id, ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(true);
    expect(allowsConveyorReadonlyResearch(observation.researchAuthority, "BROWSER", { siteId: "another-site", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(false);
    expect(await prisma.adapterFactoryBatchSite.findUniqueOrThrow({ where: { batchId_siteId: { batchId: child.id, siteId: h.site.id } } })).toMatchObject({ status: "enrichment_useful" });
    const costs = await prisma.adapterFactoryCostEvent.findMany({ where: { batchId: child.id, kind: "actual" } });
    expect(costs).toHaveLength(1);
    expect(Number(costs[0]!.amountUsd)).toBe(.0001);
    expect(await prisma.placementMutationIntent.count({ where: { siteId: h.site.id } })).toBe(0);
    expect(await prisma.siteAccountCredential.count({ where: { siteId: h.site.id } })).toBe(0);
    expect(await h.factory.prepareProjectBrowser(h.parent.id, h.site.id)).toMatchObject({ id: child.id });
    expect(h.observer.observeSelected).toHaveBeenCalledTimes(1);
  });

  it.each(["paused", "stopped"] as const)("rejects a %s project before browser creation even without a user", async (status) => {
    const h = await fixture();
    await prisma.project.update({ where: { id: h.project.id }, data: { status } });
    await expect(h.factory.prepareProjectBrowser(h.parent.id, h.site.id)).rejects.toThrow("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
    expect(h.observer.observeSelected).not.toHaveBeenCalled();
    expect(await prisma.adapterFactoryBatch.count({ where: { projectRunId: h.run.id, type: "BROWSER_OBSERVATION_ONLY" } })).toBe(0);
  });

  it("still rejects a missing project owner and a domain outside the frozen plan", async () => {
    const h = await fixture();
    await expect(h.factory.prepareProjectBrowser(h.parent.id, "another-site")).rejects.toThrow("PROJECT_BROWSER_PREPARATION_INVALID");
    await prisma.adapterFactoryBatch.update({ where: { id: h.parent.id }, data: { projectRunId: null } });
    await expect(h.factory.prepareProjectBrowser(h.parent.id, h.site.id)).rejects.toThrow("PROJECT_BROWSER_PREPARATION_INVALID");
    expect(h.observer.observeSelected).not.toHaveBeenCalled();
  });

  async function fixture() {
    const suffix = randomUUID();
    const project = await prisma.project.create({ data: { number: `browser-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 1, maxBudgetUsd: 1, status: "running" } });
    const run = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "running", budgetMaxUsd: 1 } });
    const site = await prisma.site.create({ data: { domain: `${suffix}.example.test`, url: `https://${suffix}.example.test/`, automationAllowed: true } });
    const candidatePlan = createSiteLaboratoryCandidatePlan({ researchPreviewHash: `sha256:${"a".repeat(64)}`, materializerVersion: "test-v1", candidatePipelineVersion: "test-v1", siteIds: [site.id], maxAttemptsPerSite: 2, maxAiCalls: 2, maxAiUsd: .52 });
    const parent = await prisma.adapterFactoryBatch.create({ data: {
      projectRunId: run.id, status: "running", requestedLimit: 1, allowedStages: ["http_enrichment", "ai_candidate"],
      filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan }, maxBatchUsd: .528, maxSiteUsd: .528,
      concurrency: 1, stopConditions: { noBrowser: true }, preview: {}, approvedSiteIds: [site.id], idempotencyKey: `parent-${suffix}`,
    } });
    const observer = {
      previewExact: vi.fn(async () => ({ siteId: site.id, domain: site.domain, sourceUrls: [site.url], reason: "requires_browser" })),
      observeSelected: vi.fn(async (_input: { researchAuthority?: unknown }) => ({
        id: `observation-${suffix}`, blockedReason: null, useful: true, aiEligible: true,
        browserSeconds: 1, durationMs: 100, billableDurationMs: 100, cleanupDurationMs: 0,
        counters: { ...zeroCounters(), browserContextsCreated: 1, getRequests: 1 },
      })),
    };
    const factory = new PlatformAdapterFactoryService(prisma as never, new ConfigService({}), undefined, undefined, { enabled: () => true } as never, observer as never);
    return { project, run, site, parent, observer, factory };
  }
});
