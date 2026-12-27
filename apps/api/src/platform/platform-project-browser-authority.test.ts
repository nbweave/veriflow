import { describe, expect, it, vi } from "vitest";
import { authorizeProjectBrowserBatch, allowsConveyorReadonlyResearch, CONVEYOR_BROWSER_RESEARCH_LIMITS, CONVEYOR_HTTP_RESEARCH_LIMITS } from "./platform-conveyor-readonly-research-authority";
import { createSiteLaboratoryCandidatePlan, SITE_LABORATORY_PREPARATION_SOURCE } from "./site-laboratory-contract";

function fixture() {
  const parent = { projectRunId: "run-1", status: "running", stopRequestedAt: null,
    filters: { source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: createSiteLaboratoryCandidatePlan({ researchPreviewHash: `sha256:${"a".repeat(64)}`, materializerVersion: "v1", candidatePipelineVersion: "v1", siteIds: ["site-1"], maxAttemptsPerSite: 2, maxAiCalls: 2, maxAiUsd: .52 }) },
    allowedStages: ["http_enrichment", "ai_candidate"] };
  const batch = { projectRunId: "run-1", type: "BROWSER_OBSERVATION_ONLY", status: "approved", stopRequestedAt: null,
    filters: { preparationBatchId: "parent-1", l3Execution: false }, stopConditions: { noExecution: true }, maxPagesPerSite: 4, maxBrowserSeconds: 30,
    sites: [{ site: { id: "site-1", domain: "example.test", url: "https://example.test/", status: "candidate", automationAllowed: true, disabledUntil: null } }] };
  const run = { projectId: "project-1", status: "running", project: { status: "running" } };
  const tx = { projectRun: { findUnique: vi.fn(async () => run) }, $executeRaw: vi.fn() };
  const prisma = { adapterFactoryBatch: { findUnique: vi.fn(async ({ where }) => where.id === "parent-1" ? parent : batch) }, $transaction: vi.fn(async (fn) => fn(tx)) };
  return { prisma, parent, batch, run };
}

describe("project browser research scope", () => {
  it("binds browser-only authority to the stored project, child batch and exact site", async () => {
    const f = fixture();
    const authority = await authorizeProjectBrowserBatch(f.prisma as never, "browser-1", "site-1");
    expect(allowsConveyorReadonlyResearch(authority, "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(true);
    expect(allowsConveyorReadonlyResearch(authority, "BROWSER", { siteId: "site-2", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(false);
    expect(allowsConveyorReadonlyResearch(authority, "HTTP", { siteId: "site-1", ...CONVEYOR_HTTP_RESEARCH_LIMITS })).toBe(false);
    expect(allowsConveyorReadonlyResearch(JSON.parse(JSON.stringify(authority)), "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(false);
    expect(allowsConveyorReadonlyResearch(authority, "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS, maxRequests: 65 })).toBe(false);
  });
  it.each(["wrong_owner", "stopped_parent", "stopped_batch", "larger_scope", "execution_enabled"])("rejects %s", async (change) => {
    const f = fixture();
    if (change === "wrong_owner") f.batch.projectRunId = "another-run";
    if (change === "stopped_parent") f.parent.status = "stopped";
    if (change === "stopped_batch") f.batch.status = "stopped";
    if (change === "larger_scope") f.batch.maxBrowserSeconds = 60;
    if (change === "execution_enabled") f.batch.filters.l3Execution = true;
    await expect(authorizeProjectBrowserBatch(f.prisma as never, "browser-1", "site-1")).rejects.toThrow("READONLY_RESEARCH_NOT_AUTHORIZED");
  });
  it("rechecks a paused project before browser admission", async () => {
    const f = fixture(); f.run.status = "paused";
    await expect(authorizeProjectBrowserBatch(f.prisma as never, "browser-1", "site-1")).rejects.toThrow("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
  });
});
