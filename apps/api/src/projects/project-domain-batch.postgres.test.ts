import { PlacementPoolService } from "./placement-pool.service";
import { reconcileVnextProjectRunTx } from "./project-placement-status";
import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "../platform/platform-conveyor.service";
import { DomainJourneyService } from "../platform/platform-domain-journey.service";
import { PlatformFlagsService } from "../platform/platform-flags";
import type { ConveyorExecutionRoute } from "../platform/platform-resolver";
import { ProjectsService } from "./projects.service";
import { parseDomainBatchPlan } from "./project-domain-batch";

const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
suite("frozen domain batch on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const ownedProjects: string[] = [];
  beforeAll(async () => prisma.$connect());
  afterEach(async () => {
    await prisma.projectRun.updateMany({ where: { projectId: { in: ownedProjects } }, data: { status: "stopped" } });
    await prisma.project.updateMany({ where: { id: { in: ownedProjects } }, data: { status: "stopped" } });
  });
  afterAll(async () => prisma.$disconnect());

  it("prepares 20 exact slots before admission and replays a lost start response without another run", async () => {
    const f = await fixture(20);
    const before = await prisma.projectRun.count({ where: { projectId: f.project.id } });
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows).toHaveLength(20);
    expect(preview.plan.maximumUsd).toBe(5.2);
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(before);
    const body = { input: f.input, previewHash: preview.plan.previewHash };
    const { run } = await f.projects.startDomainBatch(f.project.id, body);
    expect(parseDomainBatchPlan(run.domainPlan)).toEqual(preview.plan);
    expect(await prisma.domainJourney.count({ where: { runId: run.id } })).toBe(20);
    expect(await prisma.placementConveyor.count({ where: { projectRunId: run.id } })).toBe(0);
    await f.prepare(run.id);
    expect(f.deliver).not.toHaveBeenCalled();
    await f.projects.reconcileDomainBatches();
    const conveyors = await prisma.placementConveyor.findMany({ where: { projectRunId: run.id }, orderBy: { projectRunSlot: "asc" } });
    expect(conveyors).toHaveLength(20);
    expect(conveyors.map((row) => row.projectRunSlot)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(conveyors.every((row) => row.status === "RUNNING")).toBe(true);
    expect(conveyors.map((row) => row.targetLinkId)).toEqual(f.input.entries.map((entry) => entry.targetLinkId));
    expect(f.deliver).toHaveBeenCalledTimes(20);
    const replay = await f.projects.startDomainBatch(f.project.id, body);
    expect(replay).toMatchObject({ replayed: true, run: { id: run.id } });
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { siteId: { in: f.sites.map((row) => row.id) } } })).toBe(0);
    const brief = await f.projects.domainBatchBrief(f.project.id, run.id);
    expect(brief.markdown).toContain(f.sites[19]!.domain);
  });

  it("admits a ready domain while another is researched and admits the later route in the same run", async () => {
    const f = await fixture(2);
    let researched = false;
    f.resolver.resolveConveyorRoute.mockImplementation(async ({ siteId }: { siteId: string }) => siteId === f.sites[0]!.id && !researched
      ? { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER", adapterEligibilityClass: "UNKNOWN", executorKind: "BOUNDED_ADAPTIVE_AGENT" } : f.route);
    const research = vi.spyOn(f.journeys as any, "queueResearch").mockResolvedValue("synthetic-research");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.maximumUsd).toBe(1.04);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    expect(research).toHaveBeenCalledWith(f.sites[0]!.id, undefined, 20, expect.objectContaining({ projectRunId: run.id }), .52, .52);
    await f.projects.reconcileDomainBatches();
    expect(f.deliver).toHaveBeenCalledTimes(1);
    const admitted = await prisma.placementConveyor.findMany({ where: { projectRunId: run.id } });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.inputDomains).toEqual([f.sites[1]!.domain]);
    await prisma.placementConveyorAttempt.updateMany({ where: { conveyorId: admitted[0]!.id }, data: { status: "TERMINAL", outcome: "UNSUPPORTED", finishedAt: new Date() } });
    await prisma.placementConveyor.update({ where: { id: admitted[0]!.id }, data: { status: "COMPLETED" } });
    await prisma.$transaction((tx) => reconcileVnextProjectRunTx(tx, run.id));
    expect((await prisma.projectRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("queued");
    researched = true;
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    expect(await prisma.placementConveyor.count({ where: { projectRunId: run.id } })).toBe(2);
  });

  it("recovers a partially materialized party without adding duplicate conveyors", async () => {
    const f = await fixture(3);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    const rows = await prisma.domainJourney.findMany({ where: { runId: run.id } });
    const first = await f.journeys.prepareBatchJourney(rows[0]!.id);
    expect(first?.status).toBe("ADMISSION_PENDING");
    expect(f.deliver).not.toHaveBeenCalled();
    await f.projects.reconcileDomainBatches();
    expect(await prisma.placementConveyor.count({ where: { projectRunId: run.id } })).toBe(3);
    expect(f.deliver).toHaveBeenCalledTimes(3);
  });

  it.each(["pause", "stop"] as const)("respects %s before batch admission", async (action) => {
    const f = await fixture(2);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    await f.projects[action](f.project.id);
    await f.projects.reconcileDomainBatches();
    expect(f.deliver).not.toHaveBeenCalled();
    expect((await prisma.projectRun.findUniqueOrThrow({ where: { id: run.id } })).executionAdmittedAt).toBeNull();
  });

  it("resumes partially prepared conveyors behind the admission barrier", async () => {
    const f = await fixture(2);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    const journey = await prisma.domainJourney.findFirstOrThrow({ where: { runId: run.id } });
    const conveyor = await f.journeys.prepareBatchJourney(journey.id);
    await f.projects.pause(f.project.id);
    await f.projects.resume(f.project.id);
    expect((await prisma.placementConveyor.findUniqueOrThrow({ where: { id: conveyor!.id } })).status).toBe("ADMISSION_PENDING");
    expect(f.deliver).not.toHaveBeenCalled();
    await f.projects.reconcileDomainBatches();
    expect(f.deliver).toHaveBeenCalledTimes(2);
  });

  it("recovers delivery when the admission response is lost", async () => {
    const f = await fixture(2);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    f.deliver.mockRejectedValueOnce(new Error("connection lost"));
    await f.projects.reconcileDomainBatches();
    expect((await prisma.projectRun.findUniqueOrThrow({ where: { id: run.id } })).executionAdmittedAt).not.toBeNull();
    await f.prepare(run.id);
    expect(await prisma.placementConveyor.count({ where: { projectRunId: run.id } })).toBe(2);
    await f.projects.reconcileDomainBatches();
    expect(f.deliver.mock.calls.length).toBeGreaterThan(1);
  });

  it("projects all planned sites while preparation is pending and stops stale journeys", async () => {
    const f = await fixture(2);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    expect((await f.projects.get(f.project.id)).runs[0]!.execution).toMatchObject({ total: 2, preparing: 2, succeeded: 0 });
    await f.projects.stop(f.project.id);
    await f.prepare(run.id);
    expect(await prisma.domainJourney.count({ where: { runId: run.id, status: "STOPPED" } })).toBe(2);
    expect((await f.projects.get(f.project.id)).runs[0]!.execution).toMatchObject({ total: 2, preparing: 0, blocked: 2 });
  });

  it("researches a missing login entrypoint and reuses the confirmed account", async () => {
    const f = await fixture(1);
    const site = f.sites[0]!;
    const mailbox = await prisma.emailAccount.create({ data: { email: `${site.id}@mail.example`, status: "used", secretRef: `mail-${site.id}` } });
    await prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: mailbox.id, status: "confirmed", confirmedAt: new Date(), secretRef: `account-${site.id}` } });
    f.resolver.resolveConveyorRoute.mockImplementation(async (input: any) => input.existingAccountReady
      ? { ...f.route, accountRouteKind: "EXISTING_CREDENTIAL" } : { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER", adapterEligibilityClass: "UNKNOWN", executorKind: "BOUNDED_ADAPTIVE_AGENT" });
    const research = vi.spyOn(f.journeys as any, "queueResearch").mockResolvedValue("synthetic-login-research");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]).toMatchObject({ account: "blocked", route: "RESEARCH_REQUIRED" });
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    expect(research).toHaveBeenCalledTimes(1);
    expect(await prisma.placementMutationIntent.count({ where: { siteId: site.id } })).toBe(0);
    await prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, sourceUrl: site.url, mode: "http", contentHash: "a".repeat(64), sanitizationVersion: "synthetic", observedEntrypoints: { login: [`${site.url}/login`] } } });
    await f.prepare(run.id);
    expect(await prisma.loginEntrypointEvidence.count({ where: { siteId: site.id } })).toBe(1);
    expect((await prisma.domainJourney.findFirstOrThrow({ where: { runId: run.id } })).status).toBe("CANDIDATE_READY");
    expect(f.resolver.resolveConveyorRoute).toHaveBeenLastCalledWith(expect.objectContaining({ existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN" }));
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("rejects stale plans and foreign targets before creating work", async () => {
    const f = await fixture(2);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    await prisma.site.update({ where: { id: f.sites[0]!.id }, data: { automationAllowed: false } });
    await expect(f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash })).rejects.toThrow("PREVIEW_CHANGED");
    await expect(f.projects.previewDomainBatch(f.project.id, { ...f.input, entries: [{ domain: f.sites[0]!.domain, targetLinkId: "foreign-target" }] })).rejects.toThrow("TARGET_NOT_OWNED");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  it("owns pool admission, survives a lost response, refills after failure and respects pause", async () => {
    const f = await fixture(4, true);
    const reads = new PlacementReadService(prisma as never);
    const pools = new PlacementPoolService(prisma as never, f.projects, reads);
    const request = { idempotencyKey: randomUUID(), input: { targetLinkId: f.project.targetLinks[0]!.id, successGoal: 2,
      maximumUsd: 10, batchSize: 1, maxDomains: 4, researchBudgetUsd: .52, executionBudgetUsd: .26,
      preferredDomains: f.sites.map((site) => site.domain) } };
    const pool = await pools.start(f.project.id, request);
    const replay = await pools.start(f.project.id, request);
    expect(replay.id).toBe(pool.id);
    await expect(pools.start(f.project.id, { ...request, input: { ...request.input, successGoal: 3 } })).rejects.toThrow("POOL_IDEMPOTENCY_CONFLICT");
    const preview = await f.projects.previewDomainBatch(f.project.id, { ...f.input, entries: [f.input.entries[0]] });
    await expect(f.projects.startDomainBatch(f.project.id, { input: preview.plan.input, previewHash: preview.plan.previewHash })).rejects.toThrow("PROJECT_OWNED_BY_PLACEMENT_POOL");
    const original = f.projects.startDomainBatch.bind(f.projects);
    const lost = vi.spyOn(f.projects, "startDomainBatch").mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error("lost response after commit");
    });
    await expect(pools.advance(pool.id)).rejects.toThrow("lost response");
    const first = await prisma.projectRun.findFirstOrThrow({ where: { placementPoolId: pool.id } });
    expect((await prisma.placementPool.findUniqueOrThrow({ where: { id: pool.id } })).pendingPlan).toBeNull();
    await prisma.placementPool.update({ where: { id: pool.id }, data: { nextRunAt: new Date(0) } });
    await pools.advance(pool.id);
    expect(await prisma.projectRun.count({ where: { placementPoolId: pool.id } })).toBe(1);
    await pools.control(f.project.id, pool.id, "pause");
    expect((await prisma.projectRun.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("paused");
    await pools.advance(pool.id);
    expect(await prisma.projectRun.count({ where: { placementPoolId: pool.id } })).toBe(1);
    await pools.control(f.project.id, pool.id, "resume");
    await prisma.domainJourney.updateMany({ where: { runId: first.id }, data: { status: "STOPPED", failureCode: "synthetic-unavailable-site" } });
    await prisma.projectRun.update({ where: { id: first.id }, data: { status: "insufficient_sites" } });
    await prisma.project.update({ where: { id: f.project.id }, data: { status: "insufficient_sites" } });
    await prisma.placementPool.update({ where: { id: pool.id }, data: { nextRunAt: new Date(0) } });
    await Promise.all([pools.advance(pool.id), pools.advance(pool.id)]);
    const runs = await prisma.projectRun.findMany({ where: { placementPoolId: pool.id }, orderBy: { sequence: "asc" } });
    expect(runs).toHaveLength(2);
    expect(parseDomainBatchPlan(runs[0]!.domainPlan)!.rows[0]!.siteId).not.toBe(parseDomainBatchPlan(runs[1]!.domainPlan)!.rows[0]!.siteId);
    expect((await pools.list(f.project.id))[0]).toMatchObject({ successCount: 0, status: "RUNNING" });
    await pools.control(f.project.id, pool.id, "stop");
    expect(await prisma.placementMutationIntent.count({ where: { siteId: { in: f.sites.map((site) => site.id) } } })).toBe(0);
    lost.mockRestore();
  });

  it("honors a pool stop between waves without creating a child", async () => {
    const f = await fixture(2, true);
    const pools = new PlacementPoolService(prisma as never, f.projects, new PlacementReadService(prisma as never));
    const pool = await pools.start(f.project.id, { idempotencyKey: randomUUID(), input: { targetLinkId: f.project.targetLinks[0]!.id,
      successGoal: 2, maximumUsd: 2, maxDomains: 2, preferredDomains: f.sites.map((site) => site.domain) } });
    await pools.control(f.project.id, pool.id, "stop");
    await pools.advance(pool.id);
    expect(await prisma.projectRun.count({ where: { placementPoolId: pool.id } })).toBe(0);
  });

  it("uses the exact prepared-route budget instead of reserving unnecessary research", async () => {
    const f = await fixture(2, true);
    const pools = new PlacementPoolService(prisma as never, f.projects, new PlacementReadService(prisma as never));
    const pool = await pools.start(f.project.id, { idempotencyKey: randomUUID(), input: { targetLinkId: f.project.targetLinks[0]!.id,
      successGoal: 2, maximumUsd: .52, batchSize: 2, researchBudgetUsd: .52, executionBudgetUsd: .26,
      maxDomains: 2, preferredDomains: f.sites.map((site) => site.domain) } });
    await pools.advance(pool.id);
    const run = await prisma.projectRun.findFirstOrThrow({ where: { placementPoolId: pool.id } });
    expect(parseDomainBatchPlan(run.domainPlan)).toMatchObject({ maximumUsd: .52, rows: [{ researchMaxUsd: 0 }, { researchMaxUsd: 0 }] });
    expect((await pools.list(f.project.id))[0]).toMatchObject({ status: "RUNNING", allocatedUsd: .52 });
  });

  it("counts new public URLs once, ignores old evidence and stops at the goal", async () => {
    const f = await fixture(2, true);
    const reads = new PlacementReadService(prisma as never);
    const pools = new PlacementPoolService(prisma as never, f.projects, reads);
    const pool = await pools.start(f.project.id, { idempotencyKey: randomUUID(), input: { targetLinkId: f.project.targetLinks[0]!.id,
      successGoal: 2, maximumUsd: 2, batchSize: 2, maxDomains: 2, preferredDomains: f.sites.map((site) => site.domain) } });
    await pools.advance(pool.id);
    const run = await prisma.projectRun.findFirstOrThrow({ where: { placementPoolId: pool.id } });
    const base = { canonicalEvidenceId: "new-evidence", projectRunId: run.id, createdAt: new Date(), targetLink: f.project.targetLinks[0],
      site: f.sites[0], placedUrl: `${f.sites[0]!.url}/post/one`, status: "succeeded", publicLinkClass: "strict_dofollow",
      publicLinkReason: "canonical_evidence:new-evidence", publicLinkVerifiedAt: new Date() };
    const list = vi.spyOn(reads, "list").mockResolvedValue([base, { ...base, canonicalEvidenceId: "second-check", placedUrl: `${base.placedUrl}#top` },
      { ...base, canonicalEvidenceId: "historical", createdAt: new Date(0), placedUrl: `${base.placedUrl}/old` },
      { ...base, canonicalEvidenceId: "other-run", projectRunId: "other-run", placedUrl: `${base.placedUrl}/other` }] as never);
    await prisma.placementPool.update({ where: { id: pool.id }, data: { nextRunAt: new Date(0) } });
    await pools.advance(pool.id);
    expect((await pools.list(f.project.id))[0]).toMatchObject({ successCount: 1, status: "RUNNING" });
    await prisma.domainJourney.updateMany({ where: { runId: run.id }, data: { status: "STOPPED" } });
    await prisma.projectRun.update({ where: { id: run.id }, data: { status: "completed" } });
    list.mockResolvedValue([base, { ...base, canonicalEvidenceId: "another-post", placedUrl: `${f.sites[1]!.url}/post/two`, site: f.sites[1] }] as never);
    await prisma.placementPool.update({ where: { id: pool.id }, data: { nextRunAt: new Date(0) } });
    await pools.advance(pool.id);
    expect((await pools.list(f.project.id))[0]).toMatchObject({ successCount: 2, status: "COMPLETED", lastReason: "SUCCESS_GOAL_REACHED" });
    expect(await prisma.projectRun.count({ where: { placementPoolId: pool.id } })).toBe(1);
    list.mockRestore();
  });

  it.each(["budget", "deadline", "removed-domain"] as const)("settles %s without dispatching external work", async (boundary) => {
    const f = await fixture(2, true);
    const pools = new PlacementPoolService(prisma as never, f.projects, new PlacementReadService(prisma as never));
    const pool = await pools.start(f.project.id, { idempotencyKey: randomUUID(), input: { targetLinkId: f.project.targetLinks[0]!.id,
      successGoal: 2, maximumUsd: 2, maxDomains: 2, preferredDomains: f.sites.map((site) => site.domain) } });
    if (boundary === "budget") await prisma.placementPool.update({ where: { id: pool.id }, data: { allocatedUsd: 2 } });
    if (boundary === "deadline") await prisma.placementPool.update({ where: { id: pool.id }, data: { deadlineAt: new Date(0) } });
    if (boundary === "removed-domain") await prisma.site.deleteMany({ where: { id: { in: f.sites.map((site) => site.id) } } });
    await pools.advance(pool.id);
    expect((await pools.list(f.project.id))[0]).toMatchObject({ status: "EXHAUSTED", lastReason: boundary === "budget" ? "POOL_BUDGET_EXHAUSTED" : boundary === "deadline" ? "POOL_DEADLINE_REACHED" : "POOL_CANDIDATES_EXHAUSTED" });
    expect(await prisma.projectRun.count({ where: { placementPoolId: pool.id } })).toBe(0);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  async function fixture(count: number, singleTarget = false) {
    const suffix = randomUUID();
    const project = await prisma.project.create({ data: { number: `batch-${suffix}`, targetUrl: "https://target.example", requiredLinks: count, maxBudgetUsd: 20,
      targetLinks: { create: Array.from({ length: singleTarget ? 1 : count }, (_, i) => ({ position: i, url: `https://target.example/${i}`, linkFormat: "plain_url" as const })) } }, include: { targetLinks: { orderBy: { position: "asc" } } } });
    const sites = await Promise.all(Array.from({ length: count }, (_, i) => prisma.site.create({ data: { domain: `${i}-${suffix}.batch.example`, url: `https://${i}-${suffix}.batch.example`, automationAllowed: true,
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${suffix}:${i}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: i + 1, scope: ["automation:execute", "content:publish"] } } } })));
    const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true", VNEXT_BROWSER_EXECUTION_PREPAID: "true",
      CAPTCHA_PROVIDER: "capmonster", CAPMONSTER_API_KEY: "synthetic-never-sent", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03" });
    const route: ConveyorExecutionRoute = { route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", accountRouteKind: "ACCOUNTLESS", mailboxRequired: false, adapterVersionId: `adapter-${suffix}` };
    const resolver = { resolveConveyorRoute: vi.fn(async (_input: { siteId: string }): Promise<ConveyorExecutionRoute> => route) };
    const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
    const deliver = vi.fn(async () => undefined);
    const repository = new PlatformConveyorRepository(prisma as never);
    const conveyors = new PlatformConveyorService(repository, {} as never, { addPlacementConveyorJob: deliver } as never, new PlatformFlagsService(config), resolver as never, {} as never, runtime as never, config);
    ownedProjects.push(project.id);
    const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
    const projects = new ProjectsService(prisma as never, new AuditService(prisma as never, { markWritten() {} } as never), {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);
    const input = { entries: sites.map((site, i) => ({ domain: site.domain, targetLinkId: project.targetLinks[singleTarget ? 0 : i]!.id })), researchBudgetUsd: .52, executionBudgetUsd: .26, maxCaptchaSolves: 1 };
    const prepare = async (runId: string) => {
      for (const [i, site] of sites.entries()) await journeys.advance({ projectId: project.id, targetLinkId: project.targetLinks[singleTarget ? 0 : i]!.id, siteId: site.id, domain: site.domain, runId });
    };
    return { project, sites, input, projects, journeys, resolver, route, deliver, prepare };
  }
});
