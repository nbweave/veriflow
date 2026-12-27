import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { DomainJourneyStatus } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { AdapterResolverService, type ConveyorExecutionRoute } from "./platform-resolver";
import { SiteLaboratoryService } from "./site-laboratory.service";
import { PlatformConveyorService } from "./platform-conveyor.service";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { activeSitePermissionWhere, sitePermissionEvidenceFailure } from "../sites/cms-permission-gate";
import { domainBatchAccountAuthorityRefusal, PROJECT_ACCOUNT_CAPABILITY_INCLUDE, projectRouteExistingAccount, resolveProjectAccountCapability, unresolvedSubmittedRegistrationCount } from "../projects/project-account-capability";
import { PROJECT_CANARY_MAX_BUDGET_USD, readProjectRunBudget } from "../projects/project-budget";
import { forecastProjectRouteCost, parseProjectRouteCostForecast } from "./platform-provider-cost";
import { parseDomainBatchPlan } from "../projects/project-domain-batch";
import type { DomainBatchRow } from "@veriflow/shared";
import { needsProjectLoginEvidence, recoverProjectLoginEvidence } from "../projects/project-login-evidence";

export type DomainJourneyDecision = Readonly<{
  status: DomainJourneyStatus;
  reason: string;
  route: ConveyorExecutionRoute | null;
  candidateId: string | null;
}>;

export type DomainJourneyAttempt = Readonly<{
  verifiedPublic: boolean;
  platformRunId: string | null;
  outcome: string | null;
  status: string;
  blockerCode: string | null;
}>;

export function placementAttemptScopeForJourney(input: { projectId: string; siteId: string; projectRunId?: string; targetLinkId?: string }) {
  return {
    siteId: input.siteId,
    conveyor: input.projectRunId
      ? { projectRunId: input.projectRunId, ...(input.targetLinkId ? { targetLinkId: input.targetLinkId } : {}) }
      : { projectRun: { projectId: input.projectId }, ...(input.targetLinkId ? { targetLinkId: input.targetLinkId } : {}) },
  };
}

export function failureCodeForJourneyDecision(status: DomainJourneyStatus, reason: string, priorFailureCode: string | null) {
  if (status === DomainJourneyStatus.STOPPED || status === DomainJourneyStatus.DISCOVERY_REQUIRED) return reason;
  if (status === DomainJourneyStatus.RESEARCH_QUEUED) return priorFailureCode;
  return null;
}

/**
 * The single seam between a project's domain and the existing executors.
 * It persists only the latest proven stage; callers do not need to understand
 * Site Laboratory, AI candidates, adapters, or the conveyor's route shapes.
 */
@Injectable()
export class DomainJourneyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DomainJourneyService.name);
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshInFlight: Promise<number> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: AdapterResolverService,
    private readonly laboratory: SiteLaboratoryService,
    private readonly conveyors: PlatformConveyorService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const refresh = () => void this.refreshPending().catch((error) => this.logger.warn(`Domain journey refresh failed: ${error instanceof Error ? error.message : "unknown"}`));
    refresh();
    this.refreshTimer = setInterval(refresh, 15_000);
    this.refreshTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  async advance(input: { projectId: string; targetLinkId: string; siteId: string; domain: string; runId?: string; actorId?: string; existingAccountReady?: boolean }) {
    const existing = await this.prisma.domainJourney.findUnique({
      where: { projectId_targetLinkId_siteId: { projectId: input.projectId, targetLinkId: input.targetLinkId, siteId: input.siteId } },
    });
    const projectRunId = input.runId ?? existing?.runId ?? undefined;
    let researchBudgetUsd = PROJECT_CANARY_MAX_BUDGET_USD;
    let batchRow: DomainBatchRow | undefined;
    let batchPreparing = false;
    let executionReserveUsd = PROJECT_CANARY_MAX_BUDGET_USD;
    if (projectRunId) {
      const run = await this.prisma.projectRun.findUnique({ where: { id: projectRunId }, select: { projectId: true, status: true, budgetMaxUsd: true, domainPlan: true, executionAdmittedAt: true, project: { select: { status: true, maxBudgetUsd: true } } } });
      if (!run || run.projectId !== input.projectId || !["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) {
        if (existing && existing.runId === projectRunId && existing.status !== "VERIFIED_PUBLIC" && run && run.projectId === input.projectId
          && run.status !== "paused" && run.project.status !== "paused") {
          const attempt = await this.prisma.placementConveyorAttempt.findFirst({
            where: placementAttemptScopeForJourney({ projectId: input.projectId, siteId: input.siteId, projectRunId, targetLinkId: input.targetLinkId }),
            orderBy: { createdAt: "desc" }, select: { verifiedPublic: true, blockerCode: true },
          });
          const journey = await this.prisma.domainJourney.update({ where: { id: existing.id }, data: {
            status: attempt?.verifiedPublic ? "VERIFIED_PUBLIC" : "STOPPED",
            failureCode: attempt?.verifiedPublic ? null : attempt?.blockerCode ?? `DOMAIN_JOURNEY_PROJECT_${run.status.toUpperCase()}`,
          } });
          return Object.freeze({ journey, status: journey.status, reason: "DOMAIN_JOURNEY_PROJECT_NOT_EXECUTABLE", route: null, candidateId: existing.candidateId });
        }
        return Object.freeze({ journey: existing, status: existing?.status ?? DomainJourneyStatus.STOPPED, reason: "DOMAIN_JOURNEY_PROJECT_NOT_EXECUTABLE", route: null, candidateId: existing?.candidateId ?? null });
      }
      researchBudgetUsd = Number(run.project.maxBudgetUsd);
      const plan = parseDomainBatchPlan(run.domainPlan);
      if (run.domainPlan && !plan) throw new Error("DOMAIN_BATCH_PLAN_INVALID");
      if (plan) {
        batchRow = plan.rows.find((row) => row.siteId === input.siteId && row.targetLinkId === input.targetLinkId && row.domain === input.domain);
        if (!batchRow || plan.projectId !== input.projectId) throw new Error("DOMAIN_BATCH_BINDING_INVALID");
        batchPreparing = true;
        const materialized = await this.prisma.placementConveyor.findMany({ where: { projectRunId }, select: { projectRunSlot: true } });
        const reservedSlots = new Set(materialized.map((conveyor) => conveyor.projectRunSlot));
        // The run budget already deducts materialized conveyors. Reserve only
        // slots still waiting for a route, avoiding double reservation when
        // research and placement run concurrently.
        executionReserveUsd = plan.rows.filter((row) => !reservedSlots.has(row.slot)).reduce((sum, row) => sum + row.executionMaxUsd, 0);
      }
    }
    let accountSite = await this.prisma.site.findUnique({ where: { id: input.siteId }, include: PROJECT_ACCOUNT_CAPABILITY_INCLUDE });
    if (!accountSite) throw new Error("DOMAIN_JOURNEY_SITE_NOT_FOUND");
    if (projectRunId && await recoverProjectLoginEvidence(this.prisma, accountSite)) {
      accountSite = await this.prisma.site.findUniqueOrThrow({ where: { id: input.siteId }, include: PROJECT_ACCOUNT_CAPABILITY_INCLUDE });
    }
    const accountCapability = resolveProjectAccountCapability(accountSite);
    const [attempt, route] = await Promise.all([
      this.prisma.placementConveyorAttempt.findFirst({
        where: placementAttemptScopeForJourney({ projectId: input.projectId, siteId: input.siteId, projectRunId, targetLinkId: input.targetLinkId }),
        orderBy: { createdAt: "desc" },
        select: { verifiedPublic: true, platformRunId: true, outcome: true, status: true, blockerCode: true },
      }),
      this.resolver.resolveConveyorRoute({
        domain: input.domain,
        siteId: input.siteId,
        entityId: input.targetLinkId,
        automationAllowed: accountSite.automationAllowed,
        humanGates: [],
        existingAccountReady: accountCapability.state === "existing",
        existingCredentialAccessKind: accountCapability.state === "existing" ? accountCapability.account.credentialAccessKind : undefined,
      }),
    ]);
    const resolvedDecision = needsProjectLoginEvidence(accountSite) && route.accountRouteKind !== "ACCOUNTLESS" && !attempt
      ? { status: DomainJourneyStatus.DISCOVERY_REQUIRED, reason: "DOMAIN_JOURNEY_LOGIN_EVIDENCE_REQUIRED", route, candidateId: null }
      : decideDomainJourney({ attempt, route });
    const researchTerminalReason = existing?.status === DomainJourneyStatus.RESEARCH_QUEUED && resolvedDecision.status === DomainJourneyStatus.DISCOVERY_REQUIRED
      ? await this.completedResearchReason(existing.failureCode)
      : null;
    const resolved = reconcileDomainJourneyDecision({
      persistedStatus: existing?.status ?? null,
      persistedCandidateId: existing?.candidateId ?? null,
      attempt,
      resolvedDecision,
      researchTerminalReason,
    });
    const decision: DomainJourneyDecision = batchPreparing && !attempt && ["CANDIDATE_READY", "EXECUTION_QUEUED"].includes(resolved.status)
      ? { ...resolved, status: DomainJourneyStatus.CANDIDATE_READY } : resolved;
    let journey = await this.prisma.domainJourney.upsert({
      where: { projectId_targetLinkId_siteId: { projectId: input.projectId, targetLinkId: input.targetLinkId, siteId: input.siteId } },
      create: {
        projectId: input.projectId,
        targetLinkId: input.targetLinkId,
        siteId: input.siteId,
        status: decision.status,
        candidateId: decision.candidateId,
        // DomainJourney.runId is ProjectRun.id. PlatformRun.id belongs to an
        // individual executor attempt and must never be used to reschedule a
        // project conveyor.
        runId: input.runId ?? existing?.runId ?? null,
        failureCode: failureCodeForJourneyDecision(decision.status, decision.reason, null),
      },
      update: {
        status: decision.status,
        candidateId: decision.candidateId,
        runId: input.runId ?? existing?.runId ?? null,
        failureCode: failureCodeForJourneyDecision(decision.status, decision.reason, existing?.failureCode ?? null),
      },
    });
    if (decision.status === "DISCOVERY_REQUIRED" && existing?.status !== "RESEARCH_QUEUED") {
      let batchId: string;
      try {
        if (!projectRunId) throw new Error("DOMAIN_JOURNEY_PROJECT_RUN_REQUIRED");
        if (batchRow && batchRow.researchMaxUsd <= 0) throw new Error("DOMAIN_BATCH_PREPARED_ROUTE_CHANGED");
        batchId = await this.queueResearch(input.siteId, input.actorId, researchBudgetUsd, { projectId: input.projectId, projectRunId }, batchRow?.researchMaxUsd, executionReserveUsd);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 240) : "DOMAIN_JOURNEY_RESEARCH_FAILED";
        journey = await this.prisma.domainJourney.update({ where: { id: journey.id }, data: { status: "STOPPED", failureCode: reason } });
        return Object.freeze({ journey, status: DomainJourneyStatus.STOPPED, reason, route, candidateId: null });
      }
      journey = await this.prisma.domainJourney.update({
        where: { id: journey.id },
        data: { status: "RESEARCH_QUEUED", failureCode: `research_batch:${batchId}` },
      });
      return Object.freeze({ journey, status: DomainJourneyStatus.RESEARCH_QUEUED, reason: "research_queued", route, candidateId: null });
    }
    if (!batchPreparing && (decision.status === "CANDIDATE_READY" || decision.status === "EXECUTION_QUEUED")) {
      const submitted = await this.submitReadyJourney(journey.id, route).catch(async (error) => {
        const reason = error instanceof Error ? error.message.slice(0, 240) : "DOMAIN_JOURNEY_CONTINUATION_FAILED";
        this.logger.warn(`Domain journey ${journey.id} continuation deferred: ${reason}`);
        journey = await this.prisma.domainJourney.update({ where: { id: journey.id }, data: { failureCode: reason, ...(["DOMAIN_JOURNEY_PERMISSION_REQUIRED", "DOMAIN_JOURNEY_SITE_NOT_ELIGIBLE"].includes(reason) ? { status: "STOPPED" as const } : {}) } });
        return null;
      });
      if (submitted) journey = await this.prisma.domainJourney.findUniqueOrThrow({ where: { id: journey.id } });
    }
    return Object.freeze({ ...decision, journey, status: journey.status });
  }

  /** Replays durable state only. A restart does not invent another project or
   * repeat research: it either observes a new candidate or continues it. */
  refreshPending() {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.refreshPendingOnce().finally(() => { this.refreshInFlight = null; });
    return this.refreshInFlight;
  }

  private async refreshPendingOnce() {
    const journeys = await this.prisma.domainJourney.findMany({
      where: { status: { in: ["DISCOVERY_REQUIRED", "RESEARCH_QUEUED", "CANDIDATE_READY", "EXECUTION_QUEUED"] } },
      orderBy: { updatedAt: "asc" },
      take: 100,
    });
    for (let offset = 0; offset < journeys.length; offset += 10) {
      await Promise.all(journeys.slice(offset, offset + 10).map(async (journey) => {
        const site = await this.prisma.site.findUnique({ where: { id: journey.siteId }, select: { domain: true } });
        if (!site) return;
        await this.advance({
          projectId: journey.projectId,
          targetLinkId: journey.targetLinkId,
          siteId: journey.siteId,
          domain: site.domain,
          runId: journey.runId ?? undefined,
        }).catch((error) => this.logger.warn(`Domain journey ${journey.id} deferred: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`));
      }));
    }
    return journeys.length;
  }

  private async queueResearch(siteId: string, actorId?: string, maxResearchUsd = PROJECT_CANARY_MAX_BUDGET_USD, ownership?: { projectId: string; projectRunId: string }, perSiteResearchUsd?: number, executionReserveUsd = PROJECT_CANARY_MAX_BUDGET_USD) {
    if (!ownership) throw new Error("DOMAIN_JOURNEY_PROJECT_RUN_REQUIRED");
    // A process may die after the batch commits but before its id reaches the
    // journey. Reuse that receipt, including terminal receipts, on recovery.
    const prior = await this.prisma.adapterFactoryBatch.findFirst({
      where: { projectRunId: ownership.projectRunId, type: "HTTP_ENRICHMENT_ONLY", sites: { some: { siteId } } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (prior) return prior.id;
    if (!Number.isFinite(maxResearchUsd) || maxResearchUsd <= 0) throw new Error("DOMAIN_JOURNEY_RESEARCH_BUDGET_UNAVAILABLE");
    const budget = await readProjectRunBudget(this.prisma, { ...ownership, maximumUsd: maxResearchUsd });
    const availableResearchUsd = Math.min(perSiteResearchUsd ?? Infinity, Number((budget.remainingUsd - executionReserveUsd).toFixed(6)));
    const operator = actorId
      ? await this.prisma.user.findUnique({ where: { id: actorId }, select: { id: true, email: true, role: true } })
      : null;
    let maxAiAttemptsPerSite: 1 | 2 = 2;
    let preview = await this.laboratory.preview({ kind: "PREPARE_ADAPTER", siteIds: [siteId], concurrency: 1, maxAiAttemptsPerSite }) as Awaited<ReturnType<SiteLaboratoryService["preview"]>> & { candidatePlan: unknown };
    if (preview.limits.maxBatchUsd > availableResearchUsd) {
      maxAiAttemptsPerSite = 1;
      preview = await this.laboratory.preview({ kind: "PREPARE_ADAPTER", siteIds: [siteId], concurrency: 1, maxAiAttemptsPerSite }) as typeof preview;
    }
    if (!Number.isFinite(preview.limits.maxBatchUsd) || preview.limits.maxBatchUsd > availableResearchUsd) throw new Error("DOMAIN_JOURNEY_RESEARCH_BUDGET_EXHAUSTED");
    if (!preview.admitted || !preview.candidatePlan) throw new Error(`DOMAIN_JOURNEY_RESEARCH_UNAVAILABLE:${preview.excluded[0]?.reasonCode ?? "not_admitted"}`);
    const created = await this.laboratory.start({
      kind: "PREPARE_ADAPTER",
      siteIds: [siteId],
      concurrency: 1,
      maxBatchUsd: preview.limits.maxBatchUsd,
      previewHash: preview.previewHash,
      maxAiAttemptsPerSite,
    }, operator ? { sub: operator.id, email: operator.email, role: operator.role } : undefined, ownership);
    return created.id;
  }

  private async completedResearchReason(failureCode: string | null) {
    const batchId = failureCode?.match(/^research_batch:([A-Za-z0-9_-]+)$/)?.[1];
    if (!batchId) return null;
    const batch = await this.prisma.adapterFactoryBatch.findUnique({
      where: { id: batchId },
      select: {
        status: true,
        events: {
          where: { eventType: { in: ["candidate_preparation_site_failed", "candidate_preparation_site_completed"] } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { payload: true },
        },
      },
    });
    if (!batch) return "DOMAIN_RESEARCH_BATCH_MISSING";
    if (!["completed", "stopped"].includes(batch.status)) return null;
    const payload = batch.events[0]?.payload;
    const blocker = payload && typeof payload === "object" && !Array.isArray(payload) && typeof (payload as Record<string, unknown>).blocker === "string"
      ? (payload as Record<string, string>).blocker
      : null;
    return blocker ? `DOMAIN_RESEARCH_TERMINAL:${blocker}` : `DOMAIN_RESEARCH_TERMINAL:${batch.status}:NO_COMPATIBLE_ROUTE`;
  }

  private async submitReadyJourney(journeyId: string, route: ConveyorExecutionRoute) {
    const journey = await this.prisma.domainJourney.findUnique({
      where: { id: journeyId },
    });
    if (!journey || journey.status === "VERIFIED_PUBLIC" || !journey.runId) return null;
    const run = await this.prisma.projectRun.findUnique({
      where: { id: journey.runId },
      select: { projectId: true, status: true, budgetMaxUsd: true, domainPlan: true, executionAdmittedAt: true, project: { select: { status: true } } },
    });
    if (!run || run.projectId !== journey.projectId || !["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) return null;
    const plan = parseDomainBatchPlan(run.domainPlan);
    if (run.domainPlan && !plan) throw new Error("DOMAIN_BATCH_PLAN_INVALID");
    const batchRow = plan?.rows.find((row) => row.siteId === journey.siteId && row.targetLinkId === journey.targetLinkId);
    if (plan && !batchRow) throw new Error("DOMAIN_BATCH_BINDING_INVALID");
    const deferAdmission = Boolean(plan);
    const site = await this.prisma.site.findUnique({
      where: { id: journey.siteId },
      include: { ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE, permissionEvidence: { where: activeSitePermissionWhere(), select: { id: true, siteId: true, scope: true, revokedAt: true, validUntil: true } } },
    });
    if (!site || !["candidate", "active"].includes(site.status) || !site.automationAllowed || site.disabledUntil && site.disabledUntil > new Date()) throw new Error("DOMAIN_JOURNEY_SITE_NOT_ELIGIBLE");
    if (!site.permissionEvidence.some((evidence) => sitePermissionEvidenceFailure(evidence, site.id) === null)) throw new Error("DOMAIN_JOURNEY_PERMISSION_REQUIRED");
    // Recover the existing durable conveyor before recalculating a forecast or
    // submitting an intent. A tariff or adapter change must not create a second
    // placement after a crash between materialization, admission and delivery.
    const existingConveyors = await this.prisma.placementConveyor.findMany({
      where: { projectRunId: journey.runId },
      select: { id: true, targetLinkId: true, status: true, attempts: { select: { siteId: true } } },
    });
    const existingConveyor = existingConveyors.find((item) => item.targetLinkId === journey.targetLinkId && item.attempts.some((attempt) => attempt.siteId === journey.siteId));
    if (existingConveyor) {
      if (deferAdmission) return existingConveyor;
      if (existingConveyor.status === "ADMISSION_PENDING") {
        await this.conveyors.admitPreparedProjectRun(journey.runId, existingConveyors.map((item) => item.id));
      }
      await this.prisma.domainJourney.update({ where: { id: journey.id }, data: { status: "EXECUTION_QUEUED", failureCode: null } });
      await this.conveyors.scheduleProjectRun(journey.runId);
      return existingConveyor;
    }
    if (batchRow?.route === "PREPARED" && route.adapterVersionId !== batchRow.routeRef
      || batchRow?.route === "CANDIDATE" && route.candidateHash !== batchRow.routeRef) throw new Error("DOMAIN_BATCH_PREPARED_ROUTE_CHANGED");
    if (!isCandidateRoute(route) && !isKnownRoute(route)) throw new Error("DOMAIN_JOURNEY_EXECUTION_ROUTE_UNAVAILABLE");
    const [project, targetLink] = await Promise.all([
      this.prisma.project.findUnique({ where: { id: journey.projectId }, select: { id: true, maxBudgetUsd: true } }),
      this.prisma.targetLink.findUnique({ where: { id: journey.targetLinkId }, select: { id: true } }),
    ]);
    if (!project || !site || !targetLink) throw new Error("DOMAIN_JOURNEY_BINDING_NOT_FOUND");
    const capability = resolveProjectAccountCapability(site);
    // The frozen row is the operator's authority. Its previewed account
    // capability must still hold; neither a changed account nor an unresolved
    // submitted predecessor may become registration authority here.
    const frozenAccountRefusal = batchRow ? domainBatchAccountAuthorityRefusal(batchRow, site, capability, route.accountRouteKind) : null;
    if (frozenAccountRefusal) throw new Error(frozenAccountRefusal);
    // Without a frozen row (journeyDomain start, site-pool continuation) the
    // same rule holds: an unresolved predecessor never becomes registration 1.
    if (!batchRow && route.accountRouteKind === "FRESH_REGISTRATION" && unresolvedSubmittedRegistrationCount(site) > 0) {
      throw new Error("DOMAIN_JOURNEY_ACCOUNT_PREDECESSOR_UNRESOLVED");
    }
    if (route.accountRouteKind !== "ACCOUNTLESS" && (capability.state === "blocked" || (route.accountRouteKind === "EXISTING_CREDENTIAL") !== (capability.state === "existing"))) {
      throw new Error("DOMAIN_JOURNEY_ACCOUNT_ROUTE_CHANGED");
    }
    const existingAccount = route.accountRouteKind === "EXISTING_CREDENTIAL" && capability.state === "existing"
      ? projectRouteExistingAccount(route, capability.account) : null;
    const proxyPools = site.requiresProxy ? (await this.prisma.proxyEndpoint.findMany({
      where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
      select: { pool: { select: { id: true, provider: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } },
      orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
      take: 1,
    })).flatMap((endpoint) => endpoint.pool ? [endpoint.pool] : []) : [];
    const maxCaptchaSolves = plan?.input.maxCaptchaSolves ?? maxCaptchaSolvesForJourneyRoute(site, route);
    let forecast = forecastProjectRouteCost({
      executorKind: route.semanticExecutorKind ?? "SEMANTIC_BROWSER",
      accountRouteKind: route.accountRouteKind,
      mailboxRequired: route.accountRouteKind === "FRESH_REGISTRATION" ? route.mailboxRequired ?? null : false,
      requiresProxy: site.requiresProxy,
      proxyPools,
      maxCaptchaSolves,
      captchaProvider: this.config.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase() || null,
    }, this.config);
    if (forecast.status !== "READY" || forecast.safeMaximumUsd === null) throw new Error(`DOMAIN_JOURNEY_ROUTE_COST:${forecast.blockers[0] ?? "unavailable"}`);
    const budget = await readProjectRunBudget(this.prisma, { projectId: journey.projectId, projectRunId: journey.runId, maximumUsd: Number(project.maxBudgetUsd) });
    const routeBudgetUsd = Math.min(budget.remainingUsd, Number(project.maxBudgetUsd), Number(run.budgetMaxUsd), batchRow?.executionMaxUsd ?? PROJECT_CANARY_MAX_BUDGET_USD);
    if (!Number.isFinite(routeBudgetUsd) || routeBudgetUsd < .01 || forecast.safeMaximumUsd > routeBudgetUsd) throw new Error("DOMAIN_JOURNEY_ROUTE_COST:PROJECT_BUDGET_EXHAUSTED");
    // The candidate executes AI planning; the base provider forecast describes
    // deterministic replay. Reserve only the unused part of this run's bounded
    // envelope, retaining the separately priced browser/proxy/CAPTCHA costs.
    if (isCandidateRoute(route)) {
      const aiMaximumUsd = Number((routeBudgetUsd - forecast.safeMaximumUsd).toFixed(6));
      if (aiMaximumUsd <= 0) throw new Error("DOMAIN_JOURNEY_ROUTE_COST:AI_BUDGET_EXHAUSTED");
      forecast = parseProjectRouteCostForecast({
        ...forecast,
        expectedUsd: Number((forecast.expectedUsd + aiMaximumUsd).toFixed(6)),
        safeMaximumUsd: routeBudgetUsd,
        quotes: forecast.quotes.map((quote) => quote.category !== "ai" ? quote : {
          ...quote, provider: "bounded-adaptive-agent", sku: "candidate-ai-planning", tariffVersion: "project-candidate-budget-v1",
          basis: "authorized_project_run_ceiling", state: "KNOWN", expectedUsd: aiMaximumUsd, safeMaximumUsd: aiMaximumUsd,
        }),
      })!;
      if (!forecast) throw new Error("DOMAIN_JOURNEY_ROUTE_COST:AI_FORECAST_INVALID");
    }
    const maxUsd = Math.max(.01, forecast.safeMaximumUsd!);
    const conveyor = await this.conveyors.submitProject({
      domains: [site.domain],
      targetLinkId: targetLink.id,
      executionScope: "FULL_FLOW",
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: maxUsd,
      globalAiBudgetUsd: maxUsd,
      maxCaptchaSolves,
      ...(existingAccount ? { existingAccounts: [existingAccount] } : {}),
      routeFence: isKnownRoute(route) ? {
        requiredRoute: "KNOWN",
        requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterVersionId: route.adapterVersionId,
        accountRouteKind: route.accountRouteKind,
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      } : {
        requiredRoute: "UNKNOWN",
        requiredReasonCode: "VNEXT_CANDIDATE_READY",
        candidateId: route.candidateId,
        candidateRef: route.candidateRef,
        candidateHash: route.candidateHash,
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, `domain-journey:${journey.id}:run:${journey.runId}`, undefined, { projectRunId: journey.runId, slot: batchRow?.slot ?? 0 }, forecast);
    if (deferAdmission) return conveyor;
    await this.prisma.$transaction([
      this.prisma.domainJourney.update({ where: { id: journey.id }, data: { status: "EXECUTION_QUEUED", candidateId: route.candidateId ?? null, failureCode: null } }),
      this.prisma.projectRun.updateMany({ where: { id: journey.runId, status: { in: ["insufficient_sites", "planning"] } }, data: { status: "queued" } }),
      this.prisma.project.updateMany({ where: { id: journey.projectId, status: { in: ["insufficient_sites", "planning"] } }, data: { status: "queued" } }),
    ]);
    await this.conveyors.admitPreparedProjectRun(journey.runId, [conveyor.id]);
    await this.conveyors.scheduleProjectRun(journey.runId);
    return conveyor;
  }

  async prepareBatchJourney(journeyId: string) {
    const journey = await this.prisma.domainJourney.findUnique({ where: { id: journeyId } });
    if (!journey || journey.status !== "CANDIDATE_READY" || !journey.runId) return null;
    const site = await this.prisma.site.findUnique({ where: { id: journey.siteId }, include: PROJECT_ACCOUNT_CAPABILITY_INCLUDE });
    if (!site) throw new Error("DOMAIN_JOURNEY_SITE_NOT_FOUND");
    const account = resolveProjectAccountCapability(site);
    const route = await this.resolver.resolveConveyorRoute({ domain: site.domain, siteId: site.id, entityId: journey.targetLinkId,
      automationAllowed: site.automationAllowed, humanGates: [], existingAccountReady: account.state === "existing",
      existingCredentialAccessKind: account.state === "existing" ? account.account.credentialAccessKind : undefined });
    return this.submitReadyJourney(journeyId, route);
  }
}

function maxCaptchaSolvesForJourneyRoute(
  site: { requiresCaptcha?: boolean },
  route: ConveyorExecutionRoute,
) {
  if (site.requiresCaptcha) return 1;
  return route.route === "UNKNOWN"
    && route.reasonCode === "VNEXT_CANDIDATE_READY"
    && route.accountRouteKind === "FRESH_REGISTRATION"
    && (route.semanticExecutorKind ?? "SEMANTIC_BROWSER") === "SEMANTIC_BROWSER"
    ? 1
    : 0;
}

function isKnownRoute(route: ConveyorExecutionRoute): route is ConveyorExecutionRoute & {
  route: "KNOWN"; reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY"; adapterVersionId: string;
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
} {
  return route.route === "KNOWN" && route.reasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
    && typeof route.adapterVersionId === "string" && route.adapterVersionId.length > 0
    && ["ACCOUNTLESS", "EXISTING_CREDENTIAL", "FRESH_REGISTRATION"].includes(route.accountRouteKind ?? "");
}

function isCandidateRoute(route: ConveyorExecutionRoute): route is ConveyorExecutionRoute & {
  route: "UNKNOWN"; reasonCode: "VNEXT_CANDIDATE_READY"; candidateId: string; candidateRef: string; candidateHash: string;
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
} {
  return route.route === "UNKNOWN" && route.reasonCode === "VNEXT_CANDIDATE_READY"
    && typeof route.candidateId === "string" && typeof route.candidateRef === "string" && typeof route.candidateHash === "string"
    && ["ACCOUNTLESS", "EXISTING_CREDENTIAL", "FRESH_REGISTRATION"].includes(route.accountRouteKind ?? "");
}

export function decideDomainJourney(input: {
  attempt: DomainJourneyAttempt | null;
  route: ConveyorExecutionRoute;
}): DomainJourneyDecision {
  if (input.attempt?.verifiedPublic) return { status: "VERIFIED_PUBLIC", reason: "verified_public", route: input.route, candidateId: null };
  if (isTerminalAttempt(input.attempt)) {
    return {
      status: "STOPPED",
      reason: terminalAttemptReason(input.attempt),
      route: input.route,
      candidateId: null,
    };
  }
  if (input.route.route === "KNOWN") return { status: "EXECUTION_QUEUED", reason: input.route.reasonCode, route: input.route, candidateId: null };
  if (input.route.reasonCode === "VNEXT_CANDIDATE_READY" && input.route.candidateId) {
    return { status: "CANDIDATE_READY", reason: input.route.reasonCode, route: input.route, candidateId: input.route.candidateId };
  }
  return { status: "DISCOVERY_REQUIRED", reason: input.route.reasonCode, route: input.route, candidateId: null };
}

export function reconcileDomainJourneyDecision(input: {
  persistedStatus: DomainJourneyStatus | null;
  persistedCandidateId: string | null;
  attempt: DomainJourneyAttempt | null;
  resolvedDecision: DomainJourneyDecision;
  researchTerminalReason: string | null;
}): DomainJourneyDecision {
  if (input.researchTerminalReason) return {
    status: DomainJourneyStatus.STOPPED,
    reason: input.researchTerminalReason,
    route: input.resolvedDecision.route,
    candidateId: null,
  };
  // The research batch is an existing executor, not a fresh action on each
  // timer tick. Keep its durable stage until it yields a candidate or a
  // terminal batch receipt.
  if (input.persistedStatus === DomainJourneyStatus.RESEARCH_QUEUED && input.resolvedDecision.status === DomainJourneyStatus.DISCOVERY_REQUIRED) {
    return {
      status: DomainJourneyStatus.RESEARCH_QUEUED,
      reason: "research_pending",
      route: input.resolvedDecision.route,
      candidateId: input.persistedCandidateId,
    };
  }
  // A queued conveyor owns the work until it produces a terminal receipt.
  // Without this guard every polling pass would regress EXECUTION_QUEUED
  // back to CANDIDATE_READY and submit the same idempotency key again.
  if (input.persistedStatus === DomainJourneyStatus.EXECUTION_QUEUED && !isTerminalAttempt(input.attempt)) {
    return {
      status: DomainJourneyStatus.EXECUTION_QUEUED,
      reason: "execution_pending",
      route: input.resolvedDecision.route,
      candidateId: input.persistedCandidateId,
    };
  }
  return input.resolvedDecision;
}

function isTerminalAttempt(attempt: DomainJourneyAttempt | null): attempt is DomainJourneyAttempt {
  return attempt?.status === "TERMINAL";
}

function terminalAttemptReason(attempt: DomainJourneyAttempt) {
  const outcome = attempt.outcome?.trim() || "UNKNOWN_TERMINAL_OUTCOME";
  const blocker = attempt.blockerCode?.trim();
  return blocker ? `EXECUTION_TERMINAL:${outcome}:${blocker}` : `EXECUTION_TERMINAL:${outcome}`;
}
