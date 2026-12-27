import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { ProjectsService } from "../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { PlatformFlagsService } from "./platform-flags";
import type { ConveyorExecutionRoute } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import type { PlacementIntentRef } from "./platform-placement-fulfillment";

const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("project domain journey admission on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => { await prisma.$connect(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it.each(["candidate", "known"] as const)("starts a %s route through persisted preparation, admission and queue delivery", async (kind) => {
    const fixture = await createFixture(prisma, kind);
    const realAdmit = fixture.repository.admitPreparedProjectRun.bind(fixture.repository);
    const admission = vi.spyOn(fixture.repository, "admitPreparedProjectRun").mockImplementation(async (runId, ids, actorId) => {
      expect(await prisma.projectRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ executionAdmittedAt: null });
      expect(await prisma.placementConveyor.findMany({ where: { projectRunId: runId }, select: { id: true, status: true } }))
        .toEqual(ids.map((id) => ({ id, status: "ADMISSION_PENDING" })));
      expect(fixture.deliver).not.toHaveBeenCalled();
      return realAdmit(runId, ids, actorId);
    });

    await fixture.projects.start(fixture.project.id, undefined, { journeyDomain: fixture.domain });
    expect(admission).toHaveBeenCalledTimes(1);
    await assertAdmitted(fixture);
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: fixture.target.id } });
    expect((conveyor.policy as { routeFence: { requiredRoute: string } }).routeFence.requiredRoute).toBe(kind === "known" ? "KNOWN" : "UNKNOWN");
    expect(await prisma.placementMutationIntent.count({ where: { siteId: fixture.site.id } })).toBe(0);
    expect(await prisma.platformRun.count({ where: { siteId: fixture.site.id } })).toBe(0);
  });

  it("persists the full allowed project budget on a domain journey run", async () => {
    const fixture = await createFixture(prisma, "candidate", 10);
    await fixture.projects.start(fixture.project.id, undefined, { journeyDomain: fixture.domain });
    const run = await prisma.projectRun.findFirstOrThrow({ where: { projectId: fixture.project.id } });
    expect(Number(run.budgetMaxUsd)).toBe(10);
    await assertAdmitted(fixture);
  });

  it("admits a new explicit batch after a completed navigation failure with no external mutation", async () => {
    const fixture = await createFixture(prisma, "candidate", 2);
    await fixture.projects.start(fixture.project.id, undefined, { journeyDomain: fixture.domain });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: fixture.target.id } });
    await prisma.placementConveyorAttempt.updateMany({ where: { conveyorId: conveyor.id }, data: {
      status: "TERMINAL", outcome: "UNSUPPORTED", blockerCode: "exploration_limit_reached",
      startedAt: new Date(), finishedAt: new Date(), registrationSubmits: 0, placementWrites: 0, verifiedPublic: false,
    } });
    await prisma.placementConveyor.update({ where: { id: conveyor.id }, data: { status: "COMPLETED", finishedAt: new Date() } });
    await prisma.projectRun.update({ where: { id: conveyor.projectRunId! }, data: { status: "insufficient_sites" } });
    await prisma.project.update({ where: { id: fixture.project.id }, data: { status: "insufficient_sites" } });
    const preview = await fixture.projects.previewDomainBatch(fixture.project.id, {
      entries: [{ domain: fixture.domain, targetLinkId: fixture.target.id }], researchBudgetUsd: .65, executionBudgetUsd: 1.15, maxCaptchaSolves: 0,
    });
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]!.blockers).not.toContain("DOMAIN_BATCH_SITE_ALREADY_CONSUMED");
    expect(await prisma.placementMutationIntent.count({ where: { siteId: fixture.site.id } })).toBe(0);
    expect(await prisma.placementConveyorAttempt.count({ where: { siteId: fixture.site.id } })).toBe(1);
  });

  it("recovers a crash after preparation without creating another conveyor or attempt", async () => {
    const fixture = await createFixture(prisma, "candidate");
    const admission = vi.spyOn(fixture.repository, "admitPreparedProjectRun").mockRejectedValueOnce(new Error("SIMULATED_CRASH_BEFORE_ADMISSION"));
    await fixture.projects.start(fixture.project.id, undefined, { journeyDomain: fixture.domain });
    const before = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: fixture.target.id } });
    expect(before.status).toBe("ADMISSION_PENDING");
    expect(fixture.deliver).not.toHaveBeenCalled();
    expect(await prisma.projectRun.findUniqueOrThrow({ where: { id: before.projectRunId! } })).toMatchObject({ executionAdmittedAt: null });
    admission.mockRestore();

    await fixture.journeys.refreshPending();
    await assertAdmitted(fixture);
    await fixture.journeys.refreshPending();
    expect(await prisma.placementConveyor.findMany({ where: { targetLinkId: fixture.target.id }, select: { id: true } })).toEqual([{ id: before.id }]);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: before.id } })).toBe(1);
  });

  it.each(["pause", "stop"] as const)("does not admit or deliver prepared research after Project.%s", async (action) => {
    const fixture = await createFixture(prisma, "candidate");
    const admission = vi.spyOn(fixture.repository, "admitPreparedProjectRun").mockRejectedValueOnce(new Error("SIMULATED_CRASH_BEFORE_ADMISSION"));
    await fixture.projects.start(fixture.project.id, undefined, { journeyDomain: fixture.domain });
    admission.mockRestore();
    await fixture.projects[action](fixture.project.id);
    await fixture.journeys.refreshPending();
    const run = await prisma.projectRun.findFirstOrThrow({ where: { projectId: fixture.project.id } });
    expect(run).toMatchObject({ status: action === "pause" ? "paused" : "stopped", executionAdmittedAt: null });
    expect(await prisma.project.findUniqueOrThrow({ where: { id: fixture.project.id } })).toMatchObject({ status: run.status });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { projectRunId: run.id } });
    expect(conveyor).toMatchObject({ status: "STOPPED" });
    // The timer also visits other fixtures in this shared integration database.
    expect(fixture.deliver).not.toHaveBeenCalledWith(conveyor.id, expect.any(String));
  });

  it.each([false, true])("recovers a persisted handoff with stop=%s and no duplicate receipts", async (stop) => {
    const f = await createFixture(prisma, "candidate");
    await f.projects.start(f.project.id, undefined, { journeyDomain: f.domain });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: f.target.id }, include: { attempts: true } });
    const attempt = conveyor.attempts[0]!;
    const claim = await f.repository.claim(conveyor.id, attempt.id, "handoff-test", new Date(Date.now() + 30 * 60_000));
    if (!claim || claim.state !== "claimed") throw new Error("fixture not claimed");
    const flags = new PlatformFlagsService(new ConfigService({ BROWSER_EXECUTION_ENABLED: "true" }));
    const runs = new PlatformRunService(prisma as never, flags);
    const run = await runs.createConveyorRun({ attemptId: attempt.id, conveyorId: conveyor.id, siteId: f.site.id, entityId: f.target.id, budgetMaxUsd: .26 });
    await f.repository.bindRun(attempt.id, run.id, { leaseOwner: claim.leaseOwner, leaseGeneration: claim.leaseGeneration });
    const queue = { addFulfillmentWorkJob: vi.fn(async () => undefined), addPlacementConveyorJob: vi.fn(async () => undefined) };
    const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(Date.now() + 20_000));
    if (stop) {
      await f.projects.stop(f.project.id);
      await fulfillment.recover();
      expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({ status: "TERMINAL", blockerCode: "operator-stop-requested" });
    } else {
      await Promise.all([fulfillment.ensure(run.intentId as PlacementIntentRef), fulfillment.ensure(run.intentId as PlacementIntentRef)]);
      await fulfillment.recover();
    }
    expect(await prisma.platformRunEvent.count({ where: { runId: run.id, eventType: "FULFILLMENT_ACCEPTED" } })).toBe(1);
    expect(await prisma.platformRunEvent.count({ where: { runId: run.id, eventType: "FULFILLMENT_WORK_REQUESTED" } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { siteId: f.site.id } })).toBe(0);
  });

  async function assertAdmitted(fixture: Awaited<ReturnType<typeof createFixture>>) {
    const run = await prisma.projectRun.findFirstOrThrow({ where: { projectId: fixture.project.id } });
    expect(run.executionAdmittedAt).toBeInstanceOf(Date);
    expect(run.status).toBe("queued");
    const conveyors = await prisma.placementConveyor.findMany({ where: { projectRunId: run.id }, include: { attempts: true } });
    expect(conveyors).toHaveLength(1);
    expect(conveyors[0]).toMatchObject({ status: "RUNNING", targetLinkId: fixture.target.id, projectRunSlot: 0 });
    expect(conveyors[0]!.attempts).toHaveLength(1);
    expect(fixture.deliver).toHaveBeenCalledWith(conveyors[0]!.id, conveyors[0]!.attempts[0]!.id);
    expect(await prisma.domainJourney.findFirstOrThrow({ where: { projectId: fixture.project.id } })).toMatchObject({ status: "EXECUTION_QUEUED", runId: run.id });
  }
});

async function createFixture(prisma: PrismaClient, kind: "candidate" | "known", maxBudgetUsd = .26) {
  const suffix = randomUUID();
  const domain = `${suffix}.journey.example.test`;
  const project = await prisma.project.create({ data: { number: `journey-${suffix}`, targetUrl: "https://target.example.test", requiredLinks: 1, maxBudgetUsd } });
  const target = await prisma.targetLink.create({ data: { projectId: project.id, url: project.targetUrl, linkFormat: "plain_url" } });
  const site = await prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false } });
  await prisma.sitePermissionEvidence.create({ data: {
    siteId: site.id, evidenceType: "synthetic", evidenceReference: `synthetic:${domain}`,
    registrySource: "postgres-journey-fixture", registryDigest: randomUUID(), registryRow: 1,
    scope: ["automation:execute", "content:publish"],
  } });
  const config = new ConfigService({
    BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
    VNEXT_BROWSER_EXECUTION_PREPAID: "true", CAPTCHA_PROVIDER: "capmonster", CAPMONSTER_API_KEY: "synthetic-never-sent",
    VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.03",
  });
  const route: ConveyorExecutionRoute = {
    route: kind === "known" ? "KNOWN" : "UNKNOWN",
    reasonCode: kind === "known" ? "VNEXT_SEMANTIC_ADAPTER_READY" : "VNEXT_CANDIDATE_READY",
    adapterEligibilityClass: "EXECUTABLE", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER",
    accountRouteKind: "ACCOUNTLESS", mailboxRequired: false,
    ...(kind === "known" ? { adapterVersionId: `adapter-${suffix}` } : { candidateId: `candidate-${suffix}`, candidateRef: `candidate:${suffix}`, candidateHash: `sha256:${"a".repeat(64)}` }),
  };
  const resolver = { resolveConveyorRoute: vi.fn(async () => route) };
  const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
  const deliver = vi.fn(async () => undefined);
  const repository = new PlatformConveyorRepository(prisma as never);
  const conveyors = new PlatformConveyorService(repository, {} as never, { addPlacementConveyorJob: deliver } as never, new PlatformFlagsService(config), resolver as never, {} as never, runtime as never, config);
  const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
  const audit = new AuditService(prisma as never, { markWritten() {} } as never);
  const projects = new ProjectsService(prisma as never, audit, {} as never, { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);
  return { project, target, site, domain, repository, projects, journeys, deliver };
}
