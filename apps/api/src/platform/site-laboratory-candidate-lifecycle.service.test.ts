import { VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { SiteLaboratoryCandidateLifecycleService } from "./site-laboratory-candidate-lifecycle.service";
import {
  SITE_LABORATORY_PREPARATION_SOURCE,
  SITE_LABORATORY_EVIDENCE_VALIDATOR_REVISION,
  createSiteLaboratoryCandidatePlan,
} from "./site-laboratory-contract";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";

const HASH = `sha256:${"a".repeat(64)}`;

describe("re-observation batches (contract reobservation-20261004)", () => {
  const STARTED = new Date("2026-10-04T10:00:00.000Z");
  const reobserve = async (h: ReturnType<typeof setup>, observation: Record<string, unknown> = { id: "enrichment-1", siteId: "site-1", contentHash: "content-hash", observedAt: new Date("2026-10-04T10:00:05.000Z") }) => {
    const batch = await h.prisma.adapterFactoryBatch.findUniqueOrThrow();
    Object.assign(batch, { startedAt: STARTED, filters: { ...batch.filters, reobservation: { schemaVersion: "site-laboratory-reobservation-v1", supersedesBatchId: "prior-1", ordinal: 1 } } });
    h.prisma.anonymousSiteEnrichment.findUnique.mockResolvedValue(observation as never);
    return batch;
  };

  it("publishes a manifest from its own fresh HTTP observation and never calls a model, records AI cost or promotes", async () => {
    const h = setup({ maxAttemptsPerSite: 1, browserObservation: true });
    await reobserve(h);
    await expect(h.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });
    expect(h.prisma.browserSiteObservation.findFirst).not.toHaveBeenCalled();             // no prior browser observation
    expect(h.packages.materializeBrowser).not.toHaveBeenCalled();
    expect(h.packages.materializeHttp).toHaveBeenCalledWith({ siteId: "site-1", source: { id: "enrichment-1", expectedContentHash: "content-hash" } });
    expect(h.qualifications.qualify).toHaveBeenCalledWith(expect.objectContaining({ decisionProvenance: expect.objectContaining({ batchId: "batch-1" }) }));
    expect(h.manifests.create).toHaveBeenCalledTimes(1);
    expect(h.candidates.create).not.toHaveBeenCalled();
    expect(h.factory.recordCost).not.toHaveBeenCalled();
    expect(h.prisma.vNextAdapterCandidateDraft.updateMany).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { idempotencyKey: "factory:reobservation-manifest:batch-1:site-1" },
      create: expect.objectContaining({ eventType: "reobservation_manifest_ready", payload: {
        siteId: "site-1", domain: "example.test", manifestId: "manifest-1", manifestHash: "manifest-hash", observationId: "enrichment-1", packageId: "package-1", qualificationId: "qualification-1",
      } }),
    }));
    expect(h.tx.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_completed" }) }));
  });

  it("does not repeat a published site on a retry", async () => {
    const h = setup({ maxAttemptsPerSite: 1 });
    const batch = await reobserve(h);
    batch.events.push({ eventType: "reobservation_manifest_ready", payload: { siteId: "site-1" } });
    await h.service.processBatchFromWorker("batch-1");
    expect(h.manifests.create).not.toHaveBeenCalled();
    expect(h.candidates.create).not.toHaveBeenCalled();
  });

  it.each([
    ["an observation of another site", { id: "enrichment-1", siteId: "site-2", contentHash: "content-hash", observedAt: new Date("2026-10-04T10:00:05.000Z") }],
    ["an observation older than the batch", { id: "enrichment-1", siteId: "site-1", contentHash: "content-hash", observedAt: new Date("2026-10-03T08:05:00.000Z") }],
  ])("refuses %s as not fresh, writes no manifest and leaves the factory status alone", async (_label, observation) => {
    const h = setup({ maxAttemptsPerSite: 1 });
    await reobserve(h, observation);
    await h.service.processBatchFromWorker("batch-1");
    expect(h.manifests.create).not.toHaveBeenCalled();
    expect(h.candidates.create).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({
      eventType: "candidate_preparation_site_failed", payload: expect.objectContaining({ blocker: "SITE_LABORATORY_OBSERVATION_NOT_FRESH" }) }) }));
  });

  it("refuses a batch without a start time and an insufficient site", async () => {
    const h = setup({ maxAttemptsPerSite: 1 });
    const batch = await reobserve(h);
    Object.assign(batch, { startedAt: null });
    await h.service.processBatchFromWorker("batch-1");
    expect(h.manifests.create).not.toHaveBeenCalled();
    const h2 = setup({ maxAttemptsPerSite: 1 });
    const batch2 = await reobserve(h2);
    batch2.sites[0]!.status = "enrichment_insufficient";
    await h2.service.processBatchFromWorker("batch-1");
    expect(h2.packages.materializeHttp).not.toHaveBeenCalled();
    expect(h2.candidates.create).not.toHaveBeenCalled();
  });

  it("leaves an ordinary preparation batch calling the model as before", async () => {
    const h = setup();
    await h.service.processBatchFromWorker("batch-1");
    expect(h.candidates.create).toHaveBeenCalled();
    expect(h.prisma.adapterFactoryBatchEvent.upsert).not.toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "reobservation_manifest_ready" }) }));
  });
});

describe("SiteLaboratoryCandidateLifecycleService", () => {
  it("continues insufficient HTTP evidence through a project browser batch before AI", async () => {
    const h = setup();
    const batch = await h.prisma.adapterFactoryBatch.findUniqueOrThrow();
    Object.assign(batch, { projectRunId: "run-owned" });
    batch.sites[0]!.status = "enrichment_insufficient";
    Object.assign(h.tx, { $executeRaw: vi.fn(), projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1", status: "running", project: { status: "running" } })) } });
    h.packages.findEligibleBrowserObservation.mockResolvedValueOnce(null).mockResolvedValue({ id: "browser-1", contentHash: "browser-hash" });
    await h.service.processBatchFromWorker("batch-1");
    expect(h.factory.prepareProjectBrowser).toHaveBeenCalledWith("batch-1", "site-1");
    expect(h.packages.materializeHttp).not.toHaveBeenCalled();
    expect(h.packages.materializeBrowser).toHaveBeenCalledWith({ siteId: "site-1", source: { id: "browser-1", expectedContentHash: "browser-hash" } });
    expect(h.candidates.create).toHaveBeenCalledTimes(2);
  });

  it("preserves a security research stop without a browser fallback", async () => {
    const h = setup();
    const batch = await h.prisma.adapterFactoryBatch.findUniqueOrThrow();
    Object.assign(batch, { projectRunId: "run-owned" });
    batch.sites[0]!.status = "enrichment_insufficient";
    h.prisma.anonymousSiteEnrichment.findUnique.mockResolvedValue({ id: "enrichment-1", contentHash: "hash", blockedReason: "blocked_security" } as never);
    await h.service.processBatchFromWorker("batch-1");
    expect(h.factory.prepareProjectBrowser).not.toHaveBeenCalled();
    expect(h.candidates.create).not.toHaveBeenCalled();
    expect(h.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ payload: expect.objectContaining({ blocker: "SITE_LABORATORY_RESEARCH:blocked_security" }) }) }));
  });

  it("keeps the first AI receipt but starts no correction after the project pauses", async () => {
    const harness = setup();
    const batch = await harness.prisma.adapterFactoryBatch.findUniqueOrThrow();
    Object.assign(batch, { projectRunId: "run-owned" });
    let status = "running";
    Object.assign(harness.tx, {
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1", status, project: { status } })) },
    });
    harness.candidates.create.mockReset().mockImplementationOnce(async () => {
      status = "paused";
      return candidate("candidate-1", VNextAdapterCandidateDraftStatus.INVALID, 1);
    });
    await expect(harness.service.processBatchFromWorker("batch-1")).rejects.toThrow("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
    expect(harness.candidates.create).toHaveBeenCalledTimes(1);
    expect(harness.factory.recordCost).toHaveBeenCalledTimes(1);
    expect(harness.tx.adapterFactoryBatch.updateMany).not.toHaveBeenCalled();
  });
  it("keeps an adapter review-only when its current permission no longer permits promotion", async () => {
    const harness = setup();
    harness.prisma.vNextAdapterCandidateDraft.updateMany.mockResolvedValue({ count: 0 });
    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });
    expect(harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(harness.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({
      eventType: "candidate_preparation_site_failed", payload: expect.objectContaining({ blocker: "SITE_LABORATORY_PERMISSION_NOT_ADMITTED" }),
    }) }));
    expect(harness.prisma.vNextAdapterCandidateDraft.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ site: {
      status: { in: ["candidate", "active"] }, automationAllowed: true,
      OR: [{ disabledUntil: null }, { disabledUntil: { lte: expect.any(Date) } }],
      permissionEvidence: { some: { revokedAt: null, AND: [
        { OR: [{ validUntil: null }, { validUntil: { gt: expect.any(Date) } }] },
        { scope: { hasEvery: ["content:publish", "automation:execute"] } },
      ] } },
    } }) }));
  });

  it("continues frozen research into accepted evidence and one validation-bound correction", async () => {
    const harness = setup();

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.factory.processHttpBatchFromWorker).not.toHaveBeenCalled();
    expect(harness.packages.materializeHttp).toHaveBeenCalledWith({
      siteId: "site-1",
      source: { id: "enrichment-1", expectedContentHash: "content-hash" },
    });
    expect(harness.qualifications.qualify).toHaveBeenCalledWith(expect.objectContaining({
      verdict: "ACCEPTED",
      reasonCode: "VALIDATED",
      reasonDetail: "AUTOMATIC_RESEARCH_VALIDATION",
      validatorRevision: SITE_LABORATORY_EVIDENCE_VALIDATOR_REVISION,
      decisionProvenance: { kind: "SITE_LABORATORY_AUTO", authorityHash: planHash(), batchId: "batch-1", actorId: "operator-1" },
    }));
    expect(harness.candidates.create).toHaveBeenNthCalledWith(1, { manifestId: "manifest-1", expectedManifestHash: "manifest-hash", attemptOrdinal: 1, maxPhysicalProviderAttempts: 1 });
    expect(harness.candidates.create).toHaveBeenNthCalledWith(2, { manifestId: "manifest-1", expectedManifestHash: "manifest-hash", attemptOrdinal: 2, correctionCandidateId: "candidate-1", maxPhysicalProviderAttempts: 1 });
    expect(harness.prisma.vNextAdapterCandidateDraft.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "candidate-2", status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, site: expect.objectContaining({ automationAllowed: true, permissionEvidence: expect.objectContaining({ some: expect.objectContaining({ revokedAt: null }) }) }) }),
      data: { status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE },
    });
    expect(harness.factory.recordCost).toHaveBeenCalledTimes(2);
    expect(harness.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_site_completed" }) }));
    expect(harness.tx.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "completed" }) }));
  });

  it("prefers a fresh factory browser route map when preparing the AI candidate", async () => {
    const harness = setup({ browserObservation: true });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.packages.materializeBrowser).toHaveBeenCalledWith({
      siteId: "site-1",
      source: { id: "browser-observation-1", expectedContentHash: "browser-content-hash" },
    });
    expect(harness.packages.materializeHttp).not.toHaveBeenCalled();
  });

  it("prepares a candidate without a separate permission binding", async () => {
    const harness = setup({ changedPermission: true });

    await harness.service.processBatchFromWorker("batch-1");

    expect(harness.packages.materializeHttp).toHaveBeenCalled();
    expect(harness.candidates.create).toHaveBeenCalled();
  });

  it("lets the queue retry a transient provider failure without terminalizing the site", async () => {
    const harness = setup({ transientCandidateFailure: true });

    await expect(harness.service.processBatchFromWorker("batch-1")).rejects.toThrow("provider_timeout");

    expect(harness.prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "AI_INVALID" } }));
    expect(harness.prisma.adapterFactoryBatchEvent.upsert).not.toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_site_failed" }) }));
    expect(harness.tx.adapterFactoryBatch.updateMany).not.toHaveBeenCalled();
  });

  it("does not spend a correction call on a non-retryable provider failure", async () => {
    const harness = setup({ nonRetryableCandidateFailure: true });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.candidates.create).toHaveBeenCalledTimes(1);
    expect(harness.prisma.adapterFactoryCandidate.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "AI_INVALID" } }));
  });

  it("uses the same single correction budget when attempt one is valid but misses required routes", async () => {
    const harness = setup({ draftCandidate: true });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.candidates.create).toHaveBeenCalledTimes(2);
    expect(harness.candidates.create).toHaveBeenNthCalledWith(2, { manifestId: "manifest-1", expectedManifestHash: "manifest-hash", attemptOrdinal: 2, correctionCandidateId: "candidate-draft", maxPhysicalProviderAttempts: 1 });
  });

  it("does not dispatch a correction when the research plan allows one AI attempt", async () => {
    const harness = setup({ draftCandidate: true, maxAttemptsPerSite: 1 });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.candidates.create).toHaveBeenCalledTimes(1);
  });

  it("preserves old HTTP-only batches by delegating to the existing factory", async () => {
    const harness = setup({ preparation: false });
    harness.factory.processHttpBatchFromWorker.mockResolvedValue({ id: "legacy-batch" });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "legacy-batch" });

    expect(harness.factory.processHttpBatchFromWorker).toHaveBeenCalledWith("batch-1");
    expect(harness.candidates.create).not.toHaveBeenCalled();
  });

  it("rejects a preparation plan from an older candidate pipeline", async () => {
    const harness = setup({ candidatePipelineVersion: "accepted-evidence-vnext-candidate-v5" });

    await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

    expect(harness.packages.materializeHttp).not.toHaveBeenCalled();
    expect(harness.qualifications.qualify).not.toHaveBeenCalled();
    expect(harness.manifests.create).not.toHaveBeenCalled();
    expect(harness.candidates.create).not.toHaveBeenCalled();
    expect(harness.factory.recordCost).not.toHaveBeenCalled();
    expect(harness.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ eventType: "candidate_preparation_site_failed", payload: expect.objectContaining({ blocker: "SITE_LABORATORY_CANDIDATE_PLAN_CHANGED" }) }),
    }));
  });
});

function setup(options: { preparation?: boolean; changedPermission?: boolean; transientCandidateFailure?: boolean; nonRetryableCandidateFailure?: boolean; draftCandidate?: boolean; maxAttemptsPerSite?: 1 | 2; candidatePipelineVersion?: string; browserObservation?: boolean } = {}) {
  const permission = permissionRow(options.changedPermission ? "changed" : "registry-digest");
  const plan = createSiteLaboratoryCandidatePlan({
    researchPreviewHash: HASH,
    materializerVersion: "selected-site-evidence-package-v1",
    candidatePipelineVersion: options.candidatePipelineVersion ?? AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
    siteIds: ["site-1"],
    maxAttemptsPerSite: options.maxAttemptsPerSite ?? 2,
    maxAiCalls: options.maxAttemptsPerSite ?? 2,
    maxAiUsd: (options.maxAttemptsPerSite ?? 2) * .26,
  });
  const batch = {
    id: "batch-1",
    status: "running",
    filters: options.preparation === false ? { source: "explicit_selection_preview_v1", selectionPreviewHash: HASH } : { source: SITE_LABORATORY_PREPARATION_SOURCE, selectionPreviewHash: HASH, candidatePlan: plan },
    allowedStages: options.preparation === false ? ["http_enrichment"] : ["http_enrichment", "ai_candidate"],
    stopRequestedAt: null,
    approvedById: "operator-1",
    events: [{ eventType: "http_stage_completed", payload: {} }],
    sites: [{ siteId: "site-1", status: "enrichment_useful", enrichmentId: "enrichment-1", site: { domain: "example.test" } }],
  };
  const tx = {
    adapterFactoryBatch: { updateMany: vi.fn(async () => ({ count: 1 })) },
    adapterFactoryBatchEvent: { upsert: vi.fn(async ({ create }) => create) },
  };
  const prisma = {
    adapterFactoryBatch: {
      findUniqueOrThrow: vi.fn(async () => batch),
      findUnique: vi.fn(async () => ({ stopRequestedAt: null })),
    },
    anonymousSiteEnrichment: { findUnique: vi.fn(async () => ({ id: "enrichment-1", contentHash: "content-hash" })) },
    browserSiteObservation: { findFirst: vi.fn(async () => options.browserObservation ? ({ id: "browser-observation-1", contentHash: "browser-content-hash" }) : null) },
    sitePermissionEvidence: { findFirst: vi.fn(async () => permission) },
    vNextAdapterCandidateDraft: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => candidate("candidate-ready", VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE, 2)),
    },
    adapterFactoryCandidate: { findUnique: vi.fn(async () => ({ id: "factory-candidate-1" })), updateMany: vi.fn(async () => ({ count: 1 })) },
    adapterFactoryBatchEvent: { upsert: vi.fn(async ({ create }) => create) },
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  const factory = { prepareProjectBrowser: vi.fn(async () => ({ id: "browser-batch-1" })), processHttpBatchFromWorker: vi.fn(), batchDetail: vi.fn(async () => ({ id: "batch-1" })), recordCost: vi.fn(async () => ({})) };
  const packaged = (sourceKind: "http" | "browser") => ({
    package: {
      id: "package-1", packageHash: "package-hash", schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", domain: "example.test",
      facts: [{ kind: "AUTONOMOUS_RESEARCH", value: { source: "test" } }, { kind: "CONTROL", value: { target: "placement" } }],
      counters: sourceKind === "browser" ? { httpRequests: 0, browserRequests: 1, browserContexts: 1 } : { httpRequests: 1, browserRequests: 0, browserContexts: 0 },
      provenance: { acquisition: { materializerVersion: "selected-site-evidence-package-v1", sourceKind } },
    },
    qualificationStatus: "UNQUALIFIED",
    nextAction: "AUTONOMOUS_QUALIFICATION_READY",
  });
  const packages = {
    findEligibleBrowserObservation: prisma.browserSiteObservation.findFirst,
    materializeHttp: vi.fn(async () => packaged("http")),
    materializeBrowser: vi.fn(async () => packaged("browser")),
  };
  const qualifications = { qualify: vi.fn(async () => ({ id: "qualification-1", qualificationHash: "qualification-hash" })) };
  const manifests = { create: vi.fn(async () => ({ id: "manifest-1", manifestHash: "manifest-hash" })) };
  const candidates = { create: vi.fn()
    .mockResolvedValueOnce(candidate("candidate-1", VNextAdapterCandidateDraftStatus.INVALID, 1))
    .mockResolvedValueOnce(candidate("candidate-2", VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, 2)) };
  if (options.transientCandidateFailure) candidates.create.mockReset().mockRejectedValue(new Error("provider_timeout"));
  if (options.nonRetryableCandidateFailure) candidates.create.mockReset().mockResolvedValue(candidate("candidate-provider-failure", VNextAdapterCandidateDraftStatus.INVALID, 1, {
    valid: false,
    errors: ["AI_PROVIDER_AUTHENTICATION_FAILED"],
    providerFailure: { reasonCode: "AI_PROVIDER_AUTHENTICATION_FAILED", retryable: false },
    retryAllowed: false,
  }));
  if (options.draftCandidate) candidates.create.mockReset()
    .mockResolvedValueOnce(candidate("candidate-draft", VNextAdapterCandidateDraftStatus.DRAFT, 1, { valid: true, errors: [], blockers: ["PLACEMENT_ROUTE_INCOMPLETE", "PUBLIC_VERIFICATION_PRE_CANARY_UNPROVEN"] }))
    .mockResolvedValueOnce(candidate("candidate-static", VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, 2));
  return {
    service: new SiteLaboratoryCandidateLifecycleService(prisma as never, factory as never, packages as never, qualifications as never, manifests as never, candidates as never),
    prisma, tx, factory, packages, qualifications, manifests, candidates,
  };
}

function permissionRow(registryDigest: string) {
  return {
    id: "permission-1", siteId: "site-1", evidenceType: "operator", registrySource: "test", registryDigest,
    scope: ["content:publish", "automation:execute"], validUntil: null, revokedAt: null, policyVersion: "v1",
  };
}

function candidate(id: string, status: VNextAdapterCandidateDraftStatus, attemptOrdinal: number, validation: unknown = status === VNextAdapterCandidateDraftStatus.INVALID ? { valid: false, errors: ["unknown_action_evidence:LOGIN:1"] } : { valid: true, errors: [] }) {
  return { id, status, attemptOrdinal, validation, model: "gpt-test", inputTokens: 10, outputTokens: 5, estimatedCostUsd: .01 };
}

function planHash() {
  return createSiteLaboratoryCandidatePlan({
    researchPreviewHash: HASH,
    materializerVersion: "selected-site-evidence-package-v1",
    candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
    siteIds: ["site-1"],
    maxAttemptsPerSite: 2,
    maxAiCalls: 2,
    maxAiUsd: .52,
  }).previewHash;
}

// Integrator decisions Q1 and Q18 (2026-11-12): a candidate refusal that a redelivery cannot change is a terminal site
// failure (AI_INVALID plus one candidate_preparation_site_failed event, the batch still settles); every other failure
// keeps main's transient classification (rethrown for the queue's retry, nothing terminalized).
describe("site-laboratory terminal candidate refusals (Q1, Q18)", () => {
  const failedEvents = (harness: ReturnType<typeof setup>) => harness.prisma.adapterFactoryBatchEvent.upsert.mock.calls
    .map((call: any[]) => call[0].create)
    .filter((create: any) => create.eventType === "candidate_preparation_site_failed");

  it("classifies the candidate service's refusals: main's terminal codes and the two new ones are terminal, everything else stays transient", async () => {
    const terminal = [
      new Error("SITE_LABORATORY_RESEARCH:blocked_security"),
      new Error("SITE_LABORATORY_OBSERVATION_MISSING"),
      new Error("SITE_LABORATORY_PERMISSION_NOT_ADMITTED"),
      new Error("SITE_LABORATORY_CANDIDATE_PLAN_CHANGED"),
      new Error("site_laboratory_auto_qualification_rejected"),
      new Error("selected_site_evidence_package_invalid"),
      new Error("evidence_qualification_package_hash_mismatch"),
      new Error("accepted_evidence_manifest_hash_mismatch"),
      new BadRequestException("ai_adapter_candidate_site_not_eligible"),
      new BadRequestException("ai_adapter_candidate_permission_evidence_missing"),
      new BadRequestException("ai_adapter_candidate_evidence_empty"),
      new BadRequestException("ai_adapter_candidate_accepted_evidence_invalid"),
      new BadRequestException("ai_adapter_candidate_registration_bundle_exceeds_catalog"),
      new ConflictException("ai_adapter_candidate_attempt_already_used"),
    ];
    const transient = [
      new Error("provider_timeout"),
      new Error("connection reset"),
      Object.assign(new Error("An operation failed because it depends on one or more records that were required but not found. No record was found for a query."), { code: "P2025" }),
      new BadRequestException("ai_adapter_candidate_input_invalid"),
      new BadRequestException("ai_adapter_candidate_disabled"),
    ];
    for (const error of terminal) {
      const harness = setup();
      harness.candidates.create.mockReset().mockRejectedValue(error);
      await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });
      expect(harness.prisma.adapterFactoryCandidate.updateMany).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "AI_INVALID" } });
      expect(failedEvents(harness)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ siteId: "site-1", blocker: error.message.replace(/[^A-Za-z0-9:_-]/gu, "_") }) })]);
      expect(harness.tx.adapterFactoryBatch.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "completed" }) }));
    }
    for (const error of transient) {
      const harness = setup();
      harness.candidates.create.mockReset().mockRejectedValue(error);
      await expect(harness.service.processBatchFromWorker("batch-1")).rejects.toBe(error);
      expect(harness.prisma.adapterFactoryCandidate.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "AI_INVALID" } }));
      expect(failedEvents(harness)).toEqual([]);
      expect(harness.tx.adapterFactoryBatch.updateMany).not.toHaveBeenCalled();
    }
  });

  for (const [code, refusal] of [
    ["ai_adapter_candidate_registration_bundle_exceeds_catalog", () => new BadRequestException("ai_adapter_candidate_registration_bundle_exceeds_catalog")],
    ["ai_adapter_candidate_attempt_already_used", () => new ConflictException("ai_adapter_candidate_attempt_already_used")],
  ] as const) {
    it(`a ${code} refusal for one site fails only that site: no correction call, the other site completes and the batch settles`, async () => {
      const harness = setup();
      const batch: any = await harness.prisma.adapterFactoryBatch.findUniqueOrThrow();
      batch.sites.push({ siteId: "site-2", status: "enrichment_useful", enrichmentId: "enrichment-2", site: { domain: "second.example.test" } });
      batch.filters = { ...batch.filters, candidatePlan: createSiteLaboratoryCandidatePlan({
        researchPreviewHash: HASH,
        materializerVersion: "selected-site-evidence-package-v1",
        candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
        siteIds: ["site-1", "site-2"],
        maxAttemptsPerSite: 2,
        maxAiCalls: 4,
        maxAiUsd: 1.04,
      }) };
      const packaged: any = await harness.packages.materializeHttp();
      harness.packages.materializeHttp.mockImplementation(async (...args: any[]) => args[0]?.siteId === "site-2"
        ? { ...packaged, package: { ...packaged.package, id: "package-2", domain: "second.example.test" } }
        : packaged);
      harness.candidates.create.mockReset()
        .mockRejectedValueOnce(refusal())
        .mockResolvedValueOnce(candidate("candidate-site-2", VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, 1));

      await expect(harness.service.processBatchFromWorker("batch-1")).resolves.toEqual({ id: "batch-1" });

      expect(harness.candidates.create).toHaveBeenCalledTimes(2);
      expect(harness.candidates.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ attemptOrdinal: 1 }));
      expect(harness.candidates.create).toHaveBeenNthCalledWith(2, expect.objectContaining({ attemptOrdinal: 1 }));
      expect(harness.factory.recordCost).toHaveBeenCalledTimes(1);
      expect(harness.prisma.adapterFactoryCandidate.updateMany).toHaveBeenCalledWith({ where: { siteId: "site-1" }, data: { status: "AI_INVALID" } });
      expect(failedEvents(harness)).toEqual([expect.objectContaining({ payload: { siteId: "site-1", domain: "example.test", blocker: code } })]);
      expect(harness.prisma.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ eventType: "candidate_preparation_site_completed", payload: expect.objectContaining({ siteId: "site-2", candidateStatus: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE }) }),
      }));
      expect(harness.tx.adapterFactoryBatch.updateMany).toHaveBeenCalledWith({ where: { id: "batch-1", status: "running" }, data: expect.objectContaining({ status: "completed" }) });
      expect(harness.tx.adapterFactoryBatchEvent.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ eventType: "candidate_preparation_completed" }) }));
    });
  }
});
