import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { AdapterFactoryCandidateStatus, AdapterFactoryCostKind, AdapterFactoryCostStage, Prisma, SiteStatus } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { PlatformAiAdapterFactory } from "./platform-ai-adapter-factory";
import { PlatformFlagsService } from "./platform-flags";
import { calibrationByBucket, evaluateEnrichmentReadiness, wilsonUsefulRateInterval, type EnrichmentReadiness } from "./platform-enrichment-readiness";
import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";
import { anonymousBrowserUnsafeCounterReasons, BROWSER_PAGE_SCHEMA_VERSION, browserUrlContainsSensitiveMaterial, L1_ARTIFACT_POLICY_VERSION, L1_CLEANUP_RESERVE_MS, L1_EXTRACTION_LIMITS, L1_MAX_WALL_MS, L1_PAGE_BUDGETS, L1_PAGE_TIMEOUT_MS, L1_ROUTE_POLICY_VERSION, PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { isInternalHarnessSite } from "../sites/internal-sites";
import { MODEL_REQUEST_AUTHORIZATION_CEILING_USD } from "./platform-model-port";
import { admitProjectResearch, assertProjectResearchStage, type ProjectResearchOwnership } from "../projects/project-research-budget";
import { authorizeProjectBrowserBatch } from "./platform-conveyor-readonly-research-authority";
import { lockProjectLifecycle } from "../projects/project-lifecycle-lock";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "./platform-site-evidence-package.service";
import {
  SITE_LABORATORY_PREPARATION_SOURCE,
  createSiteLaboratoryCandidatePlan,
  createSiteLaboratoryEvidenceBinding,
  siteLaboratoryCandidatePlan,
  type SiteLaboratoryCandidatePlan,
  type SiteLaboratoryEvidenceBinding,
} from "./site-laboratory-contract";

export const ADAPTER_FACTORY_LIFECYCLE = ["UNANALYZED", "ENRICHMENT_QUEUED", "ENRICHING", "ENRICHMENT_USEFUL", "ENRICHMENT_INSUFFICIENT", "BROWSER_REVIEW_REQUIRED", "AI_DRAFT_QUEUED", "AI_DRAFTING", "AI_NEEDS_REVIEW", "AI_INVALID", "SANDBOX_ELIGIBLE", "SANDBOX_QUEUED", "SANDBOX_PASSED", "SANDBOX_FAILED", "ADAPTER_REVIEW", "READY_FOR_CANARY", "HUMAN_REQUIRED", "REJECTED", "PRODUCTION_CANARY", "PRODUCTION", "DEGRADED", "QUARANTINED"] as const;
export type AdapterFactoryLifecycle = typeof ADAPTER_FACTORY_LIFECYCLE[number];
export const ADAPTER_FACTORY_EXECUTION_FORBIDDEN = new Set<AdapterFactoryLifecycle>(["PRODUCTION_CANARY", "PRODUCTION"]);
const UNSUPPORTED_CAPTCHA = /(?:captcha|recaptcha|hcaptcha|turnstile)/i;

export type ScaleFunnelCandidate = { siteId: string; domain: string; l0Eligible: boolean; l0Score: number; l1Required: boolean; l1Eligible?: boolean; l1Score?: number; blocker?: string | null };

/** Pure L0/L1 funnel freeze. Execution remains behind the existing HTTP and
 * anonymous-browser batch approvals; this function cannot start either one. */
export function planZeroAiScaleFunnel(candidates: ScaleFunnelCandidate[], fullFlowLimit = 25) {
  if (candidates.length !== 100 || new Set(candidates.map((item) => item.domain.toLowerCase())).size !== 100) throw new Error("SCALE_FUNNEL_REQUIRES_100_FRESH_DOMAINS");
  const l0 = candidates.filter((item) => item.l0Eligible && !item.blocker);
  const l1 = l0.filter((item) => item.l1Required);
  const eligible = l0.filter((item) => !item.l1Required || item.l1Eligible === true)
    .sort((left, right) => (right.l1Score ?? right.l0Score) - (left.l1Score ?? left.l0Score) || right.l0Score - left.l0Score || left.domain.localeCompare(right.domain));
  const frozen = eligible.slice(0, Math.min(25, Math.max(1, Math.floor(fullFlowLimit))));
  return Object.freeze({ schemaVersion: "zero-ai-scale-funnel-v1", scanned: candidates.length, l0Eligible: l0.length, l1Required: l1.length, l1Eligible: l1.filter((item) => item.l1Eligible).length, fullFlowFrozen: frozen.map((item) => ({ siteId: item.siteId, domain: item.domain })), aiCalls: 0, mutations: 0, sideEffects: false });
}

type FactoryRow = {
  id: string; domain: string; status: SiteStatus; notes: string | null; automationAllowed: boolean; requiresCaptcha: boolean; createdAt: Date;
  adapterFactoryCandidate: { id: string; status: AdapterFactoryCandidateStatus; blockers: Prisma.JsonValue; policyStatus: string; readinessScore: number; readinessReasons: Prisma.JsonValue; exclusionReasons: Prisma.JsonValue; evidenceFreshness: string; networkHealth: string; recommendedMode: string; readinessCalculatedAt: Date | null; externalAdapterPriceUsd: Prisma.Decimal | null; internalReviewPriceUsd: Prisma.Decimal | null; clientBillingPriceUsd: Prisma.Decimal | null; notes: string | null; updatedAt: Date } | null;
  anonymousEnrichments: Array<{ id: string; evidenceCount: number; blockedReason: string | null; policyUncertain: boolean; contentHash: string; observedAt: Date; httpCostUsd: Prisma.Decimal; captchaMarkers: Prisma.JsonValue; requestCount: number; pagesAttempted: number; pagesSucceeded: number; durationMs: number; httpStatus: number | null; observedEntrypoints: Prisma.JsonValue; forms: Prisma.JsonValue; observedTargets: Prisma.JsonValue; redirectHosts: Prisma.JsonValue }>;
  browserObservations: Array<{ id: string; observedAt: Date; blockedReason: string | null; hydrationDetected: boolean; semanticTargets: Prisma.JsonValue; assertionMarkers: Prisma.JsonValue; captchaMarkers: Prisma.JsonValue; screenshotPath: string | null; tracePath: string | null; browserSeconds: number; externalRequestCount: number; blockedRequestCount: number; initialCookieCount: number }>;
  adapterDrafts: Array<{ id: string; status: string; model: string; finalConfidence: number; evidenceCoverage: number; estimatedCostUsd: Prisma.Decimal; inputTokens: number; outputTokens: number; createdAt: Date; sandboxResults: Array<{ id: string; status: string; createdAt: Date }> }>;
  vnextAdapterCandidateDrafts: Array<{ id: string; status: string; promptVersion: string; createdAt: Date }>;
  platformRuns: Array<{ fingerprint: { registrationKind: string; placementKind: string; formSignature: Prisma.JsonValue; frameworkHints: Prisma.JsonValue } | null }>;
  adapterFactoryCostEvents: Array<{ id: string; draftId: string | null; stage: AdapterFactoryCostStage; kind: AdapterFactoryCostKind; amountUsd: Prisma.Decimal; inputTokens: number; outputTokens: number; browserSeconds: number; httpRequests: number; occurredAt: Date; provider: string | null; model: string | null }>;
  _count: { placements: number };
};

const siteSelect = {
  id: true, domain: true, status: true, notes: true, automationAllowed: true, requiresCaptcha: true, createdAt: true,
  adapterFactoryCandidate: { select: { id: true, status: true, blockers: true, policyStatus: true, readinessScore: true, readinessReasons: true, exclusionReasons: true, evidenceFreshness: true, networkHealth: true, recommendedMode: true, readinessCalculatedAt: true, externalAdapterPriceUsd: true, internalReviewPriceUsd: true, clientBillingPriceUsd: true, notes: true, updatedAt: true } },
  anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 20, select: { id: true, evidenceCount: true, blockedReason: true, policyUncertain: true, contentHash: true, observedAt: true, httpCostUsd: true, captchaMarkers: true, requestCount: true, pagesAttempted: true, pagesSucceeded: true, durationMs: true, httpStatus: true, observedEntrypoints: true, forms: true, observedTargets: true, redirectHosts: true } },
  browserObservations: { orderBy: { observedAt: "desc" }, take: 1, select: { id: true, observedAt: true, blockedReason: true, hydrationDetected: true, semanticTargets: true, assertionMarkers: true, captchaMarkers: true, screenshotPath: true, tracePath: true, browserSeconds: true, externalRequestCount: true, blockedRequestCount: true, initialCookieCount: true } },
  adapterDrafts: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, status: true, model: true, finalConfidence: true, evidenceCoverage: true, estimatedCostUsd: true, inputTokens: true, outputTokens: true, createdAt: true, sandboxResults: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, status: true, createdAt: true } } } },
  vnextAdapterCandidateDrafts: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, status: true, promptVersion: true, createdAt: true } },
  platformRuns: { orderBy: { createdAt: "desc" }, take: 1, select: { fingerprint: { select: { registrationKind: true, placementKind: true, formSignature: true, frameworkHints: true } } } },
  adapterFactoryCostEvents: { orderBy: { occurredAt: "desc" }, take: 100, select: { id: true, draftId: true, stage: true, kind: true, amountUsd: true, inputTokens: true, outputTokens: true, browserSeconds: true, httpRequests: true, occurredAt: true, provider: true, model: true } },
  _count: { select: { placements: true } }
} satisfies Prisma.SiteSelect;

@Injectable()
export class PlatformAdapterFactoryService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService, private readonly enrichment?: PlatformAnonymousEnrichmentService, private readonly ai?: PlatformAiAdapterFactory, private readonly flags?: PlatformFlagsService, private readonly browserObservation?: PlatformAnonymousBrowserObservationService) {}

  /** Runs bounded browser research owned by a live project preparation. */
  async prepareProjectBrowser(preparationBatchId: string, siteId: string) {
    const parent = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: preparationBatchId }, include: { approvedBy: true, projectRun: { select: { projectId: true } } } });
    const plan = parent ? siteLaboratoryCandidatePlan(parent.filters, parent.allowedStages) : null;
    if (!parent?.projectRunId || !parent.projectRun || parent.status !== "running" || parent.stopRequestedAt || !plan?.siteIds.includes(siteId)) throw new BadRequestException("PROJECT_BROWSER_PREPARATION_INVALID");
    await assertProjectResearchStage(this.prisma, parent.projectRunId);
    if (!this.browserObservation) throw new BadRequestException("browser_observation_service_unavailable");
    const preview = await this.browserObservation.previewExact(siteId);
    // Project preparation is dispatched autonomously. A user is optional
    // audit provenance; the live parent, frozen domain and budget own admission.
    const operator = parent.approvedBy ?? AUTONOMOUS_FACTORY_OPERATOR;
    const batch = await this.createBrowserBatch({ siteIds: [siteId], sourceUrls: preview.sourceUrls }, operator, {
      projectId: parent.projectRun.projectId, projectRunId: parent.projectRunId, preparationBatchId,
    });
    if (batch.status === "approved") return this.startBrowserBatch(batch.id, operator);
    if (batch.status === "running") {
      await this.recoverStaleBrowserBatch(batch.id, operator);
      throw new ConflictException("PROJECT_BROWSER_RESEARCH_IN_PROGRESS");
    }
    return batch;
  }

  /** L1 selection only. Calling it is DB-only and cannot start a browser. */
  async previewBrowserBatch(limit = 5) {
    if (!this.browserObservation) throw new BadRequestException("browser_observation_service_unavailable");
    return this.browserObservation.preview(limit);
  }

  /** One explicit URL set is frozen into an immutable L1 approval. This does not start Chromium. */
  async createBrowserBatch(input: { siteIds: string[]; sourceUrls: string[]; maxBatchUsd?: number }, operator: FactoryOperator, owner?: ProjectResearchOwnership & { preparationBatchId: string }) {
    this.assertBrowserBatchFlags(Boolean(owner));
    if (!this.browserObservation) throw new BadRequestException("browser_observation_service_unavailable");
    const requested = [...new Set(input.siteIds)];
    if (requested.length !== 1) throw new BadRequestException("browser_observation_batch_requires_one_site");
    const selected = [await this.browserObservation.previewExact(requested[0]!)];
    const sourceUrls = approvedBrowserUrls(input.sourceUrls, selected[0].domain);
    const projectedCost = browserCost(this.config, L1_MAX_WALL_MS / 1_000); const maxBatchUsd = input.maxBatchUsd ?? projectedCost * 2;
    if (maxBatchUsd < projectedCost || maxBatchUsd > projectedCost * 2) throw new BadRequestException("browser_observation_budget_invalid");
    const maxTransientRetries = maxBatchUsd >= projectedCost * 2 ? 1 : 0;
    const runtime = { sourceUrls, pageTimeoutMs: L1_PAGE_TIMEOUT_MS, pageBudgets: L1_PAGE_BUDGETS, pageSchemaVersion: BROWSER_PAGE_SCHEMA_VERSION, extractionLimits: L1_EXTRACTION_LIMITS, artifactPolicyVersion: L1_ARTIFACT_POLICY_VERSION, routePolicyVersion: L1_ROUTE_POLICY_VERSION, maxWallMs: L1_MAX_WALL_MS, cleanupReserveMs: L1_CLEANUP_RESERVE_MS, maxPages: 4, maxRequests: 64, concurrency: 1, retries: maxTransientRetries, maxAttempts: 1 + maxTransientRetries, maxAttemptCostUsd: projectedCost, maxCostUsd: maxBatchUsd, sameHostOnly: true, ai: false, sandbox: false, productionExecution: false };
    const approvalHash = stableHash({ type: "BROWSER_OBSERVATION_ONLY", ...(owner ? { owner } : {}), domains: selected.map((item) => item.domain), ...runtime });
    const existing = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash } }); if (existing) return this.batchDetail(existing.id);
    let batch: { id: string };
    try {
      const create = (tx: Pick<Prisma.TransactionClient, "adapterFactoryBatch">) => tx.adapterFactoryBatch.create({ data: { projectRunId: owner?.projectRunId, status: "approved", type: "BROWSER_OBSERVATION_ONLY", requestedLimit: selected.length, allowedStages: ["browser_observation"], filters: { ...(owner ? { preparationBatchId: owner.preparationBatchId } : {}), level: "L1_BROWSER_ANONYMOUS", ai: false, l2AuthenticatedReview: false, l3Execution: false }, maxBatchUsd, maxSiteUsd: maxBatchUsd, concurrency: 1, maxHttpRequests: 0, pageTimeoutMs: L1_PAGE_TIMEOUT_MS, maxTransientRetries, maxBrowserSeconds: L1_MAX_WALL_MS / 1_000, maxPagesPerSite: 4, stopConditions: { noAi: true, noHttpFallback: true, noAccount: true, noExecution: true, manualRetryOnly: true, cleanupReserveMs: L1_CLEANUP_RESERVE_MS }, preview: { selected, runtime }, approvedSiteIds: selected.map((item) => item.siteId), approvedById: operator.id, approvedAt: new Date(), approvalHash, idempotencyKey: `factory:browser-batch:${approvalHash}`, sites: { create: selected.map((item, ordinal) => ({ siteId: item.siteId, ordinal, riskReview: { l1Only: true, sourceUrls, reason: item.reason, estimatedBrowserSeconds: L1_MAX_WALL_MS / 1_000, runtime } })) } } });
      batch = owner ? await this.prisma.$transaction(async (tx) => { await admitProjectResearch(tx, owner, maxBatchUsd); return create(tx); }) : await create(this.prisma);
    } catch (error) {
      if (!isUnique(error)) throw error;
      const concurrent = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash } });
      if (!concurrent) throw error;
      return this.batchDetail(concurrent.id);
    }
    await this.batchEvent(batch.id, operator.id, "browser_batch_approved", { level: "L1_BROWSER_ANONYMOUS", domains: selected.map((item) => item.domain), runtime, browserContexts: 0, aiCalls: 0, queueJobs: 0 });
    return this.batchDetail(batch.id);
  }

  /** Sequential L1 work, admitted by an operator or a live project parent. */
  async startBrowserBatch(batchId: string, operator: FactoryOperator) {
    if (!this.browserObservation) throw new BadRequestException("browser_observation_service_unavailable");
    if (await this.recoverStaleBrowserBatch(batchId, operator) === "stale_observed") return this.batchDetail(batchId);
    const approved = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, select: { projectRunId: true, status: true, type: true, maxBrowserSeconds: true, maxSiteUsd: true, maxTransientRetries: true, sites: { select: { siteId: true, status: true, riskReview: true } } } });
    const researchAuthority = approved?.projectRunId ? await authorizeProjectBrowserBatch(this.prisma, batchId, approved.sites[0]?.siteId ?? "") : undefined;
    this.assertBrowserBatchFlags(Boolean(researchAuthority));
    const retryRun = approved?.status === "completed" && approved.sites.some((site) => site.status === "transient_failure");
    const priorTransientFailures = retryRun ? await this.prisma.adapterFactoryBatchEvent.count({ where: { batchId, eventType: "browser_site_transient_failure" } }) : 0;
    if (!approved || approved.type !== "BROWSER_OBSERVATION_ONLY" || approved.sites.length !== 1 || approved.status !== "approved" && !retryRun || retryRun && (priorTransientFailures < 1 || priorTransientFailures > approved.maxTransientRetries)) throw new ConflictException("browser_observation_batch_not_startable");
    const approvedRuntime = jsonObject(jsonObject(approved.sites[0]!.riskReview).runtime as Prisma.JsonValue);
    if (approvedRuntime.routePolicyVersion !== L1_ROUTE_POLICY_VERSION) throw new ConflictException("browser_observation_route_policy_version_mismatch");
    const attemptCostCeiling = browserCost(this.config, approved.maxBrowserSeconds);
    const spent = await this.prisma.adapterFactoryCostEvent.aggregate({ where: { batchId, kind: "actual" }, _sum: { amountUsd: true } });
    if (decimal(spent._sum.amountUsd) + attemptCostCeiling > decimal(approved.maxSiteUsd)) throw new BadRequestException("browser_observation_cost_ceiling_exceeded");
    const attemptStartedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const claimedBatch = await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, type: "BROWSER_OBSERVATION_ONLY", status: approved.status, stopRequestedAt: null }, data: { status: "running", startedAt: attemptStartedAt, finishedAt: null } });
      const claimedSite = claimedBatch.count ? await tx.adapterFactoryBatchSite.updateMany({ where: { batchId, status: retryRun ? "transient_failure" : "approved" }, data: { status: "running", startedAt: attemptStartedAt, finishedAt: null } }) : { count: 0 };
      if (claimedBatch.count !== 1 || claimedSite.count !== 1) throw new ConflictException("browser_observation_batch_not_startable");
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    const batch = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId }, include: { sites: { orderBy: { ordinal: "asc" }, include: { site: { select: { domain: true } } } } } });
    const item = batch.sites[0]!;
    const latest = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId } });
    if (latest.stopRequestedAt) {
      await retrySerializableSettlement(() => this.prisma.$transaction(async (tx) => {
        const fence = await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: attemptStartedAt }, data: { status: "stopped", finishedAt: new Date() } });
        if (!fence.count) return false;
        const stopped = await tx.adapterFactoryBatchSite.updateMany({ where: { id: item.id, status: "running", startedAt: attemptStartedAt }, data: { status: "stopped", finishedAt: new Date() } });
        if (stopped.count !== 1) throw new ConflictException("browser_observation_batch_not_startable");
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
      return this.batchDetail(batchId);
    }
    const sources = jsonStringArray((item.riskReview as Record<string, unknown>).sourceUrls);
    let observation;
    try { observation = await this.browserObservation.observeSelected({ siteId: item.siteId, batchId, researchAuthority, sourceUrls: sources, maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64 }); }
    catch (error) {
      const failure = browserObservationFailure(error);
      const failureCostUsd = failure.noBrowserStarted ? 0 : attemptCostCeiling;
      const eventType = failure.status === "transient_failure" ? "browser_site_transient_failure" : "browser_site_finished";
      const eventKey = `factory:browser-event:${batchId}:${item.siteId}:attempt:${priorTransientFailures + 1}:settled`;
      await retrySerializableSettlement(() => this.prisma.$transaction(async (tx) => {
        const fence = await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: attemptStartedAt }, data: { status: "completed", finishedAt: new Date() } });
        if (!fence.count) return false;
        const settled = await tx.adapterFactoryBatchSite.updateMany({ where: { id: item.id, status: "running", startedAt: attemptStartedAt }, data: { status: failure.status, result: { blocker: failure.blocker, retryable: failure.status === "transient_failure", attemptOrdinal: priorTransientFailures + 1, costUpperBoundApplied: failureCostUsd > 0 }, durationMs: failure.noBrowserStarted ? 0 : approved.maxBrowserSeconds * 1_000, actualCostUsd: failureCostUsd, finishedAt: new Date() } });
        if (settled.count !== 1) throw new ConflictException("browser_observation_batch_not_startable");
        await tx.adapterFactoryCandidate.updateMany({ where: { siteId: item.siteId }, data: { status: failure.status === "rejected" ? "REJECTED" : "BROWSER_REVIEW_REQUIRED" } });
        const costKey = `factory:browser-failure:${batchId}:${item.siteId}:${priorTransientFailures + 1}`;
        if (failureCostUsd > 0 && !await tx.adapterFactoryCostEvent.findUnique({ where: { idempotencyKey: costKey } })) await tx.adapterFactoryCostEvent.create({ data: { siteId: item.siteId, batchId, stage: "browser_enrichment", provider: "anonymous_browser", browserSeconds: approved.maxBrowserSeconds, amountUsd: failureCostUsd, kind: "actual", idempotencyKey: costKey } });
        if (!await tx.adapterFactoryBatchEvent.findUnique({ where: { idempotencyKey: eventKey } })) await tx.adapterFactoryBatchEvent.create({ data: { idempotencyKey: eventKey, batchId, actorId: operator.id, eventType, payload: { siteId: item.siteId, domain: item.site.domain, status: failure.status, blocker: failure.blocker, browserSeconds: failure.noBrowserStarted ? 0 : approved.maxBrowserSeconds, aiEligible: false } } });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
      return this.batchDetail(batchId);
    }
    const actualCostUsd = browserCost(this.config, Math.min(observation.browserSeconds, batch.maxBrowserSeconds));
    const status = observation.blockedReason ? (observation.blockedReason === "blocked_security" ? "rejected" : "enrichment_insufficient") : observation.useful ? "enrichment_useful" : "enrichment_insufficient";
    const unsafeCounters = anonymousBrowserUnsafeCounterReasons(observation.counters).length > 0;
    await retrySerializableSettlement(() => this.prisma.$transaction(async (tx) => {
      const fence = await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: attemptStartedAt }, data: unsafeCounters ? { status: "stopped", stopRequestedAt: new Date(), finishedAt: new Date() } : { status: "completed", finishedAt: new Date() } });
      if (!fence.count) return false;
      const settled = await tx.adapterFactoryBatchSite.updateMany({ where: { id: item.id, status: "running", startedAt: attemptStartedAt }, data: { status, result: { browserObservationId: observation.id, useful: observation.useful, aiEligible: observation.aiEligible, counters: observation.counters, blocker: observation.blockedReason, billableDurationMs: observation.billableDurationMs, cleanupDurationMs: observation.cleanupDurationMs }, durationMs: observation.durationMs, actualCostUsd, finishedAt: new Date() } });
      if (settled.count !== 1) throw new ConflictException("browser_observation_batch_not_startable");
      await tx.adapterFactoryCandidate.updateMany({ where: { siteId: item.siteId }, data: { status: observation.blockedReason ? "ENRICHMENT_INSUFFICIENT" : observation.useful ? "ENRICHMENT_USEFUL" : "BROWSER_REVIEW_REQUIRED" } });
      const costKey = `factory:browser:${observation.id}`;
      if (!await tx.adapterFactoryCostEvent.findUnique({ where: { idempotencyKey: costKey } })) await tx.adapterFactoryCostEvent.create({ data: { siteId: item.siteId, batchId, stage: "browser_enrichment", provider: "anonymous_browser", browserSeconds: Math.min(observation.browserSeconds, batch.maxBrowserSeconds), amountUsd: actualCostUsd, kind: "actual", idempotencyKey: costKey } });
      const eventKey = `factory:browser-event:${batchId}:${item.siteId}:observation:${observation.id}:settled`;
      if (!await tx.adapterFactoryBatchEvent.findUnique({ where: { idempotencyKey: eventKey } })) await tx.adapterFactoryBatchEvent.create({ data: { idempotencyKey: eventKey, batchId, actorId: operator.id, eventType: "browser_site_finished", payload: { siteId: item.siteId, domain: item.site.domain, status, counters: observation.counters, browserSeconds: observation.browserSeconds, aiEligible: observation.aiEligible } } });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
    return this.batchDetail(batchId);
  }

  private async recoverStaleBrowserBatch(batchId: string, operator: FactoryOperator) {
    const stale = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, select: { id: true, type: true, status: true, startedAt: true, maxBrowserSeconds: true, maxSiteUsd: true, sites: { select: { id: true, siteId: true, status: true, riskReview: true, site: { select: { domain: true } } } } } });
    if (!stale || stale.type !== "BROWSER_OBSERVATION_ONLY" || stale.status !== "running" || !stale.startedAt || Date.now() - stale.startedAt.getTime() <= browserBatchLeaseMs(stale.maxBrowserSeconds)) return "not_stale" as const;
    const item = stale.sites.length === 1 && stale.sites[0]?.status === "running" ? stale.sites[0] : null;
    if (!item) throw new ConflictException("browser_observation_stale_owner_inconsistent");
    const staleStartedAt = stale.startedAt;
    const attemptOrdinal = await this.prisma.adapterFactoryBatchEvent.count({ where: { batchId, eventType: "browser_site_transient_failure" } }) + 1;
    const spent = await this.prisma.adapterFactoryCostEvent.aggregate({ where: { batchId, kind: "actual" }, _sum: { amountUsd: true } });
    const runtime = jsonObject(jsonObject(item.riskReview).runtime as Prisma.JsonValue);
    const frozenAttemptCost = nonNegativeJsonNumber(runtime.maxAttemptCostUsd); const frozenMaxCost = nonNegativeJsonNumber(runtime.maxCostUsd); const batchMaxCost = decimal(stale.maxSiteUsd);
    const frozenBudgetValid = frozenAttemptCost !== null && frozenMaxCost !== null && frozenAttemptCost <= frozenMaxCost && Math.abs(frozenMaxCost - batchMaxCost) < 0.0000001;
    const attemptCostCeiling = frozenBudgetValid ? Math.min(frozenAttemptCost, Math.max(0, batchMaxCost - decimal(spent._sum.amountUsd))) : 0;
    const blocker = frozenBudgetValid ? "browser_observation_owner_stalled" : "browser_observation_frozen_budget_invalid";
    await this.prisma.$transaction(async (tx) => {
      const finishedAt = new Date();
      const fence = await tx.adapterFactoryBatch.updateMany({ where: { id: batchId, type: "BROWSER_OBSERVATION_ONLY", status: "running", startedAt: staleStartedAt }, data: frozenBudgetValid ? { status: "completed", finishedAt } : { status: "stopped", stopRequestedAt: finishedAt, finishedAt } });
      if (!fence.count) return false;
      const siteStatus = frozenBudgetValid ? "transient_failure" : "stopped";
      const settled = await tx.adapterFactoryBatchSite.updateMany({ where: { id: item.id, status: "running" }, data: { status: siteStatus, result: { blocker, retryable: frozenBudgetValid, attemptOrdinal, costUpperBoundApplied: attemptCostCeiling > 0 }, durationMs: stale.maxBrowserSeconds * 1_000, actualCostUsd: attemptCostCeiling, finishedAt } });
      if (settled.count !== 1) throw new ConflictException("browser_observation_batch_not_startable");
      await tx.adapterFactoryCandidate.updateMany({ where: { siteId: item.siteId }, data: { status: "BROWSER_REVIEW_REQUIRED" } });
      const attemptKey = `${staleStartedAt.getTime()}`;
      const costKey = `factory:browser-stalled:${batchId}:${item.siteId}:${attemptKey}`;
      if (attemptCostCeiling > 0 && !await tx.adapterFactoryCostEvent.findUnique({ where: { idempotencyKey: costKey } })) await tx.adapterFactoryCostEvent.create({ data: { siteId: item.siteId, batchId, stage: "browser_enrichment", provider: "anonymous_browser", browserSeconds: stale.maxBrowserSeconds, amountUsd: attemptCostCeiling, kind: "actual", idempotencyKey: costKey } });
      const eventKey = `factory:browser-event:${batchId}:${item.siteId}:stalled:${attemptKey}`;
      if (!await tx.adapterFactoryBatchEvent.findUnique({ where: { idempotencyKey: eventKey } })) await tx.adapterFactoryBatchEvent.create({ data: { idempotencyKey: eventKey, batchId, actorId: operator.id, eventType: frozenBudgetValid ? "browser_site_transient_failure" : "browser_site_finished", payload: { siteId: item.siteId, domain: item.site.domain, status: siteStatus, blocker, browserSeconds: stale.maxBrowserSeconds, aiEligible: false } } });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return "stale_observed" as const;
  }

  async reconciliation() {
    const [byStatus, batch, pipeline, all, harness] = await Promise.all([
      this.prisma.site.groupBy({ by: ["status"], _count: { _all: true } }),
      this.prisma.siteIntakeCandidate.count({ where: { batchId: "pc_batch_20260803" } }),
      this.prisma.platformRun.count({ where: { idempotencyKey: { startsWith: "platform-shadow:pc_batch_20260803:registry-v1:" } } }),
      this.prisma.site.count(),
      this.prisma.site.findMany({ select: { domain: true, url: true } })
    ]);
    const counts = Object.fromEntries(byStatus.map((row) => [row.status, row._count._all]));
    const legacyExcludedHarness = harness.filter(isInternalHarnessSite).length;
    return {
      totalSites: all, statuses: counts, importedBatch: batch, platformRunShadowCandidates: pipeline,
      legacyUiTotal: all - legacyExcludedHarness, newPipelineTotal: pipeline,
      categories: [
        { category: "all_site_rows", count: all, sourceFilter: "Site", exclusionReason: "none" },
        { category: "legacy_ui", count: all - legacyExcludedHarness, sourceFilter: "Site minus internal harness", exclusionReason: `${legacyExcludedHarness} internal harness` },
        { category: "new_pipeline", count: pipeline, sourceFilter: "PlatformRun idempotency prefix platform-shadow:pc_batch_20260803:registry-v1", exclusionReason: "only imported batch rows" },
        { category: "outside_import_batch", count: all - batch, sourceFilter: "Site not linked to pc_batch_20260803", exclusionReason: "legacy/outside-import records" }
      ]
    };
  }

  async dashboard(input: { page?: number; offset?: number; limit?: number; search?: string; status?: string; minConfidence?: number; onlyReady?: boolean; siteIds?: string[] } = {}) {
    const all = await this.loadRows(input.siteIds ? { id: { in: input.siteIds } } : undefined); const views = withFamilyPotential(all).map((input) => this.view(input));
    const search = input.search?.trim().toLowerCase();
    const filtered = views.filter((view) => (!search || view.domain.toLowerCase().includes(search)) && (!input.status || view.factoryStatus === input.status) && (input.minConfidence === undefined || view.confidence >= input.minConfidence) && (!input.onlyReady || view.factoryStatus === "READY_FOR_CANARY"));
    const page = Math.max(0, input.page ?? 0); const limit = Math.min(100, Math.max(1, input.limit ?? 50));
    const offset = input.offset === undefined ? page * limit : Math.max(0, Math.floor(input.offset));
    const metrics = summarize(views);
    return { total: filtered.length, page: Math.floor(offset / limit), limit, offset, metrics, funnel: funnel(views), items: filtered.slice(offset, offset + limit) };
  }

  /** Pure DB selection. It does not create a batch, cost event, queue job or network request. */
  async previewBatch(input: FactoryBatchPreviewInput) {
    const normalized = normalizePreview(input); const all = withFamilyPotential(await this.loadRows()).map((row) => this.view(row));
    const excluded: Array<{ siteId: string; domain: string; reason: string }> = []; const selected: typeof all = [];
    for (const row of all.sort((a, b) => b.rank - a.rank || a.domain.localeCompare(b.domain))) {
      const reason = previewExclusion(row, normalized.allowedStages);
      if (reason) { excluded.push({ siteId: row.siteId, domain: row.domain, reason }); continue; }
      if (row.siteStatus !== "candidate") { excluded.push({ siteId: row.siteId, domain: row.domain, reason: `site_status_${row.siteStatus}` }); continue; }
      const projected = estimateStages(normalized.allowedStages, Number.POSITIVE_INFINITY, this.config);
      if (projected.maxUsd > normalized.maxSiteUsd || selected.reduce((sum, item) => sum + item.estimatedRemainingUsd, 0) + projected.maxUsd > normalized.maxBatchUsd) { excluded.push({ siteId: row.siteId, domain: row.domain, reason: "batch_or_site_budget" }); continue; }
      if (selected.length >= normalized.limit) { excluded.push({ siteId: row.siteId, domain: row.domain, reason: "batch_limit_reached" }); continue; }
      selected.push({ ...row, estimatedRemainingUsd: projected.maxUsd, estimatedTotalUsd: row.spentUsd + projected.maxUsd });
    }
    const projection = selected.reduce((result, row) => ({ expectedHttpRequests: result.expectedHttpRequests + (normalized.allowedStages.includes("http_enrichment") ? 4 : 0), expectedAiCalls: result.expectedAiCalls + (normalized.allowedStages.includes("ai_draft") ? 1 : 0), minUsd: result.minUsd + Math.min(row.estimatedRemainingUsd, .01), maxUsd: result.maxUsd + row.estimatedRemainingUsd, expectedUsefulEnrichment: result.expectedUsefulEnrichment + (row.evidenceCount ? 1 : .55), expectedSandboxEligible: result.expectedSandboxEligible + (row.familyPotential >= 2 ? .25 : .1) }), { expectedHttpRequests: 0, expectedAiCalls: 0, minUsd: 0, maxUsd: 0, expectedUsefulEnrichment: 0, expectedSandboxEligible: 0 });
    const exclusionSummary = excluded.reduce<Record<string, number>>((summary, item) => { summary[item.reason] = (summary[item.reason] ?? 0) + 1; return summary; }, {});
    return { preview: true, ...normalized, selected, excluded: excluded.slice(0, 200), excludedCount: excluded.length, exclusionSummary, projection, sideEffects: { httpRequests: 0, openAiCalls: 0, browserContexts: 0, queueJobs: 0, persistedBatches: 0, persistedCostEvents: 0 } };
  }

  /** DB-only risk review for the current Pilot-20. It never opens the network. */
  async reviewPilotTwenty() {
    const preview = await this.previewBatch({ limit: 20, allowedStages: ["http_enrichment", "ai_draft"], maxBatchUsd: 5.2, maxSiteUsd: .5, concurrency: 2, stopWhenSandboxEligible: true });
    const rows = new Map((await this.loadRows()).map((row) => [row.id, { row, view: this.view({ row, familyPotential: 1 }) }]));
    const candidates = preview.selected.map((item) => riskReview(rows.get(item.siteId)!.row, rows.get(item.siteId)!.view));
    const shortlist = candidates.filter((candidate) => candidate.keep).slice(0, 10);
    return { source: "factory_preview_pilot_20", networkCalls: 0, candidates, shortlist, excluded: candidates.filter((candidate) => !candidate.keep) };
  }

  /** DB-only adaptive ranking. It reads historical observations and never opens
   * HTTP, invokes AI, creates a job, or starts a browser. */
  async adaptiveReadinessAudit(limit = 30) {
    const rows = await this.loadRows();
    const familyUseful = usefulFamilyClusters(rows);
    const reviews = rows.map((row) => ({ row, view: this.view({ row, familyPotential: familyPotentialFor(row, rows) }), readiness: this.readinessFor(row, familyUseful) }));
    const ranked = reviews
      .map(({ row, view, readiness }) => ({ siteId: row.id, domain: row.domain, readiness, factoryStatus: view.factoryStatus, evidenceCount: row.anonymousEnrichments[0]?.evidenceCount ?? 0, familyPotential: view.familyPotential }))
      .sort((a, b) => b.readiness.readinessScore - a.readiness.readinessScore || b.readiness.predictedUsefulProbability - a.readiness.predictedUsefulProbability || a.domain.localeCompare(b.domain));
    const shortlist = ranked.filter((item) => item.readiness.eligibleForHttpBatch).slice(0, 10);
    const expectedUsefulEnrichments = numericValue(shortlist.reduce((sum, item) => sum + item.readiness.predictedUsefulProbability, 0));
    const allLowConfidence = shortlist.every((item) => item.readiness.recommendedMode === "HTTP_LOW_CONFIDENCE");
    const outcomes = await this.prisma.adapterFactoryBatchSite.findMany({ select: { status: true, riskReview: true } });
    const calibration = calibrationByBucket(outcomes.map((outcome) => ({ readinessScore: jsonNumber(outcome.riskReview, "readinessScore", 0), predictedUsefulProbability: jsonNumber(outcome.riskReview, "predictedUsefulProbability", 0), useful: outcome.status === "enrichment_useful" })));
    const attempted = outcomes.length;
    const useful = outcomes.filter((outcome) => outcome.status === "enrichment_useful").length;
    const robots = outcomes.filter((outcome) => outcome.status === "rejected").length;
    const network = outcomes.filter((outcome) => outcome.status === "transient_failure").length;
    const costs = await this.prisma.adapterFactoryCostEvent.aggregate({ where: { batchId: { not: null }, kind: "actual" }, _sum: { amountUsd: true } });
    const actualCost = decimal(costs._sum.amountUsd);
    return {
      source: "historical_factory_observations_v1", networkCalls: 0, ranked: ranked.slice(0, Math.min(30, Math.max(1, limit))), shortlist,
      threshold: { minExpectedUsefulEnrichments: 2, expectedUsefulEnrichments, allLowConfidence, approved: expectedUsefulEnrichments >= 2 && !allLowConfidence, historicalUsefulRateConfidenceInterval: wilsonUsefulRateInterval(useful, attempted) },
      metrics: { batchesCompleted: outcomes.length ? await this.prisma.adapterFactoryBatch.count({ where: { status: "completed" } }) : 0, sitesAttempted: attempted, usefulEnrichmentRate: attempted ? numericValue(useful / attempted) : 0, robotsBlockRate: attempted ? numericValue(robots / attempted) : 0, networkFailureRate: attempted ? numericValue(network / attempted) : 0, noUsefulRate: attempted ? numericValue(outcomes.filter((outcome) => outcome.status === "enrichment_insufficient").length / attempted) : 0, costPerAttemptedSite: attempted ? numericValue(actualCost / attempted) : null, costPerUsefulEnrichment: useful ? numericValue(actualCost / useful) : null, actualCostUsd: actualCost },
      calibration,
      familyLearning: { usefulSeeds: rows.filter((row) => row.anonymousEnrichments.some((item) => !item.blockedReason && item.evidenceCount > 0 && item.httpStatus !== null && item.httpStatus >= 200 && item.httpStatus < 400)).map((row) => row.domain), trustedClusterMatches: ranked.filter((item) => item.readiness.readinessReasons.includes("family_cluster_prior_useful_enrichment")).map((item) => item.domain), note: "Generic imported shadow fingerprints are excluded from family learning; only observed form/framework similarity is accepted." },
      sideEffects: { httpRequests: 0, openAiCalls: 0, browserContexts: 0, queueJobs: 0, persistedBatches: 0, persistedCostEvents: 0 }
    };
  }

  /** Persists only deterministic metadata derived from existing DB rows. */
  async refreshAdaptiveReadiness() {
    const rows = await this.loadRows(); const familyUseful = usefulFamilyClusters(rows); let updated = 0;
    for (let offset = 0; offset < rows.length; offset += 100) {
      const group = rows.slice(offset, offset + 100);
      await this.prisma.$transaction(group.map((row) => {
        const readiness = this.readinessFor(row, familyUseful);
        updated += 1;
        return this.prisma.adapterFactoryCandidate.upsert({ where: { siteId: row.id }, create: { siteId: row.id, readinessScore: readiness.readinessScore, readinessReasons: readiness.readinessReasons, exclusionReasons: readiness.exclusionReasons, evidenceFreshness: readiness.evidenceFreshness, networkHealth: readiness.networkHealth, recommendedMode: readiness.recommendedMode, readinessCalculatedAt: new Date() }, update: { readinessScore: readiness.readinessScore, readinessReasons: readiness.readinessReasons, exclusionReasons: readiness.exclusionReasons, evidenceFreshness: readiness.evidenceFreshness, networkHealth: readiness.networkHealth, recommendedMode: readiness.recommendedMode, readinessCalculatedAt: new Date() } });
      }));
    }
    const audit = await this.adaptiveReadinessAudit(30);
    return { updated, audit };
  }

  /** Persist only the L1-review lifecycle for prior insufficient observations.
   * It does not approve, start, queue or open a browser. */
  async markBrowserReviewRequired() {
    const rows = await this.loadRows(); const familyUseful = usefulFamilyClusters(rows); let updated = 0;
    for (const row of rows) {
      const readiness = this.readinessFor(row, familyUseful);
      const current = row.adapterFactoryCandidate?.status;
      if (readiness.recommendedMode !== "BROWSER_REVIEW_REQUIRED" || !["UNANALYZED", "ENRICHMENT_INSUFFICIENT"].includes(current ?? "UNANALYZED")) continue;
      await this.prisma.adapterFactoryCandidate.upsert({ where: { siteId: row.id }, create: { siteId: row.id, status: "BROWSER_REVIEW_REQUIRED", recommendedMode: readiness.recommendedMode, readinessScore: readiness.readinessScore, readinessReasons: readiness.readinessReasons, exclusionReasons: readiness.exclusionReasons, evidenceFreshness: readiness.evidenceFreshness, networkHealth: readiness.networkHealth, readinessCalculatedAt: new Date() }, update: { status: "BROWSER_REVIEW_REQUIRED" } });
      updated += 1;
    }
    return { updated, execution: { browsers: 0, queues: 0, aiCalls: 0 } };
  }

  /** Freezes an operator's exact HTTP-only selection and cost ceiling. It is
   * DB-only: no batch, queue, network request, AI call, or browser is created. */
  async previewHttpBatchSelection(input: FactoryHttpBatchSelectionPreviewInput) {
    return (await this.httpBatchSelectionContract(input)).preview;
  }

  /** DB-only preview for the preparation lane. It freezes the exact active
   * permission identity, qualification policy and worst-case AI budget. */
  async previewCandidatePreparation(input: FactoryHttpBatchSelectionPreviewInput) {
    return this.candidatePreparationPreview(await this.httpBatchSelectionContract(input, true), normalizeAiAttempts(input.maxAiAttemptsPerSite));
  }

  async createHttpBatch(input: FactoryHttpBatchInput, operator: FactoryOperator, projectOwnership?: ProjectResearchOwnership) {
    if (input.reobservation && projectOwnership) throw new BadRequestException("factory_reobservation_project_owned");
    this.assertHttpOnlyFlags(Boolean(projectOwnership && input.candidatePlan));
    const requested = [...new Set(input.siteIds)];
    if (!requested.length || requested.length > 10) throw new BadRequestException("factory_http_batch_site_limit");
    if (!input.selectionPreviewHash) throw new BadRequestException("factory_http_selection_preview_required");
    const selection = await this.httpBatchSelectionContract({ siteIds: requested, concurrency: input.concurrency }, Boolean(input.candidatePlan));
    if (!selection.preview.admitted) throw new BadRequestException("factory_http_selection_not_admitted");
    const candidatePlan = input.candidatePlan
      ? siteLaboratoryCandidatePlan({ source: SITE_LABORATORY_PREPARATION_SOURCE, candidatePlan: input.candidatePlan }, ["http_enrichment", "ai_candidate"])
      : null;
    const candidatePreview = candidatePlan ? this.candidatePreparationPreview(selection, candidatePlan.maxAttemptsPerSite) : null;
    if (input.candidatePlan && (!candidatePreview?.admitted || !candidatePreview.candidatePlan || !candidatePlan
      || candidatePlan.previewHash !== candidatePreview.previewHash
      || candidatePlan.researchPreviewHash !== selection.preview.previewHash
      || candidatePlan.siteIds.length !== candidatePreview.candidatePlan.siteIds.length
      || candidatePlan.siteIds.some((siteId, index) => siteId !== candidatePreview.candidatePlan!.siteIds[index]!))) throw new BadRequestException("factory_candidate_plan_invalid");
    const expectedBatchUsd = candidatePreview?.limits.maxBatchUsd ?? selection.preview.limits.maxBatchUsd;
    if (selection.preview.previewHash !== input.selectionPreviewHash || input.maxBatchUsd === undefined || Math.abs(input.maxBatchUsd - expectedBatchUsd) > 0.000000001) throw new BadRequestException("factory_http_selection_preview_mismatch");
    const selected = selection.reviews;
    const expectedUsefulEnrichments = selected.reduce((sum, item) => sum + item.readiness.predictedUsefulProbability, 0);
    const source = candidatePlan ? SITE_LABORATORY_PREPARATION_SOURCE : "explicit_selection_preview_v1" as const;
    const selectionPreviewHash = selection.preview.previewHash;
    // Four anonymous requests per attempt (robots plus up to three pages) and
    // at most one transient-only retry: reserve the worst case up front.
    const maxHttpRequests = selected.length * 8; const unitCost = numeric(this.config, "ADAPTER_FACTORY_HTTP_REQUEST_COST_USD", .001); const maxBatchUsd = input.maxBatchUsd ?? maxHttpRequests * unitCost;
    if (maxHttpRequests > 80 || maxBatchUsd < maxHttpRequests * unitCost || input.concurrency > 2 || input.concurrency < 1) throw new BadRequestException("factory_http_batch_budget_or_concurrency_invalid");
    const approvedDomains = selected.map((site) => site.domain); const originalApprovalHash = stableHash({ type: "HTTP_ENRICHMENT_ONLY", ...(projectOwnership ? { projectOwnership } : {}), source, selectionPreviewHash, candidatePlan, sites: approvedDomains, maxHttpRequests, maxBatchUsd, concurrency: input.concurrency, timeout: 8_000, retries: 1 });
    if (input.reobservation) return this.createReobservationBatch(input.reobservation, { originalApprovalHash, candidatePlan, selected, source, selectionPreviewHash, expectedUsefulEnrichments, maxHttpRequests, maxBatchUsd, unitCost, concurrency: input.concurrency, approvedDomains }, operator);
    let approvalHash = originalApprovalHash; let recoveryOfBatchId: string | null = null;
    const existing = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash }, include: { sites: { select: { status: true, result: true, enrichmentId: true, requestsUsed: true, actualCostUsd: true } }, costEvents: { select: { id: true } } } });
    if (existing) {
      if (projectOwnership || !candidatePlan || !zeroEffectHttpRecoveryEligible(existing)) return this.batchDetail(existing.id);
      approvalHash = stableHash({ type: "HTTP_ENRICHMENT_ZERO_EFFECT_RECOVERY", originalApprovalHash, recoveryOrdinal: 1 });
      const recovery = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash } });
      if (recovery) return this.batchDetail(recovery.id);
      recoveryOfBatchId = existing.id;
    }
    let value: { id: string };
    try {
      value = await this.prisma.$transaction(async (tx) => {
        if (projectOwnership) {
          await lockProjectLifecycle(tx, projectOwnership.projectId);
          const concurrent = await tx.adapterFactoryBatch.findUnique({ where: { approvalHash }, select: { id: true } });
          if (concurrent) return concurrent;
          await admitProjectResearch(tx, projectOwnership, maxBatchUsd);
        }
        const recovery = recoveryOfBatchId ? { recoveryOfBatchId, recoveryOrdinal: 1, originalApprovalHash } : {};
        const batch = await tx.adapterFactoryBatch.create({ data: { projectRunId: projectOwnership?.projectRunId ?? null, status: "approved", type: "HTTP_ENRICHMENT_ONLY", requestedLimit: selected.length, allowedStages: candidatePlan ? ["http_enrichment", "ai_candidate"] : ["http_enrichment"], filters: { source, selectionPreviewHash, ...(candidatePlan ? { candidatePlan } : {}), ...recovery, aiDrafting: Boolean(candidatePlan), playwright: false, productionExecution: false }, maxBatchUsd, maxSiteUsd: numericValue(8 * unitCost + (candidatePlan ? candidatePlan.maxAiUsd / selected.length : 0)), concurrency: input.concurrency, maxHttpRequests, pageTimeoutMs: 8_000, maxTransientRetries: 1, stopConditions: { stopAfterCurrentRequest: true, noAi: !candidatePlan, maxCandidateAttemptsPerSite: candidatePlan?.maxAttemptsPerSite ?? 0, noBrowser: true }, preview: { source, selectionPreviewHash, candidatePlan, ...recovery, expectedUsefulEnrichments, shortlisted: selected.map((site) => ({ siteId: site.siteId, domain: site.domain, readinessScore: site.readiness.readinessScore, predictedUsefulProbability: site.readiness.predictedUsefulProbability, reasons: site.readiness.readinessReasons, strongSignals: site.readiness.strongSignals })) }, approvedSiteIds: selected.map((site) => site.siteId), approvedById: operator.id, approvedAt: new Date(), approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`, sites: { create: selected.map((site, ordinal) => ({ siteId: site.siteId, ordinal, riskReview: { readinessScore: site.readiness.readinessScore, predictedUsefulProbability: site.readiness.predictedUsefulProbability, strongSignals: site.readiness.strongSignals, readinessReasons: site.readiness.readinessReasons, exclusionReasons: site.readiness.exclusionReasons } })) } } });
        await tx.adapterFactoryBatchEvent.create({ data: { batchId: batch.id, actorId: operator.id, eventType: "batch_approved", payload: { type: "HTTP_ENRICHMENT_ONLY", source, selectionPreviewHash, candidatePlan, ...recovery, approvedDomains, approvalHash, maxHttpRequests, maxBatchUsd, concurrency: input.concurrency, expectedUsefulEnrichments } } });
        return batch;
      });
    } catch (error) {
      if (!isUnique(error)) throw error;
      const concurrent = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash } });
      if (!concurrent) throw error;
      return this.batchDetail(concurrent.id);
    }
    return this.batchDetail(value.id);
  }

  /** One fresh read-only observation that succeeds ONE terminal stopped preparation batch (contract
   * reobservation-20261004). The identity is computed here from the recomputed original approval and the named prior
   * batch, never supplied by the caller; an identical request returns the same successor before any eligibility check;
   * the prior batch and every historical row stay untouched. Ordinal is fixed at 1: one successor per original, never a
   * successor of a successor. The successor's lifecycle produces a manifest only and never calls a model. */
  private async createReobservationBatch(request: FactoryReobservationRequest, scope: {
    originalApprovalHash: string; candidatePlan: SiteLaboratoryCandidatePlan | null; selected: Array<{ siteId: string; domain: string; readiness: EnrichmentReadiness }>;
    source: string; selectionPreviewHash: string; expectedUsefulEnrichments: number; maxHttpRequests: number; maxBatchUsd: number; unitCost: number; concurrency: number; approvedDomains: string[];
  }, operator: FactoryOperator) {
    const { originalApprovalHash, candidatePlan, selected } = scope;
    if (!candidatePlan || selected.length !== 1 || candidatePlan.maxAttemptsPerSite !== 1) throw new BadRequestException("factory_reobservation_plan_invalid");
    if (!operator.id) throw new BadRequestException("factory_reobservation_actor_required");
    const siteId = selected[0]!.siteId;
    const binding = {
      schemaVersion: REOBSERVATION_SCHEMA_VERSION, supersedesBatchId: request.supersedesBatchId, originalApprovalHash, ordinal: 1,
      reasonSha256: createHash("sha256").update(request.reason.trim()).digest("hex"), actorId: operator.id,
    };
    // One successor per named prior (ordinal 1). The identity is the prior's id, not the recomputed approval: the
    // successor's own observation may change the selection preview, and an identical retry must still find it.
    const approvalHash = stableHash({ type: "HTTP_ENRICHMENT_REOBSERVATION", supersedesBatchId: request.supersedesBatchId, ordinal: 1 });
    // Identical retry first: it must find its successor even after the successor stopped or completed.
    const existing = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash }, select: { id: true, filters: true, approvedSiteIds: true } });
    if (existing) return this.sameReobservation(existing, binding, siteId);
    let created: { id: string };
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // ReadCommitted: every read below runs after both locks and sees what committed while waiting for them.
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`factory-reobservation:${originalApprovalHash}`}))`);
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`factory-site-research:${siteId}`}))`);
        const concurrent = await tx.adapterFactoryBatch.findUnique({ where: { approvalHash }, select: { id: true, filters: true, approvedSiteIds: true } });
        if (concurrent) { assertSameReobservation(concurrent, binding, siteId); return { id: concurrent.id }; }
        // The named prior must be exactly the batch this request replays today (v13 or served v14 prompt scope).
        const prior = await tx.adapterFactoryBatch.findUnique({ where: { id: request.supersedesBatchId }, select: {
          id: true, approvalHash: true, type: true, projectRunId: true, status: true, stopRequestedAt: true, finishedAt: true, filters: true, approvedSiteIds: true,
          sites: { select: { siteId: true, status: true, startedAt: true, finishedAt: true } },
          events: { select: { createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 }, costEvents: { select: { occurredAt: true }, orderBy: { occurredAt: "desc" }, take: 1 },
        } });
        if (!prior || !reobservationPriorEligible(prior, request.supersedesBatchId, { ...scope, candidatePlan }, siteId)) throw new ConflictException("factory_reobservation_prior_invalid");
        if (!reobservationPriorQuiet(prior, new Date())) throw new ConflictException("factory_reobservation_prior_not_quiet");
        const busyBatch = await tx.adapterFactoryBatchSite.findFirst({ where: { siteId, batch: { status: { in: ["approved", "running", "planned"] } } }, select: { id: true } });
        const busyAttempt = await tx.placementConveyorAttempt.findFirst({ where: { siteId, status: { not: "TERMINAL" } }, select: { id: true } });
        if (busyBatch || busyAttempt) throw new ConflictException("factory_reobservation_site_busy");
        // The successor's HTTP stage would refuse a site its factory status does not let it enrich (moveCandidateToEnriching,
        // non-project preparation); refuse now, before the one successor is spent.
        const projection = await tx.adapterFactoryCandidate.findUnique({ where: { siteId }, select: { status: true } });
        if (projection && !ENRICHABLE_FACTORY_STATUSES.includes(projection.status)) {
          const refreshable = VNEXT_REFRESHABLE_FACTORY_STATUSES.includes(projection.status)
            && !(await tx.vNextAdapterCandidateDraft.findFirst({ where: { siteId, promptVersion: { in: [...CURRENT_VNEXT_CANDIDATE_PROMPT_VERSIONS] } }, select: { id: true } }));
          if (!refreshable) throw new ConflictException("factory_reobservation_site_not_enrichable");
        }
        const storedBinding = { ...binding, originalApprovalHash: prior.approvalHash! };
        const site = selected[0]!;
        const shortlisted = [{ siteId: site.siteId, domain: site.domain, readinessScore: site.readiness.readinessScore, predictedUsefulProbability: site.readiness.predictedUsefulProbability, reasons: site.readiness.readinessReasons, strongSignals: site.readiness.strongSignals }];
        const batch = await tx.adapterFactoryBatch.create({ data: {
          projectRunId: null, status: "approved", type: "HTTP_ENRICHMENT_ONLY", requestedLimit: 1, allowedStages: ["http_enrichment", "ai_candidate"],
          filters: { source: scope.source, selectionPreviewHash: scope.selectionPreviewHash, candidatePlan, reobservation: storedBinding, aiDrafting: false, playwright: false, productionExecution: false },
          maxBatchUsd: scope.maxBatchUsd, maxSiteUsd: numericValue(8 * scope.unitCost + candidatePlan.maxAiUsd), concurrency: scope.concurrency, maxHttpRequests: scope.maxHttpRequests, pageTimeoutMs: 8_000, maxTransientRetries: 1,
          stopConditions: { stopAfterCurrentRequest: true, noAi: true, maxCandidateAttemptsPerSite: 0, noBrowser: true },
          preview: { source: scope.source, selectionPreviewHash: scope.selectionPreviewHash, candidatePlan, reobservation: storedBinding, expectedUsefulEnrichments: scope.expectedUsefulEnrichments, shortlisted },
          approvedSiteIds: [site.siteId], approvedById: operator.id, approvedAt: new Date(), approvalHash, idempotencyKey: `factory:http-batch:${approvalHash}`,
          sites: { create: [{ siteId: site.siteId, ordinal: 0, riskReview: { readinessScore: site.readiness.readinessScore, predictedUsefulProbability: site.readiness.predictedUsefulProbability, strongSignals: site.readiness.strongSignals, readinessReasons: site.readiness.readinessReasons, exclusionReasons: site.readiness.exclusionReasons } }] },
        } });
        await tx.adapterFactoryBatchEvent.create({ data: { batchId: batch.id, actorId: operator.id, eventType: "batch_approved", payload: {
          type: "HTTP_ENRICHMENT_ONLY", source: scope.source, selectionPreviewHash: scope.selectionPreviewHash, candidatePlan, reobservation: storedBinding,
          approvedDomains: scope.approvedDomains, approvalHash, maxHttpRequests: scope.maxHttpRequests, maxBatchUsd: scope.maxBatchUsd, concurrency: scope.concurrency, expectedUsefulEnrichments: scope.expectedUsefulEnrichments,
        } } });
        return { id: batch.id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (!isUnique(error)) throw error;
      const concurrent = await this.prisma.adapterFactoryBatch.findUnique({ where: { approvalHash }, select: { id: true, filters: true, approvedSiteIds: true } });
      if (!concurrent) throw error;
      return this.sameReobservation(concurrent, binding, siteId);
    }
    return this.batchDetail(created.id);
  }

  private sameReobservation(existing: { id: string; filters: Prisma.JsonValue; approvedSiteIds: Prisma.JsonValue }, binding: Record<string, unknown>, siteId: string) {
    assertSameReobservation(existing, binding, siteId);
    return this.batchDetail(existing.id);
  }

  async startHttpBatch(batchId: string, operator: FactoryOperator) {
    const current = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, select: { status: true, type: true, projectRunId: true, stopRequestedAt: true, filters: true, allowedStages: true } });
    if (!current || current.type !== "HTTP_ENRICHMENT_ONLY" || current.stopRequestedAt || !["approved", "running"].includes(current.status)) throw new ConflictException("factory_http_batch_not_startable");
    this.assertHttpOnlyFlags(Boolean(current.projectRunId && siteLaboratoryCandidatePlan(current.filters, current.allowedStages)));
    await assertProjectResearchStage(this.prisma, current.projectRunId);
    if (current.status === "running") await this.settleInterruptedHttpSites(batchId, operator);
    const claimed = await this.prisma.adapterFactoryBatch.updateMany({ where: { id: batchId, status: "approved", type: "HTTP_ENRICHMENT_ONLY", stopRequestedAt: null }, data: { status: "running", startedAt: new Date() } });
    if (current.status === "approved" && !claimed.count) throw new ConflictException("factory_http_batch_not_startable");
    if (claimed.count) await this.batchEvent(batchId, operator.id, "batch_started", { execution: "worker_owned_http_only", browserContexts: 0, aiCalls: 0 });
    const batch = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId }, include: { sites: { where: { status: "approved" }, orderBy: { ordinal: "asc" } } } });
    await mapConcurrent(batch.sites, batch.concurrency, async (site) => {
      try { await this.runHttpBatchSite(batch.id, site.id, operator); }
      catch (error) { await this.settleFailedHttpSite(batch.id, site.id, operator, error); }
    });
    const latest = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId } }); const stopped = Boolean(latest.stopRequestedAt);
    const preparesCandidate = Boolean(siteLaboratoryCandidatePlan(current.filters, current.allowedStages));
    await this.prisma.adapterFactoryBatch.update({ where: { id: batchId }, data: { status: stopped ? "stopped" : preparesCandidate ? "running" : "completed", finishedAt: stopped || !preparesCandidate ? new Date() : null } });
    await this.batchEvent(batchId, operator.id, stopped ? "batch_stopped" : preparesCandidate ? "http_stage_completed" : "batch_completed", { browserContexts: 0, aiCalls: 0 });
    return this.batchDetail(batchId);
  }

  async processHttpBatchFromWorker(batchId: string) {
    const batch = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, select: { approvedBy: { select: { id: true, email: true } } } });
    if (!batch) throw new ConflictException("factory_http_batch_not_found");
    return this.startHttpBatch(batchId, batch.approvedBy ?? AUTONOMOUS_FACTORY_OPERATOR);
  }

  async recoverStalledHttpBatch(batchId: string) {
    const batch = await this.prisma.adapterFactoryBatch.findUnique({
      where: { id: batchId },
      select: { status: true, type: true, stopRequestedAt: true, approvedBy: { select: { id: true, email: true } } },
    });
    if (!batch || batch.type !== "HTTP_ENRICHMENT_ONLY" || batch.status !== "running" || batch.stopRequestedAt) return false;
    const operator = batch.approvedBy ?? AUTONOMOUS_FACTORY_OPERATOR;
    await this.settleInterruptedHttpSites(batchId, operator);
    const remaining = await this.prisma.adapterFactoryBatchSite.count({ where: { batchId, status: "approved" } });
    const now = new Date();
    if (remaining > 0) {
      const reset = await this.prisma.adapterFactoryBatch.updateMany({ where: { id: batchId, status: "running", stopRequestedAt: null }, data: { status: "approved", startedAt: null } });
      if (reset.count) await this.batchEvent(batchId, operator.id, "worker_delivery_recovered", { outcome: "requeued_remaining_read_only_sites", remaining });
      return reset.count > 0;
    }
    const completed = await this.prisma.adapterFactoryBatch.updateMany({ where: { id: batchId, status: "running" }, data: { status: "completed", finishedAt: now } });
    if (completed.count) await this.batchEvent(batchId, operator.id, "worker_delivery_recovered", { outcome: "settled_without_replay", remaining: 0 });
    return false;
  }

  async stopUndeliverableHttpBatch(batchId: string) {
    const batch = await this.prisma.adapterFactoryBatch.findUnique({
      where: { id: batchId },
      select: {
        status: true,
        type: true,
        approvedById: true,
        filters: true,
        allowedStages: true,
        sites: { select: { siteId: true, status: true, site: { select: { domain: true } } } },
        events: { select: { eventType: true, payload: true } },
      },
    });
    if (!batch || batch.type !== "HTTP_ENRICHMENT_ONLY" || !["approved", "running"].includes(batch.status)) return false;
    const preparesCandidate = Boolean(siteLaboratoryCandidatePlan(batch.filters, batch.allowedStages));
    // A re-observation successor prepares a manifest only: no model ran, so its candidate status is never AI_INVALID.
    const reobservation = objectOf(batch.filters).reobservation !== undefined;
    const now = new Date();
    const stopped = await this.prisma.adapterFactoryBatch.updateMany({ where: { id: batchId, status: batch.status }, data: { status: "stopped", stopRequestedAt: now, finishedAt: now } });
    if (!stopped.count) return false;
    await this.prisma.adapterFactoryBatchSite.updateMany({ where: { batchId, status: { in: ["approved", "running"] } }, data: { status: "transient_failure", result: { blocker: "worker_delivery_exhausted", retryable: false }, finishedAt: now } });
    if (preparesCandidate) {
      const completedSiteIds = new Set((batch.events ?? []).flatMap((event) => {
        if (!["candidate_preparation_site_completed", "candidate_preparation_site_failed", "reobservation_manifest_ready"].includes(event.eventType)) return [];
        const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload as Record<string, unknown> : {};
        return typeof payload.siteId === "string" ? [payload.siteId] : [];
      }));
      const unfinished = (batch.sites ?? []).filter((site) => !completedSiteIds.has(site.siteId));
      const candidateSiteIds = unfinished.filter((site) => site.status === "enrichment_useful").map((site) => site.siteId);
      const researchSiteIds = unfinished.filter((site) => ["approved", "running"].includes(site.status)).map((site) => site.siteId);
      if (candidateSiteIds.length && !reobservation) await this.prisma.adapterFactoryCandidate.updateMany({ where: { siteId: { in: candidateSiteIds } }, data: { status: AdapterFactoryCandidateStatus.AI_INVALID } });
      if (researchSiteIds.length) await this.prisma.adapterFactoryCandidate.updateMany({ where: { siteId: { in: researchSiteIds } }, data: { status: AdapterFactoryCandidateStatus.ENRICHMENT_INSUFFICIENT } });
      for (const site of unfinished) {
        const idempotencyKey = `factory:candidate-failed:${batchId}:${site.siteId}`;
        await this.prisma.adapterFactoryBatchEvent.upsert({
          where: { idempotencyKey },
          create: { batchId, actorId: batch.approvedById, idempotencyKey, eventType: "candidate_preparation_site_failed", payload: { siteId: site.siteId, domain: site.site.domain, blocker: "worker_delivery_exhausted" } },
          update: {},
        });
      }
    }
    await this.prisma.adapterFactoryBatchEvent.create({ data: { batchId, actorId: batch.approvedById, eventType: "worker_delivery_exhausted", payload: { attempts: 3, outcome: preparesCandidate ? "terminal_without_candidate_completion" : "terminal_without_http_execution" } } });
    return true;
  }

  private async settleInterruptedHttpSites(batchId: string, operator: FactoryOperator) {
    const interrupted = await this.prisma.adapterFactoryBatchSite.findMany({ where: { batchId, status: "running" }, include: { site: { select: { domain: true } } } });
    for (const site of interrupted) {
      await this.finishBatchSite(site, "transient_failure", null, 0, 0, { blocker: "worker_delivery_interrupted", retryable: false, reconciliation: "read_only_request_outcome_not_replayed" }, operator);
    }
  }

  private async settleFailedHttpSite(batchId: string, batchSiteId: string, operator: FactoryOperator, error: unknown) {
    const site = await this.prisma.adapterFactoryBatchSite.findUnique({ where: { id: batchSiteId }, include: { site: { select: { domain: true } } } });
    if (!site) return;
    const settled = await this.prisma.adapterFactoryBatchSite.updateMany({ where: { id: batchSiteId, batchId, status: { in: ["approved", "running"] } }, data: { status: "transient_failure", result: { blocker: "site_callback_failed", retryable: false }, finishedAt: new Date() } });
    if (!settled.count) return;
    await this.prisma.adapterFactoryCandidate.updateMany({ where: { siteId: site.siteId, status: "ENRICHING" }, data: { status: "ENRICHMENT_INSUFFICIENT" } });
    await this.batchEvent(batchId, operator.id, "site_finished", { siteId: site.siteId, domain: site.site.domain, status: "transient_failure", requestsUsed: 0, actualCostUsd: 0, result: { blocker: "site_callback_failed", failureClass: error instanceof Error ? error.name : "unknown" } });
  }

  async stopHttpBatch(batchId: string, operator: FactoryOperator) {
    const now = new Date();
    const batch = await this.prisma.$transaction(async (tx) => {
      const stopped = await tx.adapterFactoryBatch.update({ where: { id: batchId }, data: { stopRequestedAt: now, status: "stopped", finishedAt: now } });
      await tx.adapterFactoryBatchSite.updateMany({ where: { batchId, status: "running" }, data: { status: "stopped", finishedAt: now } });
      await tx.adapterFactoryBatchEvent.create({ data: { batchId, actorId: operator.id, eventType: "stop_requested", payload: { after: "current_request" } } });
      return stopped;
    });
    return this.batchDetail(batch.id);
  }

  async batchDetail(batchId: string) {
    const batch = await this.prisma.adapterFactoryBatch.findUnique({ where: { id: batchId }, include: { approvedBy: { select: { id: true, email: true } }, sites: { include: { site: { select: { domain: true } }, }, orderBy: { ordinal: "asc" } }, events: { orderBy: { createdAt: "asc" }, take: 200 }, costEvents: { orderBy: { occurredAt: "asc" } } } });
    if (!batch) throw new NotFoundException("factory_batch_not_found");
    const actualCostUsd = batch.costEvents.filter((event) => event.kind === "actual").reduce((sum, event) => sum + decimal(event.amountUsd), 0); const useful = batch.sites.filter((site) => site.status === "enrichment_useful").length;
    const aiSubset = batch.sites.filter((site) => aiEligible(site.result)).map((site) => ({ siteId: site.siteId, domain: site.site.domain, familyPotential: jsonNumber(site.riskReview, "familyPotential", 1), evidenceQuality: jsonNumber(site.result, "evidenceQuality", 0), estimatedDraftUsd: numeric(this.config, "AI_DRAFT_MAX_USD", .25) }));
    return { ...batch, actualCostUsd, usefulEvidenceCostUsd: useful ? actualCostUsd / useful : null, proposedAiSubset: { domains: aiSubset, expectedCalls: aiSubset.length, expectedMaxUsd: aiSubset.length * numeric(this.config, "AI_DRAFT_MAX_USD", .25), executed: false }, executionGuards: { aiDrafts: false, playwright: false, browserContexts: 0, productionExecution: false } };
  }

  async costLedger(siteId: string) {
    const row = (await this.loadRows({ id: siteId }))[0]; if (!row) throw new NotFoundException("factory_site_not_found");
    const view = this.view({ row, familyPotential: 1 });
    const derived = derivedCostEvents(row); const persisted = row.adapterFactoryCostEvents.map((event) => ({ ...event, amountUsd: decimal(event.amountUsd), source: "ledger" as const }));
    const events = [...derived, ...persisted].sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
    return { siteId, domain: row.domain, pricing: row.adapterFactoryCandidate ? { externalAdapterPriceUsd: decimal(row.adapterFactoryCandidate.externalAdapterPriceUsd), internalReviewPriceUsd: decimal(row.adapterFactoryCandidate.internalReviewPriceUsd), clientBillingPriceUsd: decimal(row.adapterFactoryCandidate.clientBillingPriceUsd), notes: row.adapterFactoryCandidate.notes } : null, totals: { actualInfrastructureUsd: events.filter((event) => event.kind === "actual").reduce((sum, event) => sum + event.amountUsd, 0), internalLaborUsd: decimal(row.adapterFactoryCandidate?.internalReviewPriceUsd), chargedPriceUsd: decimal(row.adapterFactoryCandidate?.clientBillingPriceUsd), costPerSuccessfulPlacement: view.costPerSuccessfulPlacement }, events };
  }

  async recordCost(input: FactoryCostInput) {
    assertCost(input); const existing = await this.prisma.adapterFactoryCostEvent.findUnique({ where: { idempotencyKey: input.idempotencyKey } }); if (existing) return existing;
    try { return await this.prisma.adapterFactoryCostEvent.create({ data: { ...input, amountUsd: input.amountUsd, kind: input.kind, occurredAt: input.occurredAt ?? new Date() } }); }
    catch (error) { if (isUnique(error)) return this.prisma.adapterFactoryCostEvent.findUniqueOrThrow({ where: { idempotencyKey: input.idempotencyKey } }); throw error; }
  }

  async updatePricing(siteId: string, input: FactoryPricingInput) {
    for (const value of [input.externalAdapterPriceUsd, input.internalReviewPriceUsd, input.clientBillingPriceUsd]) if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new BadRequestException("factory_price_invalid");
    await this.prisma.site.findUniqueOrThrow({ where: { id: siteId }, select: { id: true } });
    return this.prisma.adapterFactoryCandidate.upsert({ where: { siteId }, create: { siteId, status: "UNANALYZED", externalAdapterPriceUsd: input.externalAdapterPriceUsd, internalReviewPriceUsd: input.internalReviewPriceUsd, clientBillingPriceUsd: input.clientBillingPriceUsd, notes: input.notes }, update: { externalAdapterPriceUsd: input.externalAdapterPriceUsd, internalReviewPriceUsd: input.internalReviewPriceUsd, clientBillingPriceUsd: input.clientBillingPriceUsd, notes: input.notes } });
  }

  async transition(siteId: string, to: AdapterFactoryLifecycle) {
    if (ADAPTER_FACTORY_EXECUTION_FORBIDDEN.has(to)) throw new BadRequestException("factory_cannot_start_production_execution");
    const existing = await this.prisma.adapterFactoryCandidate.findUnique({ where: { siteId } }); const from = (existing?.status ?? "UNANALYZED") as AdapterFactoryLifecycle;
    assertFactoryLifecycleTransition(from, to);
    return this.prisma.adapterFactoryCandidate.upsert({ where: { siteId }, create: { siteId, status: to as AdapterFactoryCandidateStatus }, update: { status: to as AdapterFactoryCandidateStatus } });
  }

  /** Explicit, operator-triggered HTTP-only work. It has no browser, queue or
   * execution dependency; budget is checked before the first network request. */
  async runHttpEnrichment(siteId: string) {
    if (!this.flags?.enabled("AI_READONLY_ENRICHMENT")) throw new BadRequestException("factory_http_enrichment_disabled");
    const current = await this.costLedger(siteId); const max = numeric(this.config, "ADAPTER_FACTORY_MAX_SITE_USD", .5);
    if (current.totals.actualInfrastructureUsd + numeric(this.config, "ADAPTER_FACTORY_HTTP_MAX_USD", .01) > max) throw new BadRequestException("factory_site_budget_exceeded");
    if (!this.enrichment) throw new BadRequestException("factory_enrichment_service_unavailable");
    const observation = await this.enrichment.enrich(siteId);
    await this.recordCost({ siteId, stage: "http_enrichment", provider: "http", httpRequests: observation.evidenceCount ? 1 : 0, amountUsd: decimal(observation.httpCostUsd), kind: "actual", idempotencyKey: `factory:http:${observation.id}` });
    return observation;
  }

  /** Explicit, operator-triggered draft request. This does not execute the
   * proposed DSL and cannot create Adapter/AdapterVersion/binding records. */
  async runAiDraft(siteId: string) {
    if (!this.flags?.enabled("AI_PROVIDER_ENABLED") || !this.flags.enabled("AI_SITE_CLASSIFICATION") || !this.flags.enabled("AI_ADAPTER_DRAFTING")) throw new BadRequestException("factory_ai_drafting_disabled");
    const current = await this.costLedger(siteId); const max = numeric(this.config, "ADAPTER_FACTORY_MAX_SITE_USD", .5); const estimate = numeric(this.config, "AI_DRAFT_MAX_USD", .25);
    if (current.totals.actualInfrastructureUsd + estimate > max) throw new BadRequestException("factory_site_budget_exceeded");
    if (!this.ai) throw new BadRequestException("factory_ai_service_unavailable");
    const draft = await this.ai.createDraft(siteId);
    await this.recordCost({ siteId, draftId: draft.id, stage: "ai_draft", provider: "openai", model: draft.model, inputTokens: draft.inputTokens, outputTokens: draft.outputTokens, amountUsd: decimal(draft.estimatedCostUsd), kind: "actual", idempotencyKey: `factory:draft:${draft.id}` });
    return draft;
  }

  /** Phase 7: one explicit, stored L1 record may create one review-only AI
   * draft. It records the provider cost but cannot start a browser or adapter. */
  async runBrowserObservationAiDraft(observationId: string) {
    if (!this.flags?.enabled("AI_PROVIDER_ENABLED") || !this.flags.enabled("AI_SITE_CLASSIFICATION") || !this.flags.enabled("AI_ADAPTER_DRAFTING")) throw new BadRequestException("factory_ai_drafting_disabled");
    if (!this.ai) throw new BadRequestException("factory_ai_service_unavailable");
    const observation = await this.prisma.browserSiteObservation.findUnique({ where: { id: observationId }, select: { siteId: true } });
    if (!observation) throw new BadRequestException("browser_observation_not_found");
    const current = await this.costLedger(observation.siteId); const max = numeric(this.config, "ADAPTER_FACTORY_MAX_SITE_USD", .5); const estimate = numeric(this.config, "AI_DRAFT_MAX_USD", .25);
    if (current.totals.actualInfrastructureUsd + estimate > max) throw new BadRequestException("factory_site_budget_exceeded");
    const draft = await this.ai.createBrowserObservationDraft(observationId);
    await this.recordCost({ siteId: observation.siteId, draftId: draft.id, stage: "ai_draft", provider: "openai", model: draft.model, inputTokens: draft.inputTokens, outputTokens: draft.outputTokens, amountUsd: decimal(draft.estimatedCostUsd), kind: "actual", idempotencyKey: `factory:browser-observation-draft:${draft.id}` });
    return draft;
  }

  private assertHttpOnlyFlags(projectPreparation = false) {
    if (!this.flags?.enabled("AI_READONLY_ENRICHMENT")) throw new BadRequestException("factory_http_enrichment_disabled");
    // Project preparation owns an immutable HTTP/AI-only plan and checks the
    // live parent and its budget independently. Global placement switches must
    // not prevent that earlier stage on the same production process.
    // Standalone legacy batches retain their mutually exclusive runtime guard.
    if (projectPreparation) return;
    if (this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY") || this.flags.enabled("AI_ADAPTER_SANDBOX_TEST") || this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION")) throw new BadRequestException("factory_http_batch_execution_guard_failed");
  }

  private assertBrowserBatchFlags(projectPreparation = false) {
    if (projectPreparation && this.flags?.enabled("BROWSER_EXECUTION_ENABLED") && this.flags.enabled("AI_READONLY_ENRICHMENT")) return;
    if (!this.flags?.enabled("BROWSER_EXECUTION_ENABLED") || !this.flags.enabled("ANONYMOUS_BROWSER_OBSERVATION")) throw new BadRequestException("browser_observation_disabled");
    if (this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new BadRequestException("browser_observation_execution_guard_failed");
  }

  private async runHttpBatchSite(batchId: string, batchSiteId: string, operator: FactoryOperator) {
    const batch = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId } }); if (batch.stopRequestedAt) return;
    const batchSite = await this.prisma.adapterFactoryBatchSite.findUniqueOrThrow({ where: { id: batchSiteId }, include: { site: { select: { id: true, domain: true } } } });
    const claimed = await this.prisma.adapterFactoryBatchSite.updateMany({ where: { id: batchSite.id, status: "approved" }, data: { status: "running", startedAt: new Date() } }); if (!claimed.count) return;
    const preparesCandidate = Boolean(siteLaboratoryCandidatePlan(batch.filters, batch.allowedStages));
    await assertProjectResearchStage(this.prisma, batch.projectRunId);
    await this.moveCandidateToEnriching(batchSite.siteId, preparesCandidate, Boolean(preparesCandidate && batch.projectRunId));
    await this.batchEvent(batchId, operator.id, "site_started", { siteId: batchSite.siteId, domain: batchSite.site.domain });
    const unitCost = numeric(this.config, "ADAPTER_FACTORY_HTTP_REQUEST_COST_USD", .001); const alreadySpent = await this.prisma.adapterFactoryCostEvent.aggregate({ where: { batchId }, _sum: { amountUsd: true } });
    if (decimal(alreadySpent._sum.amountUsd) + 8 * unitCost > decimal(batch.maxBatchUsd)) return this.finishBatchSite(batchSite, "skipped_budget", null, 0, 0, { blocker: "batch_budget_exhausted" }, operator);
    await assertProjectResearchStage(this.prisma, batch.projectRunId);
    const attempts = [await this.enrichment!.enrich(batchSite.siteId, { maxPages: 3, maxRequests: 4 })];
    const stopRequested = await this.prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batchId }, select: { stopRequestedAt: true } });
    if (isTransient(attempts[0]!.blockedReason) && batch.maxTransientRetries > 0 && !stopRequested.stopRequestedAt) {
      // Preserve first-attempt receipts even when pause prevents a retry.
      let retryAllowed = true;
      try { await assertProjectResearchStage(this.prisma, batch.projectRunId); }
      catch (error) { if (!(error instanceof ConflictException)) throw error; retryAllowed = false; }
      if (retryAllowed) attempts.push(await this.enrichment!.enrich(batchSite.siteId, { maxPages: 3, maxRequests: 4 }));
    }
    const enrichment = attempts[attempts.length - 1]!; const requests = attempts.reduce((sum, attempt) => sum + attempt.requestCount, 0); const durationMs = attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0); const cost = requests * unitCost;
    const candidate = await this.prisma.adapterFactoryCandidate.findUnique({ where: { siteId: batchSite.siteId }, select: { id: true } });
    for (let request = 0; request < requests; request += 1) await this.recordCost({ siteId: batchSite.siteId, candidateId: candidate?.id, batchId, stage: "http_enrichment", provider: "anonymous_http", httpRequests: 1, amountUsd: unitCost, kind: "actual", idempotencyKey: `factory:http-batch:${batchId}:site:${batchSite.siteId}:request:${request + 1}` });
    const result = enrichmentResult(enrichment, numeric(this.config, "ADAPTER_FACTORY_HTTP_AI_EVIDENCE_MIN", 4)); return this.finishBatchSite(batchSite, result.status, enrichment.id, requests, cost, result, operator, durationMs);
  }

  private async moveCandidateToEnriching(siteId: string, vnextPreparation = false, projectPreparation = false) {
    const current = await this.prisma.adapterFactoryCandidate.findUnique({ where: { siteId } });
    if (!current) return this.prisma.adapterFactoryCandidate.create({ data: { siteId, status: "ENRICHING" } });
    if (ENRICHABLE_FACTORY_STATUSES.includes(current.status)) return this.prisma.adapterFactoryCandidate.update({ where: { siteId }, data: { status: "ENRICHING" } });
    if (vnextPreparation && VNEXT_REFRESHABLE_FACTORY_STATUSES.includes(current.status)) {
      // A project can explicitly require new research when an existing draft
      // has no compatible route. Refresh only the factory projection; the
      // immutable candidate, its approval and execution binding are untouched.
      if (projectPreparation) return this.prisma.adapterFactoryCandidate.update({ where: { siteId }, data: { status: "ENRICHING" } });
      const currentCandidate = await this.prisma.vNextAdapterCandidateDraft.findFirst({ where: { siteId, promptVersion: { in: [...CURRENT_VNEXT_CANDIDATE_PROMPT_VERSIONS] } }, select: { id: true } });
      if (!currentCandidate) return this.prisma.adapterFactoryCandidate.update({ where: { siteId }, data: { status: "ENRICHING" } });
    }
    throw new ConflictException("factory_batch_candidate_not_enrichable");
  }

  private async finishBatchSite(batchSite: { id: string; batchId: string; siteId: string; site: { domain: string } }, status: "enrichment_useful" | "enrichment_insufficient" | "human_required" | "rejected" | "transient_failure" | "skipped_budget", enrichmentId: string | null, requestsUsed: number, actualCostUsd: number, result: Record<string, unknown>, operator: FactoryOperator, durationMs = 0) {
    const lifecycle = status === "enrichment_useful" ? "ENRICHMENT_USEFUL" : status === "human_required" ? "HUMAN_REQUIRED" : status === "rejected" ? "REJECTED" : "ENRICHMENT_INSUFFICIENT";
    await this.prisma.$transaction(async (tx) => {
      await tx.adapterFactoryBatchSite.update({ where: { id: batchSite.id }, data: { status, enrichmentId: enrichmentId ?? undefined, requestsUsed, durationMs, actualCostUsd, result: result as Prisma.InputJsonValue, finishedAt: new Date() } });
      await tx.adapterFactoryCandidate.update({ where: { siteId: batchSite.siteId }, data: { status: lifecycle as AdapterFactoryCandidateStatus } });
      await tx.adapterFactoryBatchEvent.create({ data: { batchId: batchSite.batchId, actorId: operator.id, eventType: "site_finished", payload: { siteId: batchSite.siteId, domain: batchSite.site.domain, status, requestsUsed, actualCostUsd, result: redactBatchResult(result) } } });
    });
  }

  private batchEvent(batchId: string, actorId: string | undefined, eventType: string, payload: Record<string, unknown>) { return this.prisma.adapterFactoryBatchEvent.create({ data: { batchId, actorId, eventType, payload: payload as Prisma.InputJsonValue } }); }

  private readinessFor(row: FactoryRow, familyUseful: Set<string>, vnextPreparation = false): EnrichmentReadiness {
    const fingerprint = row.platformRuns[0]?.fingerprint;
    const currentVnextCandidate = row.vnextAdapterCandidateDrafts.find((candidate) => candidate.promptVersion === AI_ADAPTER_CANDIDATE_PROMPT_VERSION);
    const newerUsefulBrowserObservation = currentVnextCandidate && row.browserObservations.some((observation) => !observation.blockedReason && observation.observedAt > currentVnextCandidate.createdAt && jsonArray(observation.semanticTargets).length >= 2);
    return evaluateEnrichmentReadiness({
      domain: row.domain, notes: row.notes, siteStatus: row.status, automationAllowed: row.automationAllowed, requiresCaptcha: row.requiresCaptcha,
      observations: row.anonymousEnrichments, familyUsefulEnrichment: Boolean(fingerprint && familyUseful.has(clusterKey(fingerprint))),
      transientCooldownMs: numeric(this.config, "ADAPTER_FACTORY_NETWORK_COOLDOWN_HOURS", 168) * 60 * 60 * 1000,
      hasExistingDraft: vnextPreparation
        ? Boolean(currentVnextCandidate && !newerUsefulBrowserObservation)
        : row.adapterDrafts.length > 0,
      refreshRequired: row.adapterFactoryCandidate?.status === "DEGRADED",
    });
  }

  private async httpBatchSelectionContract(input: FactoryHttpBatchSelectionPreviewInput, vnextPreparation = false) {
    const normalized = normalizeHttpSelectionPreview(input);
    const rows = await this.loadRows(); const byId = new Map(rows.map((row) => [row.id, row])); const familyUseful = usefulFamilyClusters(rows);
    const permissionBindings = new Map<string, SiteLaboratoryEvidenceBinding>();
    const reviews: FactoryAdaptiveReview[] = []; const excluded: FactoryHttpBatchSelectionPreview["excluded"] = [];
    for (const siteId of normalized.siteIds) {
      const row = byId.get(siteId);
      if (!row) { excluded.push({ siteId, domain: null, reasonCode: "site_not_found", reason: httpSelectionReason("site_not_found") }); continue; }
      const view = this.view({ row, familyPotential: familyPotentialFor(row, rows) }); const readiness = this.readinessFor(row, familyUseful, vnextPreparation);
      // Readiness is a planning signal.  DomainJourney must be able to
      // research a newly supplied domain even when prior observations were
      // low-confidence, marked by CAPTCHA, or waiting on an old review.
      reviews.push({ siteId, domain: row.domain, readiness, factoryStatus: view.factoryStatus, evidenceCount: row.anonymousEnrichments[0]?.evidenceCount ?? 0, familyPotential: view.familyPotential });
    }
    return { preview: this.httpSelectionPreview(reviews, excluded, normalized.concurrency), reviews, permissionBindings };
  }

  private httpSelectionPreview(reviews: FactoryAdaptiveReview[], excluded: FactoryHttpBatchSelectionPreview["excluded"], concurrency: number): FactoryHttpBatchSelectionPreview {
    const unitCostUsd = numeric(this.config, "ADAPTER_FACTORY_HTTP_REQUEST_COST_USD", .001); const expectedHttpRequests = reviews.length * 4; const maxHttpRequests = reviews.length * 8;
    const contract = {
      schemaVersion: "factory-http-selection-preview/v1" as const,
      mode: "EXPLICIT_SELECTION" as const,
      admitted: reviews.length > 0 && excluded.length === 0,
      selected: reviews.map((item) => ({ siteId: item.siteId, domain: item.domain, readiness: { mode: item.readiness.recommendedMode, score: item.readiness.readinessScore, reasons: item.readiness.readinessReasons } })),
      excluded,
      limits: { concurrency, perSiteExpectedHttpRequests: 4 as const, perSiteMaxHttpRequests: 8 as const, expectedHttpRequests, maxHttpRequests, estimatedCostUsd: numericValue(expectedHttpRequests * unitCostUsd), maxBatchUsd: numericValue(maxHttpRequests * unitCostUsd) },
      sideEffects: { httpRequests: 0 as const, openAiCalls: 0 as const, browserContexts: 0 as const, queueJobs: 0 as const, persistedBatches: 0 as const, persistedCostEvents: 0 as const },
    };
    return { ...contract, previewHash: `sha256:${stableHash(contract)}` };
  }

  private candidatePreparationPreview(selection: Awaited<ReturnType<PlatformAdapterFactoryService["httpBatchSelectionContract"]>>, maxAttemptsPerSite: 1 | 2): FactoryCandidatePreparationPreview {
    // A selected site may be prepared even when another requested site was
    // rejected during preflight. The batch remains exactly scoped to the
    // admitted subset, not to an all-or-nothing operator approval.
    const researchPreview = this.httpSelectionPreview(selection.reviews, [], selection.preview.limits.concurrency);
    const admitted = researchPreview.admitted;
    const maxAiCalls = selection.reviews.length * maxAttemptsPerSite;
    const maxAiUsd = numericValue(maxAiCalls * MODEL_REQUEST_AUTHORIZATION_CEILING_USD);
    const candidatePlan = admitted ? createSiteLaboratoryCandidatePlan({
      researchPreviewHash: researchPreview.previewHash,
      materializerVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION,
      candidatePipelineVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
      siteIds: selection.reviews.map((site) => site.siteId),
      maxAttemptsPerSite,
      maxAiCalls,
      maxAiUsd,
    }) : null;
    return {
      schemaVersion: "site-laboratory-preparation-preview/v1",
      kind: "PREPARE_ADAPTER",
      admitted,
      previewHash: candidatePlan?.previewHash ?? `sha256:${stableHash({ researchPreviewHash: selection.preview.previewHash, excluded: selection.preview.excluded })}`,
      researchPreviewHash: researchPreview.previewHash,
      selected: researchPreview.selected.map((site) => ({ ...site, permission: selection.permissionBindings.get(site.siteId)! })),
      excluded: selection.preview.excluded,
      limits: {
        ...researchPreview.limits,
        maxAiCalls,
        maxAiUsd,
        maxBatchUsd: numericValue(researchPreview.limits.maxBatchUsd + maxAiUsd),
      },
      sideEffects: researchPreview.sideEffects,
      candidatePlan,
    };
  }

  private async loadRows(where: Prisma.SiteWhereInput | undefined = undefined): Promise<FactoryRow[]> {
    const rows = await this.prisma.site.findMany({ where: where ? where : undefined, select: siteSelect, orderBy: { domain: "asc" } }); return rows as FactoryRow[];
  }

  private view(input: { row: FactoryRow; familyPotential: number }) {
    const { row, familyPotential } = input; const enrichment = row.anonymousEnrichments[0]; const browserObservation = row.browserObservations?.[0]; const draft = row.adapterDrafts[0]; const sandbox = draft?.sandboxResults[0]; const fingerprint = row.platformRuns[0]?.fingerprint;
    const blockers = hardBlockers(row, enrichment); const factoryStatus = effectiveStatus(row, blockers, enrichment, draft, sandbox); const derived = derivedCostEvents(row); const ledger = row.adapterFactoryCostEvents.map((event) => ({ ...event, amountUsd: decimal(event.amountUsd) })); const spentUsd = [...derived, ...ledger].reduce((sum, event) => sum + event.amountUsd, 0); const aiSpentUsd = [...derived, ...ledger].filter((event) => isAiCostStage(event.stage)).reduce((sum, event) => sum + event.amountUsd, 0);
    const projected = estimateStages([enrichment ? "ai_draft" : "http_enrichment", "ai_draft", "local_sandbox"], Number.MAX_SAFE_INTEGER, this.config);
    const successfulPlacements = row._count.placements;
    return { siteId: row.id, domain: row.domain, siteStatus: row.status, factoryStatus, evidenceCount: enrichment?.evidenceCount ?? 0, enrichmentStatus: enrichment ? (enrichment.blockedReason ? "blocked" : enrichment.evidenceCount ? "useful" : "insufficient") : "none", browserObservation: browserObservation ? { id: browserObservation.id, hydration: browserObservation.hydrationDetected, targets: strings(browserObservation.semanticTargets).length || (Array.isArray(browserObservation.semanticTargets) ? browserObservation.semanticTargets.length : 0), assertions: strings(browserObservation.assertionMarkers).length || (Array.isArray(browserObservation.assertionMarkers) ? browserObservation.assertionMarkers.length : 0), captcha: strings(browserObservation.captchaMarkers).length || (Array.isArray(browserObservation.captchaMarkers) ? browserObservation.captchaMarkers.length : 0), browserSeconds: browserObservation.browserSeconds, initialCookieCount: browserObservation.initialCookieCount, externalRequestCount: browserObservation.externalRequestCount, blockedRequestCount: browserObservation.blockedRequestCount, blockedReason: browserObservation.blockedReason, screenshotPath: browserObservation.screenshotPath, tracePath: browserObservation.tracePath } : null, policyStatus: row.adapterFactoryCandidate?.policyStatus ?? (row.automationAllowed ? "reviewed" : "unknown"), model: draft?.model ?? null, draftId: draft?.id ?? null, draftStatus: draft?.status ?? null, confidence: draft?.finalConfidence ?? 0, sandboxStatus: sandbox?.status ?? null, adapterStatus: null, blockers, spentUsd, aiSpentUsd, estimatedRemainingUsd: projected.maxUsd, estimatedTotalUsd: spentUsd + projected.maxUsd, costToDraft: draft ? decimal(draft.estimatedCostUsd) : estimateStages(["http_enrichment", "ai_draft"], Number.MAX_SAFE_INTEGER, this.config).maxUsd, costToSandboxPass: spentUsd + estimateStages(["http_enrichment", "ai_draft", "local_sandbox"], Number.MAX_SAFE_INTEGER, this.config).maxUsd, costToProductionAdapter: spentUsd + estimateStages(["http_enrichment", "ai_draft", "local_sandbox", "human_review"], Number.MAX_SAFE_INTEGER, this.config).maxUsd, successfulPlacements, costPerSuccessfulPlacement: successfulPlacements ? spentUsd / successfulPlacements : null, familyPotential, fingerprint: fingerprint ? { authKind: fingerprint.registrationKind, placementKind: fingerprint.placementKind } : null, lastActivity: browserObservation?.observedAt ?? draft?.createdAt ?? enrichment?.observedAt ?? row.adapterFactoryCandidate?.updatedAt ?? row.createdAt, rank: score(row, enrichment, draft, familyPotential, blockers) };
  }
}

export type FactoryBatchPreviewInput = { limit?: number; allowedStages?: Array<"http_enrichment" | "ai_draft" | "local_sandbox">; maxBatchUsd?: number; maxSiteUsd?: number; concurrency?: number; stopWhenSandboxEligible?: boolean };
export type FactoryHttpBatchSelectionPreviewInput = { siteIds: string[]; concurrency?: number; maxAiAttemptsPerSite?: 1 | 2 };
export type FactoryHttpBatchSelectionPreview = {
  schemaVersion: "factory-http-selection-preview/v1";
  previewHash: string;
  mode: "EXPLICIT_SELECTION";
  admitted: boolean;
  selected: Array<{ siteId: string; domain: string; readiness: { mode: EnrichmentReadiness["recommendedMode"]; score: number; reasons: string[] } }>;
  excluded: Array<{ siteId: string; domain: string | null; reasonCode: string; reason: string }>;
  limits: { concurrency: number; perSiteExpectedHttpRequests: 4; perSiteMaxHttpRequests: 8; expectedHttpRequests: number; maxHttpRequests: number; estimatedCostUsd: number; maxBatchUsd: number };
  sideEffects: { httpRequests: 0; openAiCalls: 0; browserContexts: 0; queueJobs: 0; persistedBatches: 0; persistedCostEvents: 0 };
};
export type FactoryCandidatePreparationPreview = {
  schemaVersion: "site-laboratory-preparation-preview/v1";
  kind: "PREPARE_ADAPTER";
  admitted: boolean;
  previewHash: string;
  researchPreviewHash: string;
  selected: Array<FactoryHttpBatchSelectionPreview["selected"][number] & { permission: SiteLaboratoryEvidenceBinding | null }>;
  excluded: FactoryHttpBatchSelectionPreview["excluded"];
  limits: FactoryHttpBatchSelectionPreview["limits"] & { maxAiCalls: number; maxAiUsd: number; maxBatchUsd: number };
  sideEffects: FactoryHttpBatchSelectionPreview["sideEffects"];
  candidatePlan: SiteLaboratoryCandidatePlan | null;
};
export type FactoryHttpBatchInput = { siteIds: string[]; maxBatchUsd?: number; concurrency: number; selectionPreviewHash?: string; candidatePlan?: SiteLaboratoryCandidatePlan; reobservation?: FactoryReobservationRequest };
/** An operator's explicit request for ONE fresh read-only observation succeeding ONE terminal stopped preparation batch. */
export type FactoryReobservationRequest = { supersedesBatchId: string; reason: string };
export const REOBSERVATION_SCHEMA_VERSION = "site-laboratory-reobservation-v1";
/** A STOP does not interrupt work already in flight (stopHttpBatch has no precondition): the prior is admitted only after
 * this long without any write of its own, far beyond one site's bounded HTTP and model work. */
export const REOBSERVATION_PRIOR_QUIET_MS = 15 * 60_000;
/** Factory statuses an HTTP stage may move to ENRICHING; the vNext-refreshable ones only without a current vNext candidate. */
const ENRICHABLE_FACTORY_STATUSES: string[] = ["UNANALYZED", "ENRICHMENT_QUEUED", "ENRICHMENT_USEFUL", "ENRICHMENT_INSUFFICIENT", "AI_INVALID", "DEGRADED"];
const VNEXT_REFRESHABLE_FACTORY_STATUSES: string[] = ["AI_NEEDS_REVIEW", "SANDBOX_ELIGIBLE", "SANDBOX_PASSED", "ADAPTER_REVIEW", "READY_FOR_CANARY"];
/** Prompt versions whose draft counts as the site's CURRENT vNext candidate in the two lock-step predicates (decision Q5):
 * the non-project vNext refresh in moveCandidateToEnriching and the re-observation admission that mirrors it. The served
 * build's active v14 counts like v13 (served treated v14 as current in both); generation, idempotency keys, budget scope,
 * candidatePipelineVersion and readinessFor stay on v13 only. Without v14 rows `IN (v13, v14)` equals `= v13`. */
const CURRENT_VNEXT_CANDIDATE_PROMPT_VERSIONS = [AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION] as const;
/** Batch ownership is an audit attribute, not an execution gate. */
export type FactoryOperator = { id?: string; email: string };
export const AUTONOMOUS_FACTORY_OPERATOR: FactoryOperator = Object.freeze({ email: "autonomous@veriflow.local" });
export type FactoryRiskReview = { siteId: string; domain: string; publicHttpReachability: "unknown" | "prior_observation"; automationPolicy: "approved" | "unknown" | "blocked"; likelyAuthKind: string; oauthSsoLikelihood: "low" | "medium" | "high"; phoneOr2faLikelihood: "low" | "high"; captchaStatus: "none_observed" | "known_or_likely"; placementSurfaceConfidence: "low" | "medium" | "high"; familyPotential: number; expectedEvidenceQuality: "low" | "medium" | "high"; riskScore: number; keep: boolean; reasons: string[] };
export type FactoryAdaptiveReview = { siteId: string; domain: string; readiness: EnrichmentReadiness; factoryStatus: AdapterFactoryLifecycle; evidenceCount: number; familyPotential: number };
export type FactoryPricingInput = { externalAdapterPriceUsd?: number; internalReviewPriceUsd?: number; clientBillingPriceUsd?: number; notes?: string };
export type FactoryCostInput = { siteId: string; candidateId?: string; draftId?: string; sandboxResultId?: string; adapterId?: string; runId?: string; batchId?: string; stage: AdapterFactoryCostStage; provider?: string; model?: string; inputTokens?: number; outputTokens?: number; browserSeconds?: number; httpRequests?: number; proxyCostUsd?: number; mailboxCostUsd?: number; captchaCostUsd?: number; humanReviewCostUsd?: number; amountUsd: number; kind: AdapterFactoryCostKind; occurredAt?: Date; idempotencyKey: string };

export function assertFactoryLifecycleTransition(from: AdapterFactoryLifecycle, to: AdapterFactoryLifecycle) {
  if (from === to) return;
  if (["REJECTED", "QUARANTINED", "PRODUCTION"].includes(from)) throw new ConflictException("factory_candidate_terminal");
  const permitted: Partial<Record<AdapterFactoryLifecycle, AdapterFactoryLifecycle[]>> = { UNANALYZED: ["ENRICHMENT_QUEUED", "HUMAN_REQUIRED", "REJECTED"], ENRICHMENT_QUEUED: ["ENRICHING", "REJECTED"], ENRICHING: ["ENRICHMENT_USEFUL", "ENRICHMENT_INSUFFICIENT", "BROWSER_REVIEW_REQUIRED", "HUMAN_REQUIRED"], ENRICHMENT_INSUFFICIENT: ["BROWSER_REVIEW_REQUIRED", "REJECTED"], BROWSER_REVIEW_REQUIRED: ["ENRICHMENT_USEFUL", "ENRICHMENT_INSUFFICIENT", "HUMAN_REQUIRED", "REJECTED"], ENRICHMENT_USEFUL: ["AI_DRAFT_QUEUED", "REJECTED"], AI_DRAFT_QUEUED: ["AI_DRAFTING", "REJECTED"], AI_DRAFTING: ["AI_NEEDS_REVIEW", "AI_INVALID", "HUMAN_REQUIRED"], AI_NEEDS_REVIEW: ["SANDBOX_ELIGIBLE", "REJECTED", "AI_DRAFT_QUEUED"], SANDBOX_ELIGIBLE: ["SANDBOX_QUEUED", "ADAPTER_REVIEW", "REJECTED"], SANDBOX_QUEUED: ["SANDBOX_PASSED", "SANDBOX_FAILED", "HUMAN_REQUIRED"], SANDBOX_PASSED: ["ADAPTER_REVIEW", "REJECTED"], SANDBOX_FAILED: ["AI_DRAFT_QUEUED", "REJECTED"], ADAPTER_REVIEW: ["READY_FOR_CANARY", "REJECTED", "HUMAN_REQUIRED"], READY_FOR_CANARY: ["HUMAN_REQUIRED", "REJECTED"], DEGRADED: ["ENRICHING"] };
  if (!(permitted[from] ?? []).includes(to)) throw new ConflictException(`factory_transition_not_allowed:${from}:${to}`);
}

function effectiveStatus(row: FactoryRow, blockers: string[], enrichment: FactoryRow["anonymousEnrichments"][number] | undefined, draft: FactoryRow["adapterDrafts"][number] | undefined, sandbox: FactoryRow["adapterDrafts"][number]["sandboxResults"][number] | undefined): AdapterFactoryLifecycle {
  const persisted = row.adapterFactoryCandidate?.status as AdapterFactoryLifecycle | undefined;
  if (persisted && persisted !== "UNANALYZED") return persisted;
  if (blockers.length) return blockers.some((value) => /captcha|phone|2fa|payment|legal|policy/i.test(value)) ? "HUMAN_REQUIRED" : "REJECTED";
  if (sandbox?.status === "passed") return "SANDBOX_PASSED"; if (sandbox) return "SANDBOX_FAILED";
  if (draft?.status === "invalid") return "AI_INVALID"; if (draft?.status === "approved_for_sandbox") return "SANDBOX_ELIGIBLE"; if (draft) return "AI_NEEDS_REVIEW";
  if (!enrichment) return "UNANALYZED"; return enrichment.evidenceCount > 0 && !enrichment.blockedReason ? "ENRICHMENT_USEFUL" : "ENRICHMENT_INSUFFICIENT";
}
function hardBlockers(row: FactoryRow, enrichment?: FactoryRow["anonymousEnrichments"][number]) { const result: string[] = []; if (row.status === "archived") result.push("archived"); if (/^api\./i.test(row.domain)) result.push("api_subdomain"); if (row.requiresCaptcha || UNSUPPORTED_CAPTCHA.test(JSON.stringify(enrichment?.captchaMarkers ?? []))) result.push("unsupported_captcha"); if (row.adapterFactoryCandidate?.policyStatus === "blocked") result.push("structured_policy_blocked"); if (!row.automationAllowed) result.push("automation_policy_unknown"); if (enrichment?.blockedReason) result.push(`enrichment_${enrichment.blockedReason}`); return result; }
function withFamilyPotential(rows: FactoryRow[]) { const keys = new Map<string, number>(); for (const row of rows) { const fingerprint = row.platformRuns[0]?.fingerprint; if (!fingerprint) continue; const key = clusterKey(fingerprint); keys.set(key, (keys.get(key) ?? 0) + 1); } return rows.map((row) => ({ row, familyPotential: row.platformRuns[0]?.fingerprint ? keys.get(clusterKey(row.platformRuns[0].fingerprint!)) ?? 1 : 1 })); }
function familyPotentialFor(row: FactoryRow, rows: FactoryRow[]) { const fingerprint = row.platformRuns[0]?.fingerprint; if (!fingerprint || !hasDiscriminatingFingerprint(fingerprint)) return 1; const key = clusterKey(fingerprint); return rows.filter((candidate) => candidate.platformRuns[0]?.fingerprint && hasDiscriminatingFingerprint(candidate.platformRuns[0].fingerprint!) && clusterKey(candidate.platformRuns[0].fingerprint!) === key).length || 1; }
function usefulFamilyClusters(rows: FactoryRow[]) { const result = new Set<string>(); for (const row of rows) { const fingerprint = row.platformRuns[0]?.fingerprint; if (fingerprint && hasDiscriminatingFingerprint(fingerprint) && row.anonymousEnrichments.some((item) => !item.blockedReason && item.evidenceCount > 0 && item.httpStatus !== null && item.httpStatus >= 200 && item.httpStatus < 400)) result.add(clusterKey(fingerprint)); } return result; }
// The imported shadow scanner assigns the same generic email_password /
// user_profile fingerprint to many unrelated sites. Auth/placement kind alone
// is therefore not family evidence. A family signal needs a real observed form
// signature or framework hint; otherwise it stays unavailable rather than
// inflating a batch forecast.
function hasDiscriminatingFingerprint(fingerprint: NonNullable<FactoryRow["platformRuns"][number]["fingerprint"]>) { return strings(fingerprint.formSignature).length > 0 || strings(fingerprint.frameworkHints).length > 0; }
function clusterKey(fingerprint: NonNullable<FactoryRow["platformRuns"][number]["fingerprint"]>) { return JSON.stringify({ auth: fingerprint.registrationKind, placement: fingerprint.placementKind, signature: strings(fingerprint.formSignature).sort().slice(0, 4), frameworks: strings(fingerprint.frameworkHints).sort().slice(0, 3) }); }
function strings(value: Prisma.JsonValue) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function jsonStringArray(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function score(row: FactoryRow, enrichment: FactoryRow["anonymousEnrichments"][number] | undefined, draft: FactoryRow["adapterDrafts"][number] | undefined, familyPotential: number, blockers: string[]) { return (enrichment?.evidenceCount ?? 0) * 3 + familyPotential * 2 + (draft ? 8 : 0) + (row.platformRuns[0]?.fingerprint ? 2 : 0) - blockers.length * 100; }
function normalizePreview(input: FactoryBatchPreviewInput) { const allowedStages = [...new Set(input.allowedStages ?? ["http_enrichment", "ai_draft"])] as FactoryBatchPreviewInput["allowedStages"]; if (!allowedStages?.length || allowedStages.some((value) => !["http_enrichment", "ai_draft", "local_sandbox"].includes(value))) throw new BadRequestException("factory_batch_stage_invalid"); const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 20))); const maxBatchUsd = input.maxBatchUsd ?? 5; const maxSiteUsd = input.maxSiteUsd ?? .5; const concurrency = Math.min(5, Math.max(1, Math.floor(input.concurrency ?? 2))); if (![maxBatchUsd, maxSiteUsd].every((value) => Number.isFinite(value) && value >= 0)) throw new BadRequestException("factory_batch_budget_invalid"); return { limit, allowedStages, maxBatchUsd, maxSiteUsd, concurrency, stopWhenSandboxEligible: input.stopWhenSandboxEligible ?? true }; }
function normalizeHttpSelectionPreview(input: FactoryHttpBatchSelectionPreviewInput) { const siteIds = Array.isArray(input.siteIds) ? input.siteIds.map((value) => typeof value === "string" ? value.trim() : "") : []; const concurrency = input.concurrency ?? 2; if (!siteIds.length || siteIds.length > 10 || siteIds.some((value) => !value) || new Set(siteIds).size !== siteIds.length) throw new BadRequestException("factory_http_selection_site_ids_invalid"); if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 2) throw new BadRequestException("factory_http_selection_concurrency_invalid"); return { siteIds, concurrency }; }
function normalizeAiAttempts(value: unknown): 1 | 2 { if (value === undefined) return 2; if (value !== 1 && value !== 2) throw new BadRequestException("factory_candidate_ai_attempt_limit_invalid"); return value; }
function httpSelectionReason(code: string) { const known: Record<string, string> = { site_not_found: "Site is not present in the authorized pool.", automation_policy_unknown: "Automation permission is not confirmed.", robots_or_policy_blocked: "Robots or site policy blocks read-only research.", network_cooldown_active: "A recent network failure is still in cooldown.", previous_no_useful_evidence_requires_new_mode: "Previous HTTP research found no useful evidence; another research mode is required.", http_auth_or_forbidden: "The public HTTP surface requires authorization or denied access.", external_redirect_observed: "The site redirects research to another domain.", account_or_api_subdomain: "This account or API subdomain is not eligible for anonymous HTTP research.", hard_human_gate: "A confirmed human gate blocks this research mode.", large_ecosystem_or_bot_wall_risk: "This site requires a different bounded research mode.", existing_ai_draft_not_reenriched_in_http_batch: "An AI draft already exists; repeat HTTP research is not admitted.", recommended_mode_blocked: "The selected site is blocked for HTTP research.", recommended_mode_cooldown: "The selected site is temporarily cooling down.", recommended_mode_browser_review_required: "The selected site requires bounded browser review instead of HTTP research." }; return known[code] ?? `HTTP research is blocked: ${code}.`; }
function previewExclusion(row: ReturnType<PlatformAdapterFactoryService["view"]>, stages: NonNullable<FactoryBatchPreviewInput["allowedStages"]>) { if (row.blockers.length) return row.blockers[0]!; if (row.adapterStatus === "production") return "production_adapter_exists"; if (row.draftId && stages.includes("ai_draft")) return "already_processed_ai_draft"; if (row.enrichmentStatus === "useful" && stages.length === 1 && stages[0] === "http_enrichment") return "already_processed_enrichment"; return null; }
function estimateStages(stages: readonly string[], cap: number, config: ConfigService) { const http = stages.includes("http_enrichment") ? numeric(config, "ADAPTER_FACTORY_HTTP_MAX_USD", .01) : 0; const draft = stages.includes("ai_draft") ? numeric(config, "AI_DRAFT_MAX_USD", .25) : 0; const sandbox = stages.includes("local_sandbox") ? numeric(config, "ADAPTER_FACTORY_LOCAL_SANDBOX_MAX_USD", .05) : 0; const review = stages.includes("human_review") ? numeric(config, "ADAPTER_FACTORY_HUMAN_REVIEW_ESTIMATE_USD", .1) : 0; const maxUsd = Math.min(cap, http + draft + sandbox + review); return { minUsd: http, maxUsd }; }
function derivedCostEvents(row: FactoryRow) { const enrichment = row.anonymousEnrichments[0]; const draft = row.adapterDrafts[0]; const result: Array<{ id: string; stage: AdapterFactoryCostStage; kind: AdapterFactoryCostKind; amountUsd: number; occurredAt: Date; inputTokens: number; outputTokens: number; browserSeconds: number; httpRequests: number; provider: string | null; model: string | null; source: "derived" }> = []; if (enrichment && !row.adapterFactoryCostEvents.some((event) => event.stage === "http_enrichment")) result.push({ id: `derived:enrichment:${enrichment.id}`, stage: "http_enrichment", kind: "actual", amountUsd: decimal(enrichment.httpCostUsd), occurredAt: enrichment.observedAt, inputTokens: 0, outputTokens: 0, browserSeconds: 0, httpRequests: 0, provider: null, model: null, source: "derived" }); if (draft && !row.adapterFactoryCostEvents.some((event) => event.draftId === draft.id)) result.push({ id: `derived:draft:${draft.id}`, stage: "ai_draft", kind: "actual", amountUsd: decimal(draft.estimatedCostUsd), occurredAt: draft.createdAt, inputTokens: draft.inputTokens, outputTokens: draft.outputTokens, browserSeconds: 0, httpRequests: 0, provider: "openai", model: draft.model, source: "derived" }); return result; }
function isAiCostStage(stage: AdapterFactoryCostStage) { return stage === "ai_classification" || stage === "ai_draft" || stage === "ai_repair"; }
function summarize(rows: Array<ReturnType<PlatformAdapterFactoryService["view"]>>) { const count = (status: AdapterFactoryLifecycle) => rows.filter((row) => row.factoryStatus === status).length; const drafts = rows.filter((row) => row.draftId); const sandboxPassed = count("SANDBOX_PASSED"); const spent = rows.reduce((sum, row) => sum + row.spentUsd, 0); const aiSpent = rows.reduce((sum, row) => sum + row.aiSpentUsd, 0); return { candidatesTotal: rows.length, unanalyzed: count("UNANALYZED"), enrichmentUseful: count("ENRICHMENT_USEFUL"), aiDrafts: drafts.length, needsReview: count("AI_NEEDS_REVIEW"), sandboxEligible: count("SANDBOX_ELIGIBLE"), sandboxPassed, readyForCanary: count("READY_FOR_CANARY"), productionAdapters: count("PRODUCTION"), totalAiSpendUsd: aiSpent, averageCostPerDraft: drafts.length ? aiSpent / drafts.length : 0, averageCostPerSandboxPass: sandboxPassed ? spent / sandboxPassed : 0, averageCostPerReadyAdapter: count("READY_FOR_CANARY") ? spent / count("READY_FOR_CANARY") : 0, budgetTodayUsd: numericValue(spent), budgetMonthUsd: numericValue(spent) }; }
function funnel(rows: Array<ReturnType<PlatformAdapterFactoryService["view"]>>) { const has = (statuses: AdapterFactoryLifecycle[]) => rows.filter((row) => statuses.includes(row.factoryStatus)).length; return { candidate: rows.length, enriched: has(["ENRICHMENT_USEFUL", "AI_NEEDS_REVIEW", "AI_INVALID", "SANDBOX_ELIGIBLE", "SANDBOX_PASSED", "SANDBOX_FAILED", "ADAPTER_REVIEW", "READY_FOR_CANARY"]), draft: has(["AI_NEEDS_REVIEW", "AI_INVALID", "SANDBOX_ELIGIBLE", "SANDBOX_PASSED", "SANDBOX_FAILED", "ADAPTER_REVIEW", "READY_FOR_CANARY"]), reviewed: has(["SANDBOX_ELIGIBLE", "SANDBOX_PASSED", "SANDBOX_FAILED", "ADAPTER_REVIEW", "READY_FOR_CANARY"]), sandbox: has(["SANDBOX_PASSED", "SANDBOX_FAILED", "ADAPTER_REVIEW", "READY_FOR_CANARY"]), adapter: has(["ADAPTER_REVIEW", "READY_FOR_CANARY", "PRODUCTION"]), canary: has(["PRODUCTION_CANARY", "PRODUCTION"]), production: has(["PRODUCTION"]), successfulPlacements: rows.reduce((sum, row) => sum + row.successfulPlacements, 0) }; }
function assertCost(input: FactoryCostInput) { if (!input.idempotencyKey || !input.siteId || !Number.isFinite(input.amountUsd) || input.amountUsd < 0) throw new BadRequestException("factory_cost_invalid"); for (const value of [input.inputTokens, input.outputTokens, input.browserSeconds, input.httpRequests, input.proxyCostUsd, input.mailboxCostUsd, input.captchaCostUsd, input.humanReviewCostUsd]) if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new BadRequestException("factory_cost_counter_invalid"); }
function decimal(value: Prisma.Decimal | null | undefined) { return Number(value ?? 0); }
function numeric(config: ConfigService, key: string, fallback: number) { const value = Number(config.get<string>(key, String(fallback))); return Number.isFinite(value) && value >= 0 ? value : fallback; }
function browserCost(config: ConfigService, seconds: number) { return numeric(config, "ADAPTER_FACTORY_BROWSER_SECOND_COST_USD", .0001) * seconds; }
function browserBatchLeaseMs(maxBrowserSeconds: number) { return maxBrowserSeconds * 1_000 + L1_CLEANUP_RESERVE_MS + 5_000; }
function browserObservationFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  const admissionChanged = message === "browser_observation_site_not_eligible" || message.startsWith("browser_observation_blocked:") && message !== "browser_observation_blocked:site_disabled" || message === "browser_observation_no_allowed_urls";
  const noBrowserStarted = admissionChanged || message === "browser_observation_blocked:site_disabled" || message === "browser_observation_artifact_dir_required" || message === "browser_observation_artifact_dir_unavailable" || message === "browser_observation_network_preflight_failed" || message === "browser_observation_browser_launch_failed";
  return admissionChanged ? { status: "rejected" as const, blocker: "selected_site_admission_changed", noBrowserStarted } : { status: "transient_failure" as const, blocker: "browser_observation_preflight_failed", noBrowserStarted };
}
async function retrySerializableSettlement(run: () => Promise<unknown>) { try { return await run(); } catch { return run(); } }
function approvedBrowserUrls(input: string[], domain: string) {
  const host = domain.trim().toLowerCase(); const urls = [...new Set(input.map((value) => value.trim()))];
  if (urls.length < 1 || urls.length > 4) throw new BadRequestException("browser_observation_url_limit");
  for (const value of urls) {
    let url: URL; try { url = new URL(value); } catch { throw new BadRequestException("browser_observation_url_invalid"); }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== host || url.username || url.password || url.hash) throw new BadRequestException("browser_observation_url_not_same_host");
    if (browserUrlContainsSensitiveMaterial(url)) throw new BadRequestException("browser_observation_url_contains_sensitive_material");
  }
  return urls.sort();
}
function numericValue(value: number) { return Math.round(value * 1_000_000) / 1_000_000; }
function nonNegativeJsonNumber(value: unknown) { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null; }
function zeroEffectHttpRecoveryEligible(batch: { status: string; type: string; sites: Array<{ status: string; result: Prisma.JsonValue | null; enrichmentId: string | null; requestsUsed: number; actualCostUsd: Prisma.Decimal }>; costEvents: Array<{ id: string }> }) {
  return batch.status === "completed" && batch.type === "HTTP_ENRICHMENT_ONLY" && batch.costEvents.length === 0 && batch.sites.length > 0 && batch.sites.every((site) => site.status === "transient_failure" && site.enrichmentId === null && site.requestsUsed === 0 && decimal(site.actualCostUsd) === 0 && jsonObject(site.result).blocker === "site_callback_failed");
}
function isUnique(error: unknown) { return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" || Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002"); }
function stableHash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function objectOf(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
/** A stored successor matches a request only with the identical request binding (the same prior, ordinal, reason and
 * actor) for the same one site. The approval scope recorded at creation is not compared: the successor's own observation
 * may move it. */
function assertSameReobservation(successor: { filters: unknown; approvedSiteIds: unknown }, binding: Record<string, unknown>, siteId: string) {
  const stored = objectOf(objectOf(successor.filters).reobservation);
  const keys = ["schemaVersion", "supersedesBatchId", "ordinal", "reasonSha256", "actorId"];
  if (keys.some((key) => stableSerialize(stored[key] ?? null) !== stableSerialize(binding[key] ?? null))) throw new ConflictException("factory_reobservation_conflict");
  if (stableSerialize(successor.approvedSiteIds ?? null) !== stableSerialize([siteId])) throw new ConflictException("factory_reobservation_conflict");
}
/** The named prior is exactly the batch the recomputed request would replay under AI_ADAPTER_CANDIDATE_PROMPT_VERSION (v13)
 * or AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION (served v14; older v1..v12 priors stay refused): operator-owned, HTTP-only, STOPPED and settled,
 * never itself a successor, with the matching recomputed plan + approvalHash and this one site, every site settled. */
function reobservationPriorEligible(prior: {
  id: string; approvalHash: string | null; type: string; projectRunId: string | null; status: string; stopRequestedAt: Date | null; finishedAt: Date | null; filters: unknown; approvedSiteIds: unknown;
  sites: Array<{ siteId: string; status: string }>;
} | null, supersedesBatchId: string, scope: {
  originalApprovalHash: string; candidatePlan: SiteLaboratoryCandidatePlan; source: string; selectionPreviewHash: string;
  approvedDomains: string[]; maxHttpRequests: number; maxBatchUsd: number; concurrency: number;
}, siteId: string) {
  if (!prior || prior.id !== supersedesBatchId || prior.type !== "HTTP_ENRICHMENT_ONLY" || prior.projectRunId !== null || prior.status !== "stopped" || !prior.stopRequestedAt || !prior.finishedAt) return false;
  const filters = objectOf(prior.filters);
  if (filters.reobservation !== undefined) return false;
  const priorPromptVersion = objectOf(filters.candidatePlan).candidatePipelineVersion;
  if (priorPromptVersion !== AI_ADAPTER_CANDIDATE_PROMPT_VERSION && priorPromptVersion !== AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION) return false;
  const expectedPlan = priorPromptVersion === scope.candidatePlan.candidatePipelineVersion
    ? scope.candidatePlan
    : createSiteLaboratoryCandidatePlan({
        researchPreviewHash: scope.candidatePlan.researchPreviewHash,
        materializerVersion: scope.candidatePlan.materializerVersion,
        candidatePipelineVersion: priorPromptVersion,
        siteIds: scope.candidatePlan.siteIds,
        maxAttemptsPerSite: scope.candidatePlan.maxAttemptsPerSite,
        maxAiCalls: scope.candidatePlan.maxAiCalls,
        maxAiUsd: scope.candidatePlan.maxAiUsd,
      });
  const expectedApprovalHash = priorPromptVersion === scope.candidatePlan.candidatePipelineVersion
    ? scope.originalApprovalHash
    : stableHash({
        type: "HTTP_ENRICHMENT_ONLY", source: scope.source, selectionPreviewHash: scope.selectionPreviewHash,
        candidatePlan: expectedPlan, sites: scope.approvedDomains, maxHttpRequests: scope.maxHttpRequests,
        maxBatchUsd: scope.maxBatchUsd, concurrency: scope.concurrency, timeout: 8_000, retries: 1,
      });
  if (prior.approvalHash !== expectedApprovalHash || stableSerialize(filters.candidatePlan ?? null) !== stableSerialize(expectedPlan)) return false;
  if (stableSerialize(prior.approvedSiteIds) !== stableSerialize([siteId]) || prior.sites.length !== 1 || prior.sites[0]!.siteId !== siteId) return false;
  return prior.sites.every((site) => site.status !== "approved" && site.status !== "running");
}
/** No write of the prior's own (stop, site start or finish, batch event, cost event) within REOBSERVATION_PRIOR_QUIET_MS:
 * a request still in flight when the STOP landed has settled or is reported as hung, never raced. */
function reobservationPriorQuiet(prior: {
  stopRequestedAt: Date | null; finishedAt: Date | null; sites: Array<{ startedAt?: Date | null; finishedAt?: Date | null }>;
  events?: Array<{ createdAt: Date }>; costEvents?: Array<{ occurredAt: Date }>;
}, now: Date) {
  const times = [prior.stopRequestedAt, prior.finishedAt, ...prior.sites.flatMap((site) => [site.startedAt, site.finishedAt]),
    ...(prior.events ?? []).map((event) => event.createdAt), ...(prior.costEvents ?? []).map((event) => event.occurredAt)]
    .filter((value): value is Date => Boolean(value)).map((value) => new Date(value).getTime());
  return times.length > 0 && times.every(Number.isFinite) && now.getTime() - Math.max(...times) >= REOBSERVATION_PRIOR_QUIET_MS;
}
function isTransient(reason: string | null | undefined) { return ["timeout", "dns_error", "tls_error", "connection_error", "unknown_error"].includes(reason ?? ""); }
function jsonArray(value: Prisma.JsonValue | null | undefined) { return Array.isArray(value) ? value : []; }
function jsonObject(value: Prisma.JsonValue | null | undefined) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function jsonNumber(value: Prisma.JsonValue | null | undefined, key: string, fallback: number) { const raw = jsonObject(value)[key]; return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback; }
function riskReview(row: FactoryRow, view: ReturnType<PlatformAdapterFactoryService["view"]>): FactoryRiskReview {
  const hasPlacementEvidence = row.anonymousEnrichments.some((item) => {
    const entrypoints = jsonObject(item.observedEntrypoints);
    return ["placement", "profile", "public"].some((key) => key in entrypoints) || jsonArray(item.forms).length > 0 || jsonArray(item.observedTargets).length >= 2;
  }) || row.browserObservations.some((item) => jsonArray(item.semanticTargets).length >= 2);
  const ecosystem = /(?:2gis|sketchup|4shared|500px|8tracks|about\.me|academia|box\.com|accountingweb)/i.test(row.domain); const accountOnly = /^account\./i.test(row.domain); const complexSpa = /(?:spa-fixture\.example|pr-cy)/i.test(row.domain); const hardGate = row.requiresCaptcha || row.anonymousEnrichments.some((item) => UNSUPPORTED_CAPTCHA.test(JSON.stringify(item.captchaMarkers)));
  const reasons: string[] = []; if (!row.automationAllowed) reasons.push("policy_unknown"); if (ecosystem) reasons.push("large_account_ecosystem_or_bot_protection_likely"); if (accountOnly) reasons.push("account_only_subdomain"); if (complexSpa) reasons.push("complex_or_dynamic_surface_likely"); if (hardGate) reasons.push("hard_gate_from_structured_observation"); if (!hasPlacementEvidence) reasons.push("placement_surface_not_observed");
  const riskScore = reasons.length * 25 + (ecosystem ? 20 : 0) + (complexSpa ? 15 : 0); const keep = row.automationAllowed && hasPlacementEvidence && !ecosystem && !accountOnly && !complexSpa && !hardGate;
  return { siteId: row.id, domain: row.domain, publicHttpReachability: row.anonymousEnrichments.length ? "prior_observation" : "unknown", automationPolicy: row.automationAllowed ? "approved" : "unknown", likelyAuthKind: view.fingerprint?.authKind ?? "unknown", oauthSsoLikelihood: ecosystem ? "high" : "low", phoneOr2faLikelihood: hardGate ? "high" : "low", captchaStatus: row.requiresCaptcha ? "known_or_likely" : "none_observed", placementSurfaceConfidence: hasPlacementEvidence ? "high" : "low", familyPotential: view.familyPotential, expectedEvidenceQuality: hasPlacementEvidence ? "high" : "low", riskScore, keep, reasons: reasons.length ? reasons : ["structured_observation_and_policy_evidence"] };
}
function enrichmentResult(enrichment: { blockedReason: string | null; captchaMarkers: Prisma.JsonValue; evidenceCount: number; observedEntrypoints: Prisma.JsonValue; forms: Prisma.JsonValue; observedTargets: Prisma.JsonValue; policyUncertain: boolean; pagesAttempted: number; pagesSucceeded: number; requestCount: number; durationMs: number }, minEvidence: number) {
  const entrypoints = Object.keys(jsonObject(enrichment.observedEntrypoints)).length; const forms = jsonArray(enrichment.forms).length; const targets = jsonArray(enrichment.observedTargets).length; const captcha = jsonArray(enrichment.captchaMarkers).length > 0; const quality = Math.min(1, (enrichment.evidenceCount / 10) * .5 + (entrypoints ? .2 : 0) + (forms || targets >= 2 ? .3 : 0));
  const transient = isTransient(enrichment.blockedReason); const status = transient ? "transient_failure" : enrichment.evidenceCount ? "enrichment_useful" : "enrichment_insufficient";
  return { status: status as "enrichment_useful" | "enrichment_insufficient" | "human_required" | "rejected" | "transient_failure", pagesAttempted: enrichment.pagesAttempted, pagesSucceeded: enrichment.pagesSucceeded, requestCount: enrichment.requestCount, evidenceCount: enrichment.evidenceCount, observedEntrypoints: entrypoints, formCount: forms, semanticTargets: targets, captchaMarkers: captcha, policyUncertain: enrichment.policyUncertain, blocker: enrichment.blockedReason, evidenceQuality: quality, usefulForAiDraft: status === "enrichment_useful" && enrichment.evidenceCount >= minEvidence && quality >= .7 && entrypoints > 0 && (forms > 0 || targets >= 2) };
}
function aiEligible(value: Prisma.JsonValue | null | undefined) { return jsonObject(value).usefulForAiDraft === true; }
function redactBatchResult(value: Record<string, unknown>) { const { observedEntrypoints, ...safe } = value; return { ...safe, observedEntrypointCount: typeof observedEntrypoints === "number" ? observedEntrypoints : 0 }; }
async function mapConcurrent<T>(values: T[], concurrency: number, run: (value: T) => Promise<void>) { let next = 0; await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => { while (next < values.length) { const current = values[next++]; if (current) await run(current); } })); }
