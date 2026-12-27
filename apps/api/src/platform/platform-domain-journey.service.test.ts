import { describe, expect, it, vi } from "vitest";
import { readProjectRunBudget } from "../projects/project-budget";
vi.mock("../projects/project-budget", async (importOriginal) => ({
  ...await importOriginal<typeof import("../projects/project-budget")>(),
  readProjectRunBudget: vi.fn(async (_db: unknown, input: { maximumUsd: number }) => ({ spentUsd: 0, reservedResearchUsd: 0, remainingUsd: input.maximumUsd })),
}));
import { decideDomainJourney, DomainJourneyService, failureCodeForJourneyDecision, placementAttemptScopeForJourney, reconcileDomainJourneyDecision } from "./platform-domain-journey.service";

describe("DomainJourney", () => {
  it("keeps one durable stage for unknown, candidate, exact, and verified routes", () => {
    expect(decideDomainJourney({ attempt: null, route: route("NO_EXACT_ADAPTER") }).status).toBe("DISCOVERY_REQUIRED");
    expect(decideDomainJourney({ attempt: null, route: route("VNEXT_CANDIDATE_READY", "candidate-1") }).status).toBe("CANDIDATE_READY");
    expect(decideDomainJourney({ attempt: null, route: { ...route("VNEXT_SEMANTIC_ADAPTER_READY"), route: "KNOWN" } }).status).toBe("EXECUTION_QUEUED");
    expect(decideDomainJourney({ attempt: attempt({ verifiedPublic: true, outcome: "VERIFIED_PUBLIC" }), route: route("NO_EXACT_ADAPTER") }).status).toBe("VERIFIED_PUBLIC");
  });

  it("records a terminal conveyor receipt as a clear stopped reason instead of polling it forever", () => {
    expect(decideDomainJourney({
      attempt: attempt({ outcome: "TERMINAL_FAILURE", blockerCode: "ACCOUNT_IDENTIFIER_REJECTED" }),
      route: route("VNEXT_CANDIDATE_READY", "candidate-1"),
    })).toMatchObject({
      status: "STOPPED",
      reason: "EXECUTION_TERMINAL:TERMINAL_FAILURE:ACCOUNT_IDENTIFIER_REJECTED",
    });
  });

  it("does not stop while a conveyor receipt is still in progress", () => {
    expect(decideDomainJourney({
      attempt: attempt({ status: "RUNNING", outcome: null }),
      route: route("VNEXT_CANDIDATE_READY", "candidate-1"),
    })).toMatchObject({ status: "CANDIDATE_READY" });
  });

  it("keeps an in-flight research batch queued instead of creating duplicate research", () => {
    const resolvedDecision = decideDomainJourney({ attempt: null, route: route("NO_EXACT_ADAPTER") });
    expect(reconcileDomainJourneyDecision({
      persistedStatus: "RESEARCH_QUEUED",
      persistedCandidateId: null,
      attempt: null,
      resolvedDecision,
      researchTerminalReason: null,
    })).toMatchObject({ status: "RESEARCH_QUEUED", reason: "research_pending" });
  });

  it("keeps an in-flight conveyor queued until a terminal receipt arrives", () => {
    const resolvedDecision = decideDomainJourney({ attempt: attempt({ status: "RUNNING" }), route: route("VNEXT_CANDIDATE_READY", "candidate-1") });
    expect(reconcileDomainJourneyDecision({
      persistedStatus: "EXECUTION_QUEUED",
      persistedCandidateId: "candidate-1",
      attempt: attempt({ status: "RUNNING" }),
      resolvedDecision,
      researchTerminalReason: null,
    })).toMatchObject({ status: "EXECUTION_QUEUED", reason: "execution_pending" });
  });

  it("turns a terminal research receipt into a clear stop", () => {
    const resolvedDecision = decideDomainJourney({ attempt: null, route: route("NO_EXACT_ADAPTER") });
    expect(reconcileDomainJourneyDecision({
      persistedStatus: "RESEARCH_QUEUED",
      persistedCandidateId: null,
      attempt: null,
      resolvedDecision,
      researchTerminalReason: "DOMAIN_RESEARCH_TERMINAL:worker_delivery_exhausted",
    })).toMatchObject({ status: "STOPPED", reason: "DOMAIN_RESEARCH_TERMINAL:worker_delivery_exhausted" });
  });

  it("scopes execution receipts by ProjectRun rather than the unrelated PlatformRun identifier", () => {
    expect(placementAttemptScopeForJourney({ projectId: "project-1", siteId: "site-1", projectRunId: "project-run-1" }))
      .toEqual({ siteId: "site-1", conveyor: { projectRunId: "project-run-1" } });
    expect(placementAttemptScopeForJourney({ projectId: "project-1", siteId: "site-1" }))
      .toEqual({ siteId: "site-1", conveyor: { projectRun: { projectId: "project-1" } } });
  });

  it("preserves active research receipt and persists terminal diagnostic", () => {
    expect(failureCodeForJourneyDecision("RESEARCH_QUEUED", "research_pending", "research_batch:batch-1")).toBe("research_batch:batch-1");
    expect(failureCodeForJourneyDecision("STOPPED", "EXECUTION_TERMINAL:TERMINAL_FAILURE", "research_batch:batch-1"))
      .toBe("EXECUTION_TERMINAL:TERMINAL_FAILURE");
  });

  it("starts durable research without requiring a human actor", async () => {
    const service = Object.create(DomainJourneyService.prototype) as any;
    const queueResearch = vi.fn(async () => "batch-autonomous");
    service.queueResearch = queueResearch;
    service.prisma = {
      domainJourney: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: "journey-1", status: "DISCOVERY_REQUIRED" })),
        update: vi.fn(async (_input: unknown) => ({ id: "journey-1", status: "RESEARCH_QUEUED" })),
      },
      site: { findUnique: vi.fn(async () => ({ domain: "site.test", automationAllowed: true })) },
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1", status: "queued", budgetMaxUsd: .26, project: { status: "queued", maxBudgetUsd: .26 } })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
    };
    service.resolver = { resolveConveyorRoute: vi.fn(async () => route("NO_EXACT_ADAPTER")) };

    await expect(service.advance({
      projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "unknown.example", runId: "run-1",
    })).resolves.toMatchObject({ status: "RESEARCH_QUEUED", reason: "research_queued" });
    expect(queueResearch).toHaveBeenCalledWith("site-1", undefined, .26, { projectId: "project-1", projectRunId: "run-1" }, undefined, .26);
  });

  it("creates an autonomous research batch when no actor is supplied", async () => {
    const service = Object.create(DomainJourneyService.prototype) as any;
    const start = vi.fn(async () => ({ id: "batch-autonomous" }));
    service.prisma = { user: { findUnique: vi.fn() }, adapterFactoryBatch: { findFirst: vi.fn(async () => null) } };
    service.laboratory = {
      preview: vi.fn(async () => ({ admitted: true, candidatePlan: {}, previewHash: "preview", limits: { maxBatchUsd: .1 } })),
      start,
    };

    await expect(service.queueResearch("site-1", undefined, .52, { projectId: "project-1", projectRunId: "run-1" })).resolves.toBe("batch-autonomous");
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ kind: "PREPARE_ADAPTER", siteIds: ["site-1"] }), undefined, { projectId: "project-1", projectRunId: "run-1" });
  });
  it.each(["KNOWN", "UNKNOWN"])("materializes, admits and delivers a %s route through the canonical conveyor", async (kind) => {
    const { service, calls, prisma, conveyors } = executionHarness();
    const ready = readyRoute(kind);
    service.resolver.resolveConveyorRoute.mockResolvedValue(ready);
    await expect(service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" }))
      .resolves.toMatchObject({ status: "EXECUTION_QUEUED" });
    expect(calls).toEqual(["submit", "admit", "schedule"]);
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.objectContaining({
      routeFence: expect.objectContaining(kind === "KNOWN" ? { requiredRoute: "KNOWN", adapterVersionId: "adapter-1" } : { requiredRoute: "UNKNOWN", candidateId: "candidate-1" }),
    }), "domain-journey:journey-1:run:run-1", undefined, { projectRunId: "run-1", slot: 0 }, expect.objectContaining({ status: "READY" }));
    expect(prisma.domainJourney.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "EXECUTION_QUEUED" }) }));
  });

  it.each(["ADMISSION_PENDING", "RUNNING"])("recovers a %s conveyor without resubmission or changing its frozen cost", async (status) => {
    const { service, calls, prisma, conveyors } = executionHarness();
    prisma.domainJourney.findUnique.mockResolvedValue({ id: "journey-1", projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", runId: "run-1", status: "EXECUTION_QUEUED" });
    prisma.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", targetLinkId: "target-1", status, attempts: [{ siteId: "site-1" }] }]);
    service.config.get = () => undefined; // A changed tariff must not block delivery of the admitted intent.
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(calls).toEqual(status === "ADMISSION_PENDING" ? ["admit", "schedule"] : ["schedule"]);
    expect(conveyors.submitProject).not.toHaveBeenCalled();
    expect(prisma.project.findUnique).not.toHaveBeenCalled();
  });

  it("does not deliver when canonical admission fails", async () => {
    const { service, calls, conveyors } = executionHarness();
    conveyors.admitPreparedProjectRun.mockImplementation(async () => { calls.push("admit"); throw new Error("PROJECT_RUN_NOT_EXECUTABLE"); });
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(calls).toEqual(["submit", "admit"]);
    expect(conveyors.scheduleProjectRun).not.toHaveBeenCalled();
  });

  it("reserves candidate AI within the existing run envelope instead of pricing it as free replay", async () => {
    const { service, conveyors } = executionHarness();
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.objectContaining({ perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26 }), expect.anything(), undefined, expect.anything(), expect.objectContaining({
      safeMaximumUsd: .26, quotes: expect.arrayContaining([expect.objectContaining({ category: "ai", state: "KNOWN", safeMaximumUsd: .23 })]),
    }));
  });

  it.each(["paused", "stopped", "manual_review"])("does not resubmit or deliver a %s run", async (status) => {
    const { service, prisma, calls } = executionHarness();
    prisma.projectRun.findUnique.mockResolvedValue({ projectId: "project-1", status, budgetMaxUsd: .26, project: { status, maxBudgetUsd: .26 } });
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(calls).toEqual([]);
    expect(prisma.placementConveyor.findMany).not.toHaveBeenCalled();
  });

  it("does not start unknown-domain research after the project is paused", async () => {
    const { service, prisma } = executionHarness();
    prisma.projectRun.findUnique.mockResolvedValue({ projectId: "project-1", status: "paused", budgetMaxUsd: .26, project: { status: "paused", maxBudgetUsd: .26 } });
    service.resolver.resolveConveyorRoute.mockResolvedValue(route("NO_EXACT_ADAPTER"));
    service.queueResearch = vi.fn();
    await expect(service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" }))
      .resolves.toMatchObject({ reason: "DOMAIN_JOURNEY_PROJECT_NOT_EXECUTABLE" });
    expect(service.queueResearch).not.toHaveBeenCalled();
    expect(service.resolver.resolveConveyorRoute).not.toHaveBeenCalled();
  });

  it("uses the persisted run and target binding when a caller omits runId", async () => {
    const { service, prisma } = executionHarness();
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test" });
    expect(prisma.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      siteId: "site-1", conveyor: { projectRunId: "run-1", targetLinkId: "target-1" },
    } }));
  });

  it("refuses research whose minimum preview exceeds the project envelope", async () => {
    const { service } = executionHarness();
    service.laboratory = { preview: vi.fn(async () => ({ admitted: true, candidatePlan: {}, limits: { maxBatchUsd: .261 } })), start: vi.fn() };
    await expect(service.queueResearch("site-1", undefined, .26, { projectId: "project-1", projectRunId: "run-1" })).rejects.toThrow("DOMAIN_JOURNEY_RESEARCH_BUDGET_EXHAUSTED");
    expect(service.laboratory.preview).toHaveBeenLastCalledWith(expect.objectContaining({ maxAiAttemptsPerSite: 1 }));
    expect(service.laboratory.start).not.toHaveBeenCalled();
  });

  it("resumes a committed research batch after a crash without a second reservation", async () => {
    const { service, prisma } = executionHarness();
    prisma.adapterFactoryBatch.findFirst.mockResolvedValue({ id: "research-existing" });
    service.laboratory = { preview: vi.fn(), start: vi.fn() };
    await expect(service.queueResearch("site-1", undefined, 1, { projectId: "project-1", projectRunId: "run-1" })).resolves.toBe("research-existing");
    expect(service.laboratory.preview).not.toHaveBeenCalled();
    expect(service.laboratory.start).not.toHaveBeenCalled();
  });

  it("selects one research attempt when two would consume the reserved execution allowance", async () => {
    const { service } = executionHarness();
    service.laboratory = {
      preview: vi.fn().mockResolvedValueOnce({ admitted: true, candidatePlan: {}, limits: { maxBatchUsd: .52 } })
        .mockResolvedValueOnce({ admitted: true, candidatePlan: {}, limits: { maxBatchUsd: .261 }, previewHash: "hash-one" }),
      start: vi.fn(async () => ({ id: "research-one" })),
    };
    await expect(service.queueResearch("site-1", undefined, .6, { projectId: "project-1", projectRunId: "run-1" })).resolves.toBe("research-one");
    expect(service.laboratory.start).toHaveBeenCalledWith(expect.objectContaining({ maxAiAttemptsPerSite: 1, maxBatchUsd: .261 }), undefined, { projectId: "project-1", projectRunId: "run-1" });
  });

  it("subtracts research spending and reservations before setting the execution envelope", async () => {
    const { service, conveyors } = executionHarness();
    vi.mocked(readProjectRunBudget).mockResolvedValueOnce({ spentUsd: .1, reservedResearchUsd: .06, remainingUsd: .1 });
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.objectContaining({ perDomainAiBudgetUsd: .1, globalAiBudgetUsd: .1 }), expect.anything(), undefined, expect.anything(), expect.objectContaining({ safeMaximumUsd: .1 }));
  });

  it.each(["missing", "revoked", "expired", "scope", "disabled"])("blocks %s permission before materialization or recovery admission", async (failure) => {
    const { service, prisma, calls } = executionHarness();
    const site = permittedSite();
    if (failure === "missing") site.permissionEvidence = [];
    if (failure === "revoked") site.permissionEvidence[0]!.revokedAt = new Date() as any;
    if (failure === "expired") site.permissionEvidence[0]!.validUntil = new Date(0) as any;
    if (failure === "scope") site.permissionEvidence[0]!.scope = ["automation:execute"];
    if (failure === "disabled") site.automationAllowed = false;
    prisma.site.findUnique.mockResolvedValue(site);
    prisma.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", targetLinkId: "target-1", status: "ADMISSION_PENDING", attempts: [{ siteId: "site-1" }] }]);
    await expect(service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" })).resolves.toMatchObject({ status: "STOPPED" });
    expect(calls).toEqual([]);
    expect(prisma.placementConveyor.findMany).not.toHaveBeenCalled();
  });

  it("reuses a proven typed API credential after restart without creating another account", async () => {
    const { service, prisma, conveyors } = executionHarness();
    const site = { ...permittedSite(), requiresProxy: false, requiresCaptcha: false, accountCredentials: [{
      id: "credential-1", status: "confirmed", confirmedAt: new Date(), firstSubmittedAt: new Date(),
      secretRef: "fulfillment_auth_" + "a".repeat(40), writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT",
      registrationOwnerIdentity: "fulfillment_typed_api_" + "a".repeat(24), registrationPlanHash: "a".repeat(64), registrationBindingHash: "b".repeat(64), emailAccountId: null, emailAccount: null,
    }] };
    prisma.site.findUnique.mockResolvedValue(site);
    const ready = { ...readyRoute("KNOWN"), accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "TYPED_API" };
    service.resolver.resolveConveyorRoute.mockResolvedValue(ready);
    const get = service.config.get;
    service.config.get = (key: string) => key === "VNEXT_TYPED_API_EXECUTION_PREPAID" ? "true" : get(key);
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test" });
    expect(service.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: true, existingCredentialAccessKind: "TYPED_API_TOKEN" }));
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.objectContaining({
      maxCaptchaSolves: 0,
      routeFence: expect.objectContaining({ requiredRoute: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL" }),
      existingAccounts: [expect.objectContaining({ credentialId: "credential-1", credentialAccessKind: "TYPED_API_TOKEN" })],
    }), expect.anything(), undefined, expect.anything(), expect.anything());
  });

  it("fails closed when an account-required route has ambiguous confirmed credentials", async () => {
    const { service, prisma, conveyors } = executionHarness();
    prisma.site.findUnique.mockResolvedValue({ ...permittedSite(), requiresProxy: false, accountCredentials: [
      { id: "credential-1", status: "confirmed", confirmedAt: new Date(), secretRef: "secret-1", emailAccount: { status: "available", secretRef: "mail-1" } },
      { id: "credential-2", status: "confirmed", confirmedAt: new Date(), secretRef: "secret-2", emailAccount: { status: "available", secretRef: "mail-2" } },
    ] } as any);
    service.resolver.resolveConveyorRoute.mockResolvedValue({ ...readyRoute("KNOWN"), accountRouteKind: "FRESH_REGISTRATION" });
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(conveyors.submitProject).not.toHaveBeenCalled();
    expect(prisma.domainJourney.update).toHaveBeenCalledWith(expect.objectContaining({ data: { failureCode: "DOMAIN_JOURNEY_ACCOUNT_ROUTE_CHANGED" } }));
  });

  it("allows one CAPTCHA solve for a fresh semantic candidate even when the stale site flag is false", async () => {
    const { service, prisma, conveyors } = executionHarness();
    prisma.site.findUnique.mockResolvedValue({ ...permittedSite(), requiresProxy: false, requiresCaptcha: false, accountCredentials: [] } as any);
    service.resolver.resolveConveyorRoute.mockResolvedValue({ ...readyRoute(), accountRouteKind: "FRESH_REGISTRATION", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true });
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.objectContaining({ maxCaptchaSolves: 1 }), expect.anything(), undefined, expect.anything(), expect.objectContaining({ status: "READY" }));
  });

  it("loads an eligible proxy tariff and carries its bound quote to the conveyor", async () => {
    const { service, prisma, conveyors } = executionHarness();
    prisma.site.findUnique.mockResolvedValue({ ...permittedSite(), requiresProxy: true });
    prisma.proxyEndpoint.findMany.mockResolvedValue([{ pool: { id: "pool-1", provider: "provider", costModel: "per_request", perUseCostUsd: .01, perUseSafeMaximumUsd: .02, updatedAt: new Date("2026-08-24") } }]);
    await service.advance({ projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", domain: "site.test", runId: "run-1" });
    expect(conveyors.submitProject).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, expect.anything(), expect.objectContaining({
      status: "READY", quotes: expect.arrayContaining([expect.objectContaining({ category: "proxy", state: "KNOWN", safeMaximumUsd: .02 })]),
    }));
    expect(prisma.proxyEndpoint.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "active", pool: expect.anything() }) }));
  });

});

function attempt(input: Partial<{ verifiedPublic: boolean; outcome: string | null; status: string; blockerCode: string | null }> = {}) {
  return {
    verifiedPublic: false,
    platformRunId: "run-1",
    outcome: null,
    status: "TERMINAL",
    blockerCode: null,
    ...input,
  };
}

function route(reasonCode: string, candidateId?: string) {
  return {
    route: "UNKNOWN" as const,
    reasonCode,
    adapterEligibilityClass: "UNKNOWN" as const,
    executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
    ...(candidateId ? { candidateId, candidateRef: "candidate-ref", candidateHash: "sha256:" + "0".repeat(64) } : {}),
  };
}

function readyRoute(kind: string = "UNKNOWN") {
  return { ...route(kind === "KNOWN" ? "VNEXT_SEMANTIC_ADAPTER_READY" : "VNEXT_CANDIDATE_READY", kind === "KNOWN" ? undefined : "candidate-1"),
    route: kind, ...(kind === "KNOWN" ? { adapterVersionId: "adapter-1" } : {}), accountRouteKind: "ACCOUNTLESS", semanticExecutorKind: "SEMANTIC_BROWSER" };
}

function executionHarness() {
  const calls: string[] = [];
  const journey = { id: "journey-1", projectId: "project-1", targetLinkId: "target-1", siteId: "site-1", runId: "run-1", status: "CANDIDATE_READY" };
  const prisma = {
    domainJourney: {
      findUnique: vi.fn(async () => journey),
      findUniqueOrThrow: vi.fn(async () => ({ ...journey, status: "EXECUTION_QUEUED" })),
      upsert: vi.fn(async ({ update }: any) => ({ ...journey, ...update })),
      update: vi.fn(async ({ data }: any) => ({ ...journey, ...data })),
    },
    placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
    adapterFactoryBatch: { findFirst: vi.fn(async () => null as { id: string } | null) },
    placementConveyor: { findMany: vi.fn(async () => [] as any[]) },
    project: { findUnique: vi.fn(async () => ({ id: "project-1", maxBudgetUsd: 1 })), updateMany: vi.fn(async () => ({ count: 1 })) },
    projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1", status: "queued", budgetMaxUsd: .26, project: { status: "queued", maxBudgetUsd: .26 } })), updateMany: vi.fn(async () => ({ count: 1 })) },
    site: { findUnique: vi.fn(async (): Promise<any> => ({ ...permittedSite(), requiresProxy: false, requiresCaptcha: true })) },
    targetLink: { findUnique: vi.fn(async () => ({ id: "target-1" })) },
    proxyEndpoint: { findMany: vi.fn(async () => [] as any[]) },
    $transaction: vi.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
  };
  const conveyors = {
    submitProject: vi.fn(async () => { calls.push("submit"); return { id: "conveyor-1" }; }),
    admitPreparedProjectRun: vi.fn(async () => { calls.push("admit"); }),
    scheduleProjectRun: vi.fn(async () => { calls.push("schedule"); }),
  };
  const config: Record<string, string> = { VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true", CAPTCHA_PROVIDER: "rucaptcha", RUCAPTCHA_API_KEY: "fixture", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03" };
  const service = Object.assign(Object.create(DomainJourneyService.prototype), {
    prisma, conveyors, config: { get: (key: string) => config[key] }, logger: { warn: vi.fn() },
    resolver: { resolveConveyorRoute: vi.fn(async () => readyRoute()) },
  });
  return { service, calls, prisma, conveyors };
}

function permittedSite() {
  return { id: "site-1", domain: "site.test", status: "candidate", automationAllowed: true, disabledUntil: null,
    permissionEvidence: [{ id: "permission-1", siteId: "site-1", scope: ["automation:execute", "content:publish"], revokedAt: null, validUntil: null }],
  };
}
