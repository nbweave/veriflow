import { VERIFIED_PUBLIC_ATTEMPT_WHERE } from "./verified-public-summary";
import { BadRequestException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAdapterFactoryService, type FactoryHttpBatchSelectionPreviewInput } from "./platform-adapter-factory.service";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState } from "./platform-vnext-semantic-adapter";
import { QueueService } from "../common/queue.service";
import { SITE_LABORATORY_PREPARATION_SOURCE, siteLaboratoryCandidatePlan } from "./site-laboratory-contract";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";
import { projectPipelineFailure } from "./platform-pipeline-failure";
import type { ProjectResearchOwnership } from "../projects/project-research-budget";

export type SiteLaboratoryState = "NEW" | "RESEARCHING" | "CANDIDATE_READY" | "ADAPTER_READY" | "RUNNING" | "VERIFIED_PUBLIC" | "NEEDS_ATTENTION" | "BLOCKED";
type SiteLaboratoryStateFilter = SiteLaboratoryState | "ATTENTION";
export type SiteLaboratoryAction = "STOP";

type StartInput = {
  kind: "READONLY_RESEARCH" | "PREPARE_ADAPTER";
  siteIds: string[];
  maxBatchUsd: number;
  concurrency: number;
  previewHash: string;
  maxAiAttemptsPerSite?: 1 | 2;
  /** Optional: one fresh read-only observation succeeding one stopped preparation batch (PREPARE_ADAPTER, one site, 1 attempt). */
  reobservation?: { supersedesBatchId: string; reason: string };
};

type ControlInput = { action: SiteLaboratoryAction; reason: string };
const MAX_RESEARCH_DELIVERIES = 3;
const STALE_RESEARCH_BATCH_MS = 20 * 60_000;

@Injectable()
export class SiteLaboratoryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SiteLaboratoryService.name);
  private recoveryTimer: NodeJS.Timeout | null = null;
  constructor(
    private readonly prisma: PrismaService,
    private readonly factory: PlatformAdapterFactoryService,
    private readonly queue: QueueService,
    private readonly adapterRegistry: PlatformVNextAdapterRegistryService,
  ) {}

  onModuleInit() {
    const recover = () => void this.recoverResearchWork().catch((error) => this.logger.warn(`Site research delivery recovery failed: ${error instanceof Error ? error.message : "unknown"}`));
    recover();
    this.recoveryTimer = setInterval(recover, 30_000);
    this.recoveryTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryTimer = null;
  }

  async recoverResearchWork(now = new Date()) {
    const stale = await this.prisma.adapterFactoryBatch.findMany({
      where: { type: "HTTP_ENRICHMENT_ONLY", status: "running", stopRequestedAt: null, startedAt: { lt: new Date(now.getTime() - STALE_RESEARCH_BATCH_MS) } },
      orderBy: { startedAt: "asc" },
      take: 20,
      select: { id: true, filters: true, allowedStages: true, events: { select: { eventType: true } } },
    });
    let recoveredCandidateDeliveries = 0;
    for (const batch of stale) {
      try {
        const candidatePlan = siteLaboratoryCandidatePlan(batch.filters, batch.allowedStages);
        if (candidatePlan && batch.events.some((event) => event.eventType === "http_stage_completed") && !batch.events.some((event) => event.eventType === "candidate_preparation_completed")) {
          recoveredCandidateDeliveries += await this.recoverDelivery(batch.id, true);
          continue;
        }
        await this.factory.recoverStalledHttpBatch(batch.id);
      }
      catch (error) { this.logger.warn(`Stalled site research ${batch.id} recovery failed: ${error instanceof Error ? error.message : "unknown"}`); }
    }
    return recoveredCandidateDeliveries + await this.recoverApprovedResearchDeliveries();
  }

  async recoverApprovedResearchDeliveries() {
    const batches = await this.prisma.adapterFactoryBatch.findMany({ where: { type: "HTTP_ENRICHMENT_ONLY", status: "approved", stopRequestedAt: null }, orderBy: { createdAt: "asc" }, take: 100, select: { id: true, filters: true } });
    let queued = 0;
    for (const batch of batches) {
      const filters = batch.filters && typeof batch.filters === "object" && !Array.isArray(batch.filters) ? batch.filters as Record<string, unknown> : {};
      if (!["explicit_selection_preview_v1", SITE_LABORATORY_PREPARATION_SOURCE].includes(String(filters.source)) || typeof filters.selectionPreviewHash !== "string") continue;
      try {
        queued += await this.recoverDelivery(batch.id, true);
      } catch (error) {
        this.logger.warn(`Site research ${batch.id} delivery failed: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
    return queued;
  }

  private async recoverDelivery(batchId: string, stopWhenExhausted = false) {
    const deliveryState = await this.queue.adapterFactoryWorkJobState(batchId);
    if (deliveryState && !["completed", "failed"].includes(deliveryState)) return 0;
    const attempts = await this.prisma.adapterFactoryBatchEvent.count({ where: { batchId, eventType: "worker_delivery_enqueued" } });
    if (attempts >= MAX_RESEARCH_DELIVERIES) {
      if (stopWhenExhausted) await this.factory.stopUndeliverableHttpBatch(batchId);
      return 0;
    }
    await this.prisma.adapterFactoryBatchEvent.create({ data: { idempotencyKey: `factory:http-delivery:${batchId}:${attempts + 1}`, batchId, eventType: "worker_delivery_enqueued", payload: { attempt: attempts + 1, maxAttempts: MAX_RESEARCH_DELIVERIES } } });
    await this.queue.addAdapterFactoryWorkJob(batchId);
    return 1;
  }

  async readModel(input: { limit?: number; offset?: number; search?: string; state?: string } = {}) {
    const limit = boundedLimit(input.limit);
    const offset = boundedOffset(input.offset);
    const search = boundedSearch(input.search);
    const state = boundedState(input.state);
    const [siteRows, candidates, bindings, compiledVersions, attempts, verifiedSites, factoryCandidates, actualCost, currentBatches, currentConveyors, handoffLeases] = await Promise.all([
      this.prisma.site.findMany({
        select: { id: true, domain: true, status: true, automationAllowed: true },
        orderBy: [{ priority: "desc" }, { domain: "asc" }],
      }),
      this.prisma.vNextAdapterCandidateDraft.findMany({
        orderBy: [{ siteId: "asc" }, { createdAt: "desc" }],
        distinct: ["siteId"],
        select: { id: true, siteId: true, status: true, contract: true, createdAt: true },
      }),
      this.prisma.adapterPlatformBinding.findMany({
        where: { adapter: { type: "exact", status: { in: ["canary", "production"] } }, adapterVersionId: { not: null } },
        orderBy: { confidence: "desc" },
        select: {
          domain: true,
          adapterVersionId: true,
          adapterVersion: { select: { contract: true, vnextApproval: { select: { domain: true, contractHash: true, candidateRef: true, publicEvidenceId: true, revokedAt: true } } } },
        },
      }),
      this.prisma.adapterVersion.findMany({
        where: { sourceLane: "VNEXT", adapter: { sourceLane: "VNEXT", type: "exact" } },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          version: true,
          contract: true,
          adapter: { select: { status: true } },
          vnextApproval: { select: { domain: true, contractHash: true, candidateRef: true, publicEvidenceId: true, revokedAt: true } },
        },
      }),
      this.prisma.placementConveyorAttempt.findMany({
        where: { siteId: { not: null } },
        orderBy: [{ siteId: "asc" }, { createdAt: "desc" }],
        distinct: ["siteId"],
        select: { id: true, siteId: true, conveyorId: true, platformRunId: true, stage: true, status: true, outcome: true, blockerCode: true, accountProven: true, placementWrites: true, verifiedPublic: true, placementEvidenceId: true, operatorInterventions: true, leaseOwner: true, leaseExpiresAt: true, costUsd: true, createdAt: true, conveyor: { select: { status: true, projectRunId: true, projectRun: { select: { status: true, project: { select: { status: true } } } } } } },
      }),
      this.prisma.placementConveyorAttempt.findMany({
        where: VERIFIED_PUBLIC_ATTEMPT_WHERE,
        select: { siteId: true, operatorInterventions: true },
      }),
      this.prisma.adapterFactoryCandidate.findMany({ select: { siteId: true, status: true } }),
      this.prisma.adapterFactoryCostEvent.aggregate({ where: { kind: "actual" }, _sum: { amountUsd: true } }),
      this.prisma.adapterFactoryBatch.findMany({
        where: { status: { in: ["approved", "running"] } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, status: true, startedAt: true, finishedAt: true, sites: { select: { site: { select: { domain: true } } } } },
      }),
      this.prisma.placementConveyor.findMany({
        where: { OR: [{ status: { in: ["ADMISSION_PENDING", "RUNNING", "STOP_REQUESTED"] } }, { status: "STOPPED", attempts: { some: { status: { in: ["PENDING", "RUNNING"] } } } }] },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          status: true,
          inputDomains: true,
          startedAt: true,
          finishedAt: true,
          projectRunId: true,
          projectRun: { select: { projectId: true, project: { select: { number: true, status: true } } } },
        },
      }),
      this.prisma.resourceLease.findMany({
        where: { kind: "site", status: "active", reason: "vnext_supervised_browser_handoff", expiresAt: { gt: new Date() } },
        select: { siteId: true, runId: true, expiresAt: true },
      }),
    ]);

    const latestCandidate = new Map(candidates.map((row) => [row.siteId, row]));
    const approvedAdapter = approvedAdapters(bindings);
    const compiledAdapter = compiledAdapters(compiledVersions, approvedAdapter);
    const latestAttempt = new Map(attempts.flatMap((row) => row.siteId ? [[row.siteId, row] as const] : []));
    const verifiedSiteIds = new Set(verifiedSites.flatMap((row) => row.siteId ? [row.siteId] : []));
    const autonomousVerifiedSiteIds = new Set(verifiedSites.flatMap((row) => row.siteId && row.operatorInterventions === 0 ? [row.siteId] : []));
    const humanAssistedVerifiedSiteIds = new Set(verifiedSites.flatMap((row) => row.siteId && row.operatorInterventions > 0 ? [row.siteId] : []));
    const handoffLeaseBySite = new Map(handoffLeases.flatMap((lease) => lease.siteId && lease.runId ? [[lease.siteId, lease] as const] : []));
    const factoryStatus = new Map(factoryCandidates.map((row) => [row.siteId, row.status]));
    const states = new Map(siteRows.map((site) => [site.id, stateFor(site, latestCandidate.get(site.id), approvedAdapter.get(site.domain), compiledAdapter.get(site.domain), latestAttempt.get(site.id), verifiedSiteIds.has(site.id), factoryStatus.get(site.id))]));
    // Presentation facts are independent of the legacy achievement/stage bucket.
    // They are deliberately not a project admission or execution eligibility result.
    const readiness = new Map(siteRows.map((site) => [site.id, readinessFor(site, latestCandidate.get(site.id), approvedAdapter.get(site.domain), compiledAdapter.get(site.domain), latestAttempt.get(site.id), factoryStatus.get(site.id))]));
    const filteredRows = siteRows.filter((site) => {
      const current = states.get(site.id);
      return (!search || site.domain.toLowerCase().includes(search))
        && (!state || (state === "ATTENTION" ? readiness.get(site.id)?.needsAttention : current === state));
    });
    const visibleSiteIds = filteredRows.slice(offset, offset + limit).map((site) => site.id);
    const factoryPage = await this.factory.dashboard({ siteIds: visibleSiteIds, limit: Math.max(1, visibleSiteIds.length), offset: 0 });
    const factoryItems = new Map(factoryPage.items.map((item) => [item.siteId, item]));

    const [credentials, platformAccounts, verifiedAttempts, latestBatchSites] = await Promise.all([
      this.prisma.siteAccountCredential.findMany({ where: { siteId: { in: visibleSiteIds }, status: { in: ["allocated", "submitted", "confirmed"] } }, orderBy: { createdAt: "desc" }, select: { siteId: true, status: true } }),
      this.prisma.platformAccount.findMany({ where: { siteId: { in: visibleSiteIds }, cleanLoginPassed: true }, select: { siteId: true } }),
      this.prisma.placementConveyorAttempt.findMany({
        where: { ...VERIFIED_PUBLIC_ATTEMPT_WHERE, siteId: { in: visibleSiteIds } },
        orderBy: { createdAt: "desc" },
        select: { id: true, adapterVersionId: true, siteId: true, operatorInterventions: true, placementEvidence: { select: { publicUrl: true, checkedAt: true, verificationStatus: true, sourceLane: true } } },
      }),
      this.prisma.adapterFactoryBatchSite.findMany({
        where: { siteId: { in: visibleSiteIds } },
        orderBy: [{ siteId: "asc" }, { createdAt: "desc" }],
        distinct: ["siteId"],
        select: { siteId: true, createdAt: true, status: true, batch: { select: { id: true, status: true } } },
      }),
    ]);

    const credentialsBySite = groupBy(credentials, (row) => row.siteId);
    const provenAccountSites = new Set(platformAccounts.flatMap((row) => row.siteId ? [row.siteId] : []));
    const evidenceBySite = groupBy(verifiedAttempts, (row) => row.siteId ?? "");
    const latestBatchBySite = new Map(latestBatchSites.map((row) => [row.siteId, row]));

    const sites = visibleSiteIds.flatMap((siteId) => {
      const item = factoryItems.get(siteId);
      if (!item) return [];
      const candidate = latestCandidate.get(item.siteId);
      const exact = approvedAdapter.get(item.domain);
      const compiled = compiledAdapter.get(item.domain);
      const attempt = latestAttempt.get(item.siteId);
      const currentFactoryStatus = factoryStatus.get(item.siteId);
      const batch = latestBatchBySite.get(item.siteId);
      const evidence = evidenceBySite.get(item.siteId) ?? [];
      const latestEvidence = evidence[0]?.placementEvidence ?? null;
      const handoffLease = handoffLeaseBySite.get(item.siteId);
      const handoff = handoffLease
        ? { state: "ACTIVE" as const, runId: handoffLease.runId!, expiresAt: handoffLease.expiresAt.toISOString() }
        : attempt?.platformRunId && attempt.operatorInterventions > 0 && attempt.status === "RUNNING" && attempt.stage === "RECONCILING"
          ? { state: "VERIFYING" as const, runId: attempt.platformRunId, expiresAt: null }
          : attempt?.platformRunId && attempt.conveyor.projectRunId && attempt.conveyor.projectRun?.status === "manual_review" && attempt.conveyor.projectRun.project.status === "manual_review"
            && attempt.status === "TERMINAL" && attempt.outcome === "HUMAN_REQUIRED" && attempt.placementWrites === 0 && !attempt.verifiedPublic && !attempt.placementEvidenceId
            && attempt.operatorInterventions === 0 && !attempt.leaseOwner && !attempt.leaseExpiresAt
            ? { state: "AVAILABLE" as const, runId: attempt.platformRunId, expiresAt: null }
            : null;
      const accountRoute = exact?.contract?.accountRoute ?? compiled?.contract.accountRoute ?? parseVNextAdapterCandidateDraft(candidate?.contract)?.accountRoute ?? null;
      const confirmedCredential = (credentialsBySite.get(item.siteId) ?? []).some((row) => row.status === "confirmed");
      const blockerCode = currentFactoryStatus === "DEGRADED" ? "EXACT_ADAPTER_NOT_EXECUTABLE" : attempt?.blockerCode ?? item.blockers[0] ?? null;
      const latestRun = attempt && (!batch || attempt.createdAt >= batch.createdAt)
        ? { id: attempt.conveyorId, kind: "CONVEYOR" as const, status: attempt.status, outcome: attempt.outcome }
        : batch ? { id: batch.batch.id, kind: "FACTORY_BATCH" as const, status: batch.batch.status, outcome: batch.status } : null;
      return [{
        siteId: item.siteId,
        domain: item.domain,
        state: states.get(item.siteId) ?? "NEW",
        readiness: readiness.get(item.siteId),
        latestAttempt: attempt ? {
          id: attempt.id,
          status: attempt.status,
          outcome: attempt.outcome,
          blockerCode: attempt.blockerCode,
          createdAt: attempt.createdAt?.toISOString() ?? null,
        } : null,
        blockerCode,
        failure: projectPipelineFailure(blockerCode, attempt?.outcome ?? null),
        adapter: {
          candidateId: candidate?.id ?? null,
          candidateStatus: candidate?.status ?? null,
          adapterVersionId: exact?.adapterVersionId ?? compiled?.adapterVersionId ?? null,
          version: compiled?.version ?? null,
          reviewState: exact ? "APPROVED" as const : compiled?.reviewState ?? null,
          approved: Boolean(exact),
        },
        account: { route: accountRoute, state: accountRoute === "ACCOUNTLESS" ? "NOT_REQUIRED" as const : attempt?.accountProven || provenAccountSites.has(item.siteId) ? "PROVEN" as const : confirmedCredential ? "READY" as const : "MISSING" as const },
        evidence: {
          count: evidence.length,
          publicUrl: latestEvidence?.publicUrl ?? null,
          verifiedAt: latestEvidence?.checkedAt?.toISOString() ?? null,
          // Provenance of the selected historical result, not the current adapter.
          attemptId: evidence[0]?.id ?? null,
          adapterVersionId: evidence[0]?.adapterVersionId ?? null,
          operatorInterventions: evidence[0]?.operatorInterventions ?? null,
          autonomous: evidence.some((row) => row.operatorInterventions === 0),
          humanAssisted: evidence.some((row) => row.operatorInterventions > 0),
        },
        latestRun,
        cost: { actualUsd: item.spentUsd, estimatedRemainingUsd: item.estimatedRemainingUsd },
        handoff,
      }];
    });

    const stateCount = (state: SiteLaboratoryState) => [...states.values()].filter((value) => value === state).length;
    return {
      summary: {
        totalSites: states.size,
        historicallyVerifiedSiteCount: siteRows.filter((site) => verifiedSiteIds.has(site.id)).length,
        approvedAdapterSiteCount: siteRows.filter((site) => approvedAdapter.has(site.domain)).length,
        attentionSiteCount: [...readiness.values()].filter((value) => value.needsAttention).length,
        newCount: stateCount("NEW"),
        researchingCount: stateCount("RESEARCHING"),
        candidateReadyCount: stateCount("CANDIDATE_READY"),
        adapterReadyCount: stateCount("ADAPTER_READY"),
        runningCount: stateCount("RUNNING"),
        verifiedPublicCount: stateCount("VERIFIED_PUBLIC"),
        autonomousVerifiedPublicCount: autonomousVerifiedSiteIds.size,
        humanAssistedVerifiedPublicCount: humanAssistedVerifiedSiteIds.size,
        needsAttentionCount: stateCount("NEEDS_ATTENTION") + stateCount("BLOCKED"),
        actualCostUsd: Number(actualCost._sum.amountUsd ?? 0),
      },
      currentWork: [
        ...currentBatches.map((batch) => ({ id: batch.id, kind: "FACTORY_BATCH" as const, status: batch.status, domains: batch.sites.map((item) => item.site.domain), startedAt: batch.startedAt?.toISOString() ?? null, finishedAt: batch.finishedAt?.toISOString() ?? null, allowedActions: ["STOP" as const] })),
        ...currentConveyors.map((conveyor) => ({
          id: conveyor.id,
          kind: "CONVEYOR" as const,
          status: conveyor.status,
          domains: jsonStringArray(conveyor.inputDomains),
          startedAt: conveyor.startedAt?.toISOString() ?? null,
          finishedAt: conveyor.finishedAt?.toISOString() ?? null,
          projectId: conveyor.projectRun?.projectId ?? null,
          projectNumber: conveyor.projectRun?.project.number ?? null,
          allowedActions: projectWorkActions(conveyor.projectRun?.project.status),
        })),
      ],
      sites,
      pagination: { total: filteredRows.length, limit, offset },
    };
  }

  preview(input: FactoryHttpBatchSelectionPreviewInput & { kind?: "READONLY_RESEARCH" | "PREPARE_ADAPTER" }) {
    return input.kind === "PREPARE_ADAPTER"
      ? this.factory.previewCandidatePreparation({ siteIds: input.siteIds, concurrency: input.concurrency, maxAiAttemptsPerSite: input.maxAiAttemptsPerSite })
      : this.factory.previewHttpBatchSelection({ siteIds: input.siteIds, concurrency: input.concurrency });
  }

  async start(input: unknown, user?: AuthenticatedUser, projectOwnership?: ProjectResearchOwnership) {
    const request = readOnlyStart(input);
    // A domain journey is durable autonomous work.  A user remains useful
    // provenance when present, but is not a prerequisite for starting it.
    const operator = user ? { id: user.sub, email: user.email } : { email: "autonomous@veriflow.local" };
    let batchInput;
    if (request.kind === "PREPARE_ADAPTER") {
      const preview = await this.factory.previewCandidatePreparation({ siteIds: request.siteIds, concurrency: request.concurrency, maxAiAttemptsPerSite: request.maxAiAttemptsPerSite });
      if (!preview.admitted || !preview.candidatePlan || preview.previewHash !== request.previewHash || Math.abs(preview.limits.maxBatchUsd - request.maxBatchUsd) > 0.000000001) throw new BadRequestException("SITE_LABORATORY_PREVIEW_CONFIRMATION_INVALID");
      batchInput = { siteIds: request.siteIds, maxBatchUsd: request.maxBatchUsd, concurrency: request.concurrency, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan,
        ...(request.reobservation ? { reobservation: request.reobservation } : {}) };
    } else {
      batchInput = { siteIds: request.siteIds, maxBatchUsd: request.maxBatchUsd, concurrency: request.concurrency, selectionPreviewHash: request.previewHash };
    }
    const created = projectOwnership
      ? await this.factory.createHttpBatch(batchInput, operator, projectOwnership)
      : await this.factory.createHttpBatch(batchInput, operator);
    await this.recoverApprovedResearchDeliveries();
    return { id: created.id, kind: "FACTORY_BATCH" as const, status: created.status === "approved" ? "queued" as const : created.status };
  }

  async control(kind: string, id: string, input: unknown, user: AuthenticatedUser) {
    const request = controlInput(input);
    if (kind === "factory") {
      if (request.action !== "STOP") throw new BadRequestException("SITE_LABORATORY_FACTORY_CONTROL_UNSUPPORTED");
      const batch = await this.factory.stopHttpBatch(id, { id: user.sub, email: user.email });
      return { id: batch.id, kind: "FACTORY_BATCH" as const, status: batch.status };
    }
    throw new BadRequestException("SITE_LABORATORY_LIVE_CONTROL_REQUIRES_PROJECTS");
  }

  decideAdapter(adapterVersionId: string, action: "approve" | "reject", reason: string, user: AuthenticatedUser) {
    return action === "approve"
      ? this.adapterRegistry.approve(adapterVersionId, reason, user)
      : this.adapterRegistry.reject(adapterVersionId, reason, user);
  }
}

function boundedLimit(value?: number) {
  if (value === undefined) return 100;
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new BadRequestException("SITE_LABORATORY_LIMIT_INVALID");
  return value;
}

function boundedOffset(value?: number) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new BadRequestException("SITE_LABORATORY_OFFSET_INVALID");
  return value;
}

function boundedSearch(value?: string) {
  if (value === undefined) return undefined;
  const search = value.trim().toLowerCase();
  if (!search || search.length > 253) throw new BadRequestException("SITE_LABORATORY_SEARCH_INVALID");
  return search;
}

function boundedState(value?: string): SiteLaboratoryStateFilter | undefined {
  if (value === undefined) return undefined;
  if (!["NEW", "RESEARCHING", "CANDIDATE_READY", "ADAPTER_READY", "RUNNING", "VERIFIED_PUBLIC", "NEEDS_ATTENTION", "BLOCKED", "ATTENTION"].includes(value)) throw new BadRequestException("SITE_LABORATORY_STATE_INVALID");
  return value as SiteLaboratoryStateFilter;
}

function readOnlyStart(input: unknown): StartInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequestException("SITE_LABORATORY_RUN_INVALID");
  const request = input as Partial<StartInput> & { kind?: unknown };
  if (!request.kind || !["READONLY_RESEARCH", "PREPARE_ADAPTER"].includes(request.kind)) throw new BadRequestException("SITE_LABORATORY_LIVE_START_REQUIRES_PROJECTS");
  if (!Array.isArray(request.siteIds) || !request.siteIds.length || request.siteIds.length > 10 || request.siteIds.some((id) => typeof id !== "string" || !id.trim()) || new Set(request.siteIds).size !== request.siteIds.length) throw new BadRequestException("SITE_LABORATORY_SITE_IDS_INVALID");
  if (request.maxAiAttemptsPerSite !== undefined && request.maxAiAttemptsPerSite !== 1 && request.maxAiAttemptsPerSite !== 2) throw new BadRequestException("SITE_LABORATORY_AI_ATTEMPT_LIMIT_INVALID");
  if ("reobservation" in request && !validReobservation(request)) throw new BadRequestException("SITE_LABORATORY_REOBSERVATION_INVALID");
  if (typeof request.concurrency !== "number" || !Number.isSafeInteger(request.concurrency) || request.concurrency < 1 || request.concurrency > 2 || typeof request.maxBatchUsd !== "number" || !Number.isFinite(request.maxBatchUsd) || request.maxBatchUsd <= 0 || typeof request.previewHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(request.previewHash)) throw new BadRequestException("SITE_LABORATORY_PREVIEW_CONFIRMATION_INVALID");
  return request as StartInput;
}

/** reobservation is exactly { supersedesBatchId, reason } on a one-site PREPARE_ADAPTER start with one AI attempt at most;
 * the reason is bounded, printable, single-line text without markup. */
function validReobservation(request: Partial<StartInput> & { kind?: unknown }) {
  const value = request.reobservation as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "reason" || keys[1] !== "supersedesBatchId") return false;
  const { supersedesBatchId, reason } = value as Record<string, unknown>;
  if (request.kind !== "PREPARE_ADAPTER" || !Array.isArray(request.siteIds) || request.siteIds.length !== 1) return false;
  if (request.maxAiAttemptsPerSite !== undefined && request.maxAiAttemptsPerSite !== 1) return false;
  if (typeof supersedesBatchId !== "string" || !/^[a-z0-9]{20,40}$/u.test(supersedesBatchId)) return false;
  if (typeof reason !== "string") return false;
  const trimmed = reason.trim();
  return trimmed.length >= 3 && trimmed.length <= 200 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]/u.test(reason);
}

function controlInput(input: unknown): ControlInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequestException("SITE_LABORATORY_CONTROL_INVALID");
  const request = input as Partial<ControlInput>;
  if (request.action !== "STOP") throw new BadRequestException("SITE_LABORATORY_CONTROL_ACTION_INVALID");
  if (typeof request.reason !== "string" || request.reason.trim().length < 3 || request.reason.length > 500) throw new BadRequestException("SITE_LABORATORY_CONTROL_REASON_INVALID");
  return { action: request.action, reason: request.reason.trim() } as ControlInput;
}

type Candidate = { id: string; status: string; contract: unknown } | undefined;
type ApprovedAdapter = { adapterVersionId: string; contract: NonNullable<ReturnType<typeof parseVNextSemanticAdapter>> } | undefined;
type CompiledAdapter = {
  adapterVersionId: string;
  version: number;
  contract: NonNullable<ReturnType<typeof parseVNextSemanticAdapter>>;
  reviewState: "PENDING_REVIEW" | "REJECTED" | "REVOKED" | "INVALID";
} | undefined;
type LatestAttempt = { status: string; outcome: string | null; verifiedPublic: boolean; conveyor: { status: string } } | undefined;

function stateFor(site: { status: string; automationAllowed: boolean }, candidate: Candidate, adapter: ApprovedAdapter, compiled: CompiledAdapter, attempt: LatestAttempt, verifiedPublic: boolean, factoryStatus?: string): SiteLaboratoryState {
  if (factoryStatus === "DEGRADED") return "NEEDS_ATTENTION";
  if (verifiedPublic) return "VERIFIED_PUBLIC";
  if (attempt && ["PENDING", "RUNNING"].includes(attempt.status)) return "RUNNING";
  if (!site.automationAllowed || ["archived", "broken"].includes(site.status)) return "BLOCKED";
  if (adapter) return "ADAPTER_READY";
  if (compiled?.reviewState === "PENDING_REVIEW") return "CANDIDATE_READY";
  if (compiled) return "NEEDS_ATTENTION";
  if (candidate && ["STATIC_VALIDATED", "CANARY_ELIGIBLE"].includes(candidate.status)) return "CANDIDATE_READY";
  if (candidate?.status === "INVALID" || candidate?.status === "REJECTED" || factoryStatus && ["AI_INVALID", "SANDBOX_FAILED", "HUMAN_REQUIRED", "REJECTED", "DEGRADED", "QUARANTINED"].includes(factoryStatus) || attempt?.status === "TERMINAL" && attempt.outcome !== "VERIFIED_PUBLIC") return "NEEDS_ATTENTION";
  if (candidate || factoryStatus && factoryStatus !== "UNANALYZED") return "RESEARCHING";
  return "NEW";
}

/** Independent stored facts; a terminal non-success is not permanent degradation. */
function readinessFor(site: { status: string; automationAllowed: boolean }, candidate: Candidate, adapter: ApprovedAdapter, compiled: CompiledAdapter, attempt: LatestAttempt, factoryStatus?: string) {
  const concerns: string[] = [];
  if (!site.automationAllowed) concerns.push("AUTOMATION_DISABLED");
  if (["archived", "broken"].includes(site.status)) concerns.push(`SITE_${site.status.toUpperCase()}`);
  if (factoryStatus && ["AI_INVALID", "SANDBOX_FAILED", "HUMAN_REQUIRED", "REJECTED", "DEGRADED", "QUARANTINED"].includes(factoryStatus)) concerns.push(`FACTORY_${factoryStatus}`);
  if (compiled && compiled.reviewState !== "PENDING_REVIEW") concerns.push(`ADAPTER_${compiled.reviewState}`);
  if (!adapter && !compiled && candidate && ["INVALID", "REJECTED"].includes(candidate.status)) concerns.push(`CANDIDATE_${candidate.status}`);
  if (attempt?.status === "TERMINAL" && attempt.outcome !== "VERIFIED_PUBLIC") concerns.push("LATEST_ATTEMPT_UNVERIFIED");
  return {
    scope: "SITE_FACTS_ONLY" as const,
    siteStatus: site.status,
    automationAllowed: site.automationAllowed,
    factoryStatus: factoryStatus ?? null,
    needsAttention: concerns.length > 0,
    concerns,
  };
}

function compiledAdapters(
  rows: Array<{
    id: string;
    version: number;
    contract: unknown;
    adapter: { status: string };
    vnextApproval: { domain: string; contractHash: string; candidateRef: string; publicEvidenceId: string; revokedAt: Date | null } | null;
  }>,
  approved: Map<string, NonNullable<ApprovedAdapter>>,
) {
  const result = new Map<string, NonNullable<CompiledAdapter>>();
  for (const row of rows) {
    const contract = parseVNextSemanticAdapter(row.contract);
    if (!contract || result.has(contract.exactDomain) || approved.has(contract.exactDomain)) continue;
    const approvalState = vNextAdapterApprovalState(row.contract, row.vnextApproval);
    const reviewState = row.adapter.status === "quarantined" && approvalState === "missing"
      ? "REJECTED" as const
      : approvalState === "missing"
        ? "PENDING_REVIEW" as const
        : approvalState === "revoked"
          ? "REVOKED" as const
          : "INVALID" as const;
    result.set(contract.exactDomain, { adapterVersionId: row.id, version: row.version, contract, reviewState });
  }
  return result;
}

function approvedAdapters(rows: Array<{ domain: string; adapterVersionId: string | null; adapterVersion: { contract: unknown; vnextApproval: { domain: string; contractHash: string; candidateRef: string; publicEvidenceId: string; revokedAt: Date | null } | null } | null }>) {
  const result = new Map<string, NonNullable<ApprovedAdapter>>();
  for (const row of rows) {
    if (!row.adapterVersionId || !row.adapterVersion) continue;
    const contract = parseVNextSemanticAdapter(row.adapterVersion.contract);
    if (!contract || vNextAdapterApprovalState(row.adapterVersion.contract, row.adapterVersion.vnextApproval) !== "approved") continue;
    if (!result.has(row.domain)) result.set(row.domain, { adapterVersionId: row.adapterVersionId, contract });
  }
  return result;
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const result = new Map<string, T[]>();
  for (const row of rows) result.set(key(row), [...(result.get(key(row)) ?? []), row]);
  return result;
}

function jsonStringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function projectWorkActions(status?: string) {
  if (status === "paused") return ["RESUME" as const, "STOP" as const];
  if (["planning", "awaiting_approval", "queued", "running"].includes(status ?? "")) return ["PAUSE" as const, "STOP" as const];
  if (["manual_review", "insufficient_sites"].includes(status ?? "")) return ["STOP" as const];
  return [];
}
