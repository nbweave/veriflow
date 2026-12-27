import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { SiteLaboratoryService } from "./site-laboratory.service";

describe("SiteLaboratoryService", () => {
  const factory = {
    dashboard: vi.fn(),
    previewHttpBatchSelection: vi.fn(),
    previewCandidatePreparation: vi.fn(),
    createHttpBatch: vi.fn(),
    startHttpBatch: vi.fn(),
    recoverStalledHttpBatch: vi.fn(),
    stopUndeliverableHttpBatch: vi.fn(),
    stopHttpBatch: vi.fn(),
  };
  const conveyors = { control: vi.fn() };
  const queue = { addAdapterFactoryWorkJob: vi.fn(), adapterFactoryWorkJobState: vi.fn() };
  const adapterRegistry = { approve: vi.fn(), reject: vi.fn() };
  const prisma = {
    site: { findMany: vi.fn() },
    vNextAdapterCandidateDraft: { findMany: vi.fn() },
    adapterPlatformBinding: { findMany: vi.fn() },
    adapterVersion: { findMany: vi.fn() },
    placementConveyorAttempt: { findMany: vi.fn() },
    adapterFactoryCandidate: { findMany: vi.fn() },
    adapterFactoryCostEvent: { aggregate: vi.fn() },
    adapterFactoryBatch: { findMany: vi.fn() },
    adapterFactoryBatchEvent: { count: vi.fn(), create: vi.fn() },
    placementConveyor: { findMany: vi.fn() },
    siteAccountCredential: { findMany: vi.fn() },
    platformAccount: { findMany: vi.fn() },
    adapterFactoryBatchSite: { findMany: vi.fn() },
    resourceLease: { findMany: vi.fn() },
  };
  const user = { sub: "operator-1", email: "operator@example.test" } as any;
  let service: SiteLaboratoryService;

  beforeEach(() => {
    vi.clearAllMocks();
    queue.adapterFactoryWorkJobState.mockResolvedValue(null);
    prisma.adapterFactoryBatchEvent.count.mockResolvedValue(0);
    prisma.adapterFactoryBatchEvent.create.mockResolvedValue({});
    prisma.resourceLease.findMany.mockResolvedValue([]);
    service = new SiteLaboratoryService(prisma as any, factory as any, queue as any, adapterRegistry as any);
  });

  it("builds the operator read model with canonical evidence and honest pagination", async () => {
    const now = new Date("2026-08-24T00:00:00.000Z");
    factory.dashboard.mockResolvedValue({
      total: 1,
      items: [{ siteId: "site-1", domain: "example.test", blockers: [], spentUsd: 0.12, estimatedRemainingUsd: 0 }],
    });
    prisma.site.findMany.mockResolvedValue([{ id: "site-1", domain: "example.test", status: "active", automationAllowed: true }]);
    prisma.vNextAdapterCandidateDraft.findMany.mockResolvedValue([]);
    prisma.adapterPlatformBinding.findMany.mockResolvedValue([]);
    prisma.adapterVersion.findMany.mockResolvedValue([]);
    prisma.placementConveyorAttempt.findMany
      .mockResolvedValueOnce([{ id: "attempt-1", siteId: "site-1", conveyorId: "conveyor-1", status: "TERMINAL", outcome: "VERIFIED_PUBLIC", blockerCode: null, accountProven: true, verifiedPublic: true, operatorInterventions: 0, costUsd: 0.12, createdAt: now, conveyor: { status: "COMPLETED" } }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0 }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0, placementEvidence: { publicUrl: "https://example.test/public", checkedAt: now, verificationStatus: "verified", sourceLane: "VNEXT" } }]);
    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([]);
    prisma.adapterFactoryCostEvent.aggregate.mockResolvedValue({ _sum: { amountUsd: 0.12 } });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);
    prisma.placementConveyor.findMany.mockResolvedValue([{
      id: "conveyor-1",
      status: "RUNNING",
      inputDomains: ["example.test"],
      startedAt: now,
      finishedAt: null,
      projectRunId: "run-1",
      projectRun: { projectId: "project-1", project: { number: "PRJ-1", status: "running" } },
    }]);
    prisma.siteAccountCredential.findMany.mockResolvedValue([]);
    prisma.platformAccount.findMany.mockResolvedValue([]);
    prisma.adapterFactoryBatchSite.findMany.mockResolvedValue([]);

    const result = await service.readModel({ limit: 20, offset: 0, search: "example" });

    expect(factory.dashboard).toHaveBeenCalledWith({ siteIds: ["site-1"], limit: 1, offset: 0 });
    expect(result.pagination).toEqual({ total: 1, limit: 20, offset: 0 });
    expect(result.summary.verifiedPublicCount).toBe(1);
    expect(result.summary.autonomousVerifiedPublicCount).toBe(1);
    expect(result.summary.humanAssistedVerifiedPublicCount).toBe(0);
    expect(prisma.placementConveyorAttempt.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({
        verifiedPublic: true,
        placementEvidenceId: { not: null },
        conveyor: { projectRunId: { not: null } },
        placementEvidence: { verificationStatus: "verified", sourceLane: "VNEXT" },
      }),
    }));
    expect(result.sites[0]).toMatchObject({
      state: "VERIFIED_PUBLIC",
      account: { route: null, state: "PROVEN" },
      evidence: { count: 1, publicUrl: "https://example.test/public", verifiedAt: now.toISOString(), autonomous: true, humanAssisted: false },
    });
    expect(result.currentWork).toContainEqual(expect.objectContaining({
      id: "conveyor-1",
      kind: "CONVEYOR",
      projectId: "project-1",
      projectNumber: "PRJ-1",
      allowedActions: ["PAUSE", "STOP"],
    }));

    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([{ siteId: "site-1", status: "DEGRADED" }]);
    prisma.placementConveyorAttempt.findMany.mockReset()
      .mockResolvedValueOnce([{ id: "attempt-1", siteId: "site-1", conveyorId: "conveyor-1", status: "TERMINAL", outcome: "VERIFIED_PUBLIC", blockerCode: null, accountProven: true, verifiedPublic: true, operatorInterventions: 0, costUsd: 0.12, createdAt: now, conveyor: { status: "COMPLETED" } }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0 }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0, placementEvidence: { publicUrl: "https://example.test/public", checkedAt: now, verificationStatus: "verified", sourceLane: "VNEXT" } }]);

    const degraded = await service.readModel({ limit: 20, offset: 0, search: "example" });

    expect(degraded.sites[0]).toMatchObject({ state: "NEEDS_ATTENTION", blockerCode: "EXACT_ADAPTER_NOT_EXECUTABLE" });

    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([]);
    prisma.placementConveyorAttempt.findMany.mockReset()
      .mockResolvedValueOnce([{ id: "attempt-2", siteId: "site-1", conveyorId: "conveyor-2", status: "TERMINAL", outcome: "VERIFIED_PUBLIC", blockerCode: null, accountProven: true, verifiedPublic: true, operatorInterventions: 1, costUsd: 0.12, createdAt: now, conveyor: { status: "COMPLETED" } }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 1 }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 1, placementEvidence: { publicUrl: "https://example.test/public", checkedAt: now, verificationStatus: "verified", sourceLane: "VNEXT" } }]);

    const assisted = await service.readModel({ limit: 20, offset: 0, search: "example" });

    expect(assisted.summary).toMatchObject({ verifiedPublicCount: 1, autonomousVerifiedPublicCount: 0, humanAssistedVerifiedPublicCount: 1 });
    expect(assisted.sites[0]?.evidence).toMatchObject({ autonomous: false, humanAssisted: true });
  });

  it("surfaces a compiled exact adapter for operator review before it becomes KNOWN", async () => {
    const now = new Date("2026-08-24T00:00:00.000Z");
    const contract = accountlessAdapterContract();
    factory.dashboard.mockResolvedValue({ total: 1, items: [{ siteId: "site-1", domain: "example.test", blockers: [], spentUsd: 0.12, estimatedRemainingUsd: 0 }] });
    prisma.site.findMany.mockResolvedValue([{ id: "site-1", domain: "example.test", status: "candidate", automationAllowed: true }]);
    prisma.vNextAdapterCandidateDraft.findMany.mockResolvedValue([{ id: "candidate-1", siteId: "site-1", status: "CANARY_ELIGIBLE", contract: {}, createdAt: now }]);
    prisma.adapterPlatformBinding.findMany.mockResolvedValue([]);
    prisma.adapterVersion.findMany.mockResolvedValue([{ id: "version-1", version: 1, contract, adapter: { status: "candidate" }, vnextApproval: null }]);
    prisma.placementConveyorAttempt.findMany
      .mockResolvedValueOnce([{ id: "attempt-1", siteId: "site-1", conveyorId: "conveyor-1", status: "TERMINAL", outcome: "VERIFIED_PUBLIC", blockerCode: null, accountProven: false, verifiedPublic: true, operatorInterventions: 0, costUsd: 0.12, createdAt: now, conveyor: { status: "COMPLETED" } }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0 }])
      .mockResolvedValueOnce([{ siteId: "site-1", operatorInterventions: 0, placementEvidence: { publicUrl: "https://example.test/public", checkedAt: now, verificationStatus: "verified", sourceLane: "VNEXT" } }]);
    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([]);
    prisma.adapterFactoryCostEvent.aggregate.mockResolvedValue({ _sum: { amountUsd: 0.12 } });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);
    prisma.placementConveyor.findMany.mockResolvedValue([]);
    prisma.siteAccountCredential.findMany.mockResolvedValue([]);
    prisma.platformAccount.findMany.mockResolvedValue([]);
    prisma.adapterFactoryBatchSite.findMany.mockResolvedValue([]);

    const result = await service.readModel({ search: "example" });

    expect(result.sites[0]).toMatchObject({
      state: "VERIFIED_PUBLIC",
      adapter: { adapterVersionId: "version-1", version: 1, reviewState: "PENDING_REVIEW", approved: false },
      account: { route: "ACCOUNTLESS", state: "NOT_REQUIRED" },
    });
  });

  it("offers an isolated handoff only for one project-owned HUMAN_REQUIRED attempt", async () => {
    const now = new Date("2026-08-24T00:00:00.000Z");
    factory.dashboard.mockResolvedValue({ total: 1, items: [{ siteId: "site-1", domain: "example.test", blockers: [], spentUsd: 0, estimatedRemainingUsd: 0 }] });
    prisma.site.findMany.mockResolvedValue([{ id: "site-1", domain: "example.test", status: "active", automationAllowed: true }]);
    prisma.vNextAdapterCandidateDraft.findMany.mockResolvedValue([]);
    prisma.adapterPlatformBinding.findMany.mockResolvedValue([]);
    prisma.adapterVersion.findMany.mockResolvedValue([]);
    prisma.placementConveyorAttempt.findMany
      .mockResolvedValueOnce([{ id: "attempt-1", siteId: "site-1", conveyorId: "conveyor-1", platformRunId: "run-1", stage: "TERMINAL", status: "TERMINAL", outcome: "HUMAN_REQUIRED", blockerCode: "operator-action-required", accountProven: false, placementWrites: 0, verifiedPublic: false, placementEvidenceId: null, operatorInterventions: 0, leaseOwner: null, leaseExpiresAt: null, costUsd: 0, createdAt: now, conveyor: { status: "COMPLETED", projectRunId: "project-run-1", projectRun: { status: "manual_review", project: { status: "manual_review" } } } }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([]);
    prisma.adapterFactoryCostEvent.aggregate.mockResolvedValue({ _sum: { amountUsd: 0 } });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);
    prisma.placementConveyor.findMany.mockResolvedValue([]);
    prisma.siteAccountCredential.findMany.mockResolvedValue([]);
    prisma.platformAccount.findMany.mockResolvedValue([]);
    prisma.adapterFactoryBatchSite.findMany.mockResolvedValue([]);

    const available = await service.readModel({ search: "example" });
    expect(available.sites[0]?.handoff).toEqual({ state: "AVAILABLE", runId: "run-1", expiresAt: null });

    prisma.resourceLease.findMany.mockResolvedValue([{ siteId: "site-1", runId: "run-1", expiresAt: new Date("2026-08-24T00:15:00.000Z") }]);
    prisma.placementConveyorAttempt.findMany.mockReset()
      .mockResolvedValueOnce([{ id: "attempt-1", siteId: "site-1", conveyorId: "conveyor-1", platformRunId: "run-1", stage: "TERMINAL", status: "TERMINAL", outcome: "HUMAN_REQUIRED", blockerCode: "operator-action-required", accountProven: false, placementWrites: 0, verifiedPublic: false, placementEvidenceId: null, operatorInterventions: 1, leaseOwner: null, leaseExpiresAt: null, costUsd: 0, createdAt: now, conveyor: { status: "COMPLETED", projectRunId: "project-run-1", projectRun: { status: "manual_review", project: { status: "manual_review" } } } }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const active = await service.readModel({ search: "example" });
    expect(active.sites[0]?.handoff).toEqual({ state: "ACTIVE", runId: "run-1", expiresAt: "2026-08-24T00:15:00.000Z" });
  });

  it("opens one attention queue containing both recoverable and blocked sites", async () => {
    const now = new Date("2026-08-24T00:00:00.000Z");
    factory.dashboard.mockResolvedValue({
      total: 2,
      items: [
        { siteId: "site-needs-help", domain: "needs-help.test", blockers: [], spentUsd: 0, estimatedRemainingUsd: 0 },
        { siteId: "site-blocked", domain: "blocked.test", blockers: [], spentUsd: 0, estimatedRemainingUsd: 0 },
      ],
    });
    prisma.site.findMany.mockResolvedValue([
      { id: "site-needs-help", domain: "needs-help.test", status: "active", automationAllowed: true },
      { id: "site-blocked", domain: "blocked.test", status: "broken", automationAllowed: true },
    ]);
    prisma.vNextAdapterCandidateDraft.findMany.mockResolvedValue([{ id: "candidate-1", siteId: "site-needs-help", status: "INVALID", contract: {}, createdAt: now }]);
    prisma.adapterPlatformBinding.findMany.mockResolvedValue([]);
    prisma.adapterVersion.findMany.mockResolvedValue([]);
    prisma.placementConveyorAttempt.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    prisma.adapterFactoryCandidate.findMany.mockResolvedValue([]);
    prisma.adapterFactoryCostEvent.aggregate.mockResolvedValue({ _sum: { amountUsd: 0 } });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);
    prisma.placementConveyor.findMany.mockResolvedValue([]);
    prisma.siteAccountCredential.findMany.mockResolvedValue([]);
    prisma.platformAccount.findMany.mockResolvedValue([]);
    prisma.adapterFactoryBatchSite.findMany.mockResolvedValue([]);

    const result = await service.readModel({ state: "ATTENTION" });

    expect(result.pagination.total).toBe(2);
    expect(result.sites.map((site) => site.state)).toEqual(["NEEDS_ATTENTION", "BLOCKED"]);
  });

  it("delegates exact adapter decisions to the canonical registry", async () => {
    adapterRegistry.approve.mockResolvedValue({ state: "APPROVED" });
    adapterRegistry.reject.mockResolvedValue({ state: "REJECTED" });

    await expect(service.decideAdapter("version-1", "approve", "Verified canonical trace", user)).resolves.toEqual({ state: "APPROVED" });
    await expect(service.decideAdapter("version-1", "reject", "Trace is incomplete", user)).resolves.toEqual({ state: "REJECTED" });

    expect(adapterRegistry.approve).toHaveBeenCalledWith("version-1", "Verified canonical trace", user);
    expect(adapterRegistry.reject).toHaveBeenCalledWith("version-1", "Trace is incomplete", user);
  });

  it("delegates preview without side effects", async () => {
    const input = { siteIds: ["site-1"], concurrency: 1 };
    factory.previewHttpBatchSelection.mockResolvedValue({ admitted: false, selected: [] });
    await expect(service.preview(input)).resolves.toEqual({ admitted: false, selected: [] });
    expect(factory.previewHttpBatchSelection).toHaveBeenCalledWith(input);
  });

  it("previews adapter preparation without granting live placement", async () => {
    const input = { kind: "PREPARE_ADAPTER" as const, siteIds: ["site-1"], concurrency: 1 };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, kind: "PREPARE_ADAPTER" });

    await expect(service.preview(input)).resolves.toEqual({ admitted: true, kind: "PREPARE_ADAPTER" });

    expect(factory.previewCandidatePreparation).toHaveBeenCalledWith({ siteIds: ["site-1"], concurrency: 1 });
    expect(factory.previewHttpBatchSelection).not.toHaveBeenCalled();
  });

  it("recovers only preview-bound approved research deliveries", async () => {
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([
      { id: "batch-bound", filters: { source: "explicit_selection_preview_v1", selectionPreviewHash: `sha256:${"a".repeat(64)}` } },
      { id: "batch-legacy", filters: { source: "adaptive_readiness_v1" } },
    ]);
    queue.addAdapterFactoryWorkJob.mockResolvedValue({ id: "adapter-factory-batch-bound" });

    await expect(service.recoverApprovedResearchDeliveries()).resolves.toBe(1);
    expect(queue.addAdapterFactoryWorkJob).toHaveBeenCalledOnce();
    expect(queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith("batch-bound");
  });

  it("does not redeliver an active job and stops after the persistent delivery limit", async () => {
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "batch-bound", filters: { source: "explicit_selection_preview_v1", selectionPreviewHash: `sha256:${"a".repeat(64)}` } }]);
    queue.adapterFactoryWorkJobState.mockResolvedValueOnce("waiting").mockResolvedValueOnce("failed");

    await expect(service.recoverApprovedResearchDeliveries()).resolves.toBe(0);
    prisma.adapterFactoryBatchEvent.count.mockResolvedValue(3);
    await expect(service.recoverApprovedResearchDeliveries()).resolves.toBe(0);

    expect(queue.addAdapterFactoryWorkJob).not.toHaveBeenCalled();
    expect(factory.stopUndeliverableHttpBatch).toHaveBeenCalledWith("batch-bound");
  });

  it("reconciles stale running research before recovering approved deliveries", async () => {
    prisma.adapterFactoryBatch.findMany.mockResolvedValueOnce([{ id: "batch-stale" }]).mockResolvedValueOnce([]);
    factory.recoverStalledHttpBatch.mockResolvedValue(true);

    await expect(service.recoverResearchWork(new Date("2026-08-24T01:00:00.000Z"))).resolves.toBe(0);

    expect(factory.recoverStalledHttpBatch).toHaveBeenCalledWith("batch-stale");
    expect(prisma.adapterFactoryBatch.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: expect.objectContaining({ status: "running", startedAt: { lt: new Date("2026-08-24T00:40:00.000Z") } }) }));
  });

  it("creates a preview-bound batch and hands it to the dedicated worker queue", async () => {
    factory.createHttpBatch.mockResolvedValue({ id: "batch-1", status: "approved" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "batch-1", filters: { source: "explicit_selection_preview_v1", selectionPreviewHash: `sha256:${"a".repeat(64)}` } }]);
    queue.addAdapterFactoryWorkJob.mockResolvedValue({ id: "adapter-factory-batch-1" });

    const previewHash = `sha256:${"a".repeat(64)}`;
    await expect(service.start({ kind: "READONLY_RESEARCH", siteIds: ["site-1"], maxBatchUsd: 0.008, concurrency: 2, previewHash }, user)).resolves.toEqual({ id: "batch-1", kind: "FACTORY_BATCH", status: "queued" });
    expect(factory.createHttpBatch).toHaveBeenCalledWith({ siteIds: ["site-1"], maxBatchUsd: 0.008, concurrency: 2, selectionPreviewHash: previewHash }, { id: user.sub, email: user.email });
    expect(queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith("batch-1");
  });

  it("queues a replayable adapter preparation plan", async () => {
    const previewHash = `sha256:${"b".repeat(64)}`;
    const researchPreviewHash = `sha256:${"a".repeat(64)}`;
    const candidatePlan = { previewHash, siteIds: ["site-1"] };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, previewHash, researchPreviewHash, limits: { maxBatchUsd: .528 }, candidatePlan });
    factory.createHttpBatch.mockResolvedValue({ id: "batch-prepare", status: "approved" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "batch-prepare", filters: { source: "site_laboratory_prepare_v1", selectionPreviewHash: researchPreviewHash } }]);
    queue.addAdapterFactoryWorkJob.mockResolvedValue({ id: "adapter-factory-batch-prepare" });

    await expect(service.start({ kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .528, concurrency: 1, previewHash }, user)).resolves.toEqual({ id: "batch-prepare", kind: "FACTORY_BATCH", status: "queued" });

    expect(factory.createHttpBatch).toHaveBeenCalledWith({ siteIds: ["site-1"], maxBatchUsd: .528, concurrency: 1, selectionPreviewHash: researchPreviewHash, candidatePlan }, { id: user.sub, email: user.email });
    expect(queue.addAdapterFactoryWorkJob).toHaveBeenCalledWith("batch-prepare");
  });

  it("passes a well-formed re-observation to persistence and refuses every malformed one before any write", async () => {
    const previewHash = `sha256:${"b".repeat(64)}`;
    const researchPreviewHash = `sha256:${"a".repeat(64)}`;
    const candidatePlan = { previewHash, siteIds: ["site-1"] };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, previewHash, researchPreviewHash, limits: { maxBatchUsd: .268 }, candidatePlan });
    factory.createHttpBatch.mockResolvedValue({ id: "batch-successor", status: "approved" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);
    const base = { kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, previewHash };
    const reobservation = { supersedesBatchId: "cmus3y0jr0007qz01eiimg8oe", reason: "fresh observation for the recovery candidate" };
    await service.start({ ...base, reobservation }, user);
    await service.start({ ...base, maxAiAttemptsPerSite: 1, reobservation: { ...reobservation, reason: "x".repeat(200) } }, user);
    expect(factory.createHttpBatch).toHaveBeenNthCalledWith(1, { siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, selectionPreviewHash: researchPreviewHash, candidatePlan, reobservation }, { id: user.sub, email: user.email });
    factory.createHttpBatch.mockClear(); factory.previewCandidatePreparation.mockClear();
    for (const bad of [
      { ...base, reobservation: null },
      { ...base, reobservation: "cmus3y0jr0007qz01eiimg8oe" },
      { ...base, reobservation: { supersedesBatchId: reobservation.supersedesBatchId } },
      { ...base, reobservation: { ...reobservation, extra: 1 } },
      { ...base, reobservation: { ...reobservation, supersedesBatchId: "CMUS3Y0JR0007QZ01EIIMG8OE" } },
      { ...base, reobservation: { ...reobservation, supersedesBatchId: "short" } },
      { ...base, reobservation: { ...reobservation, supersedesBatchId: 7 } },
      { ...base, reobservation: { ...reobservation, reason: "ab" } },
      { ...base, reobservation: { ...reobservation, reason: "   ab   " } },
      { ...base, reobservation: { ...reobservation, reason: "x".repeat(201) } },
      { ...base, reobservation: { ...reobservation, reason: "two\nlines here" } },
      { ...base, reobservation: { ...reobservation, reason: "tab\there" } },
      { ...base, reobservation: { ...reobservation, reason: "<b>markup</b>" } },
      { ...base, reobservation: { ...reobservation, reason: 42 } },
      { ...base, kind: "READONLY_RESEARCH", reobservation },
      { ...base, siteIds: ["site-1", "site-2"], reobservation },
      { ...base, maxAiAttemptsPerSite: 2, reobservation },
    ]) {
      await expect(service.start(bad, user)).rejects.toThrow("SITE_LABORATORY_REOBSERVATION_INVALID");
    }
    expect(factory.previewCandidatePreparation).not.toHaveBeenCalled();
    expect(factory.createHttpBatch).not.toHaveBeenCalled();
  });

  it("passes internal project ownership to persistence before research delivery", async () => {
    const previewHash = `sha256:${"b".repeat(64)}`;
    const researchPreviewHash = `sha256:${"a".repeat(64)}`;
    const candidatePlan = { previewHash, siteIds: ["site-1"] };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, previewHash, researchPreviewHash, limits: { maxBatchUsd: .528 }, candidatePlan });
    factory.createHttpBatch.mockResolvedValue({ id: "owned", status: "approved" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "owned", filters: { source: "site_laboratory_prepare_v1", selectionPreviewHash: researchPreviewHash } }]);
    const owner = { projectId: "project-1", projectRunId: "run-1" };
    await service.start({ kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .528, concurrency: 1, previewHash }, user, owner);
    expect(factory.createHttpBatch).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), owner);
    expect(factory.createHttpBatch.mock.invocationCallOrder[0]).toBeLessThan(queue.addAdapterFactoryWorkJob.mock.invocationCallOrder[0]!);
  });

  it("preserves a one-attempt AI ceiling when confirming preparation", async () => {
    const previewHash = `sha256:${"b".repeat(64)}`;
    const researchPreviewHash = `sha256:${"a".repeat(64)}`;
    const candidatePlan = { previewHash, siteIds: ["site-1"], maxAttemptsPerSite: 1 };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, previewHash, researchPreviewHash, limits: { maxBatchUsd: .268 }, candidatePlan });
    factory.createHttpBatch.mockResolvedValue({ id: "batch-prepare-one", status: "approved" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([{ id: "batch-prepare-one", filters: { source: "site_laboratory_prepare_v1", selectionPreviewHash: researchPreviewHash } }]);
    queue.addAdapterFactoryWorkJob.mockResolvedValue({ id: "adapter-factory-batch-prepare-one" });

    await expect(service.start({ kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .268, concurrency: 1, previewHash, maxAiAttemptsPerSite: 1 }, user))
      .resolves.toEqual({ id: "batch-prepare-one", kind: "FACTORY_BATCH", status: "queued" });

    expect(factory.previewCandidatePreparation).toHaveBeenCalledWith({ siteIds: ["site-1"], concurrency: 1, maxAiAttemptsPerSite: 1 });
  });

  it("reports an existing terminal batch honestly instead of calling it queued", async () => {
    const previewHash = `sha256:${"b".repeat(64)}`;
    const researchPreviewHash = `sha256:${"a".repeat(64)}`;
    const candidatePlan = { previewHash, siteIds: ["site-1"] };
    factory.previewCandidatePreparation.mockResolvedValue({ admitted: true, previewHash, researchPreviewHash, limits: { maxBatchUsd: .528 }, candidatePlan });
    factory.createHttpBatch.mockResolvedValue({ id: "batch-terminal", status: "completed" });
    prisma.adapterFactoryBatch.findMany.mockResolvedValue([]);

    await expect(service.start({ kind: "PREPARE_ADAPTER", siteIds: ["site-1"], maxBatchUsd: .528, concurrency: 1, previewHash }, user)).resolves.toEqual({ id: "batch-terminal", kind: "FACTORY_BATCH", status: "completed" });

    expect(queue.addAdapterFactoryWorkJob).not.toHaveBeenCalled();
  });

  it("fails closed when the laboratory is asked to construct a live run", async () => {
    await expect(service.start({ kind: "LIVE", siteIds: ["site-1"] }, user)).rejects.toMatchObject({ message: "SITE_LABORATORY_LIVE_START_REQUIRES_PROJECTS" });
    expect(factory.createHttpBatch).not.toHaveBeenCalled();
    expect(queue.addAdapterFactoryWorkJob).not.toHaveBeenCalled();
  });

  it("keeps live conveyor controls out of Site Laboratory and rejects factory resume", async () => {
    await expect(service.control("conveyor", "conveyor-1", { action: "STOP", reason: "operator stop" }, user)).rejects.toMatchObject({ message: "SITE_LABORATORY_LIVE_CONTROL_REQUIRES_PROJECTS" });
    expect(conveyors.control).not.toHaveBeenCalled();
    await expect(service.control("conveyor", "conveyor-1", { action: "PAUSE", reason: "operator pause" }, user)).rejects.toMatchObject({ message: "SITE_LABORATORY_CONTROL_ACTION_INVALID" });
    await expect(service.control("factory", "batch-1", { action: "RESUME", reason: "operator resume" }, user)).rejects.toMatchObject({ message: "SITE_LABORATORY_CONTROL_ACTION_INVALID" });
  });
});

function accountlessAdapterContract() {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1",
    exactDomain: "example.test",
    accountRoute: "ACCOUNTLESS",
    executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "candidate:accountless",
    publicEvidenceId: "evidence:one",
    entrypoints: { placement: "https://example.test/new" },
    routes: { PLACEMENT: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
      { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
    ] },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
