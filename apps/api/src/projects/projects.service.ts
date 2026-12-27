import { intakeSubmittedAccountProof, readAccountProofAuthority } from "../platform/platform-account-proof-authority";
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, type ProjectRun, ProjectPlacementPolicy, ProjectPlacementWorkflow, ProjectRunStatus, ProjectStatus, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { isValidUrl, normalizeDomain, parseLoginEmailConfirmationCapability, selectSitesForProject, type LoginEmailConfirmationCapability } from "@veriflow/shared";
import ExcelJS from "exceljs";
import { AuditService } from "../common/audit.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { ResourceLeaseService } from "../common/resource-lease.service";
import { ScalingService } from "../common/scaling.service";
import { enforceImportRowLimit, requireXlsxUpload } from "../common/upload-policy";
import { WorkerRuntimeReadinessService } from "../common/worker-runtime-readiness.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditRequestContext } from "../common/audit-request-context";
import { PlacementReadService } from "../placements/placement-read.service";
import { CrowdPlacementService } from "../crowd-placement/crowd-placement.service";
import { accountActivationAdmissionRefusal, accountRecoveryPriorUseRefusal, PlatformConveyorService, type ExistingAccountPlacementInput, type PlacementConveyorRouteFence } from "../platform/platform-conveyor.service";
import { createReauthorizationTx, normalizeCreateReauthorization, publicReauthorization, revokeReauthorizationTx } from "../platform/account-recovery-reauthorization";
import { createActivationTx, normalizeCreateActivation, publicActivation, revokeActivationTx } from "../platform/account-activation-authorization";
import { VNEXT_LOGIN_PROOF_ROUTE_REASON, parseVNextLoginProofAdapter } from "../platform/platform-vnext-login-proof-adapter";
import { AdapterResolverService, type ConveyorExecutionRoute } from "../platform/platform-resolver";
import { structuredReadonlyAdmissionBlocker } from "../platform/platform-structured-readonly-policy";
import { isInternalHarnessSite } from "../sites/internal-sites";
import { isExactPlacementAcceptedForPolicy } from "../sites/site-public-evidence";
import { readPlacementSuccessPolicy, allowsPersistedFallbackPlacement } from "../sites/placement-success-policy";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { normalizeProjectBatchStart, type StartProjectBatchDto } from "./project-batch";
import { buildProjectBriefTemplateWorkbook, parseProjectBriefWorksheet } from "./project-brief";
import { normalizeProjectMaxBudgetUsd, readProjectBudget } from "./project-budget";
import { lockProjectLifecycle } from "./project-lifecycle-lock";
import { isReservedSystemProjectNumber } from "./project-number";
import { forecastProjectRouteCost, parseProjectRouteCostForecast, semanticRegistrationMailboxRequired, type ProjectRouteCostForecast } from "../platform/platform-provider-cost";
import { DomainJourneyService } from "../platform/platform-domain-journey.service";
import type { DomainBatchPlan, DomainBatchPreview, DomainBatchRow } from "@veriflow/shared";
import { domainBatchBrief, domainPlanHash, normalizeDomainBatchInput, parseDomainBatchPlan } from "./project-domain-batch";
import { activeSitePermissionWhere } from "../sites/cms-permission-gate";
import { needsProjectLoginEvidence, projectLoginResearchCredentialId } from "./project-login-evidence";
import { OPEN_POOL_STATUSES, type PlacementPoolConfig, type ExaminedDomain } from "./placement-pool-policy";

import { ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE, PROJECT_ACCOUNT_CAPABILITY_INCLUDE, projectAccountRef, projectRouteExistingAccount, resolveLoginProofAccountCapability, resolveProjectAccountCapability, resolveSubmittedAccountRecoveryCapability, SUBMITTED_ACCOUNT_RECOVERY_REQUIRED, submittedAccountRecoveryRefusal, unresolvedSubmittedRegistrationAccountRefs, unresolvedSubmittedRegistrationCount } from "./project-account-capability";
import { mutationReconciliationReceiptRef } from "../platform/platform-mutation-admission";
import { parseVNextAdapterCandidateDraft } from "../platform/platform-vnext-adapter-candidate-contract";
import { parseAccountRecoveryMarker } from "../platform/platform-placement-fulfillment";
export { resolveProjectAccountCapability } from "./project-account-capability";

const PROJECT_JOB_WRITER = buildWriterStamp("legacy-project-service");

export interface CreateProjectDto {
  number: string;
  targetUrl: string;
  requiredLinks: number;
  maxBudgetUsd?: number;
  placementPolicy?: ProjectPlacementPolicy;
  placementWorkflow?: ProjectPlacementWorkflow;
  priority?: number;
  notes?: string;
  targetLinks?: Array<{
    url: string;
    anchor?: string;
    description?: string;
    linkFormat?: "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";
  }>;
  stopList?: string[];
}

export interface UpdateProjectDto extends CreateProjectDto {
  expectedUpdatedAt: string;
  maxBudgetUsd: number;
}

export interface StartCandidateCanaryDto {
  siteId: string;
  candidateId: string;
  maxCaptchaSolves?: number;
  /** Explicit registration authority. Omitted keeps the route-derived
   * ceiling, except over an unresolved registration predecessor, where only an
   * explicit 1 may register another (independent) fresh identity. */
  maxRegistrationSubmissions?: 0 | 1;
  /** Optional login e-mail confirmation capability (veriflow-login-email-confirmation-capability/v1) for exactly the one
   * bound existing credential and this candidate's site host. Accepted only when the candidate's route is an
   * EXISTING_CREDENTIAL route; one e-mail-code submit at most, for the login work only. */
  loginEmailConfirmation?: unknown;
  /** Explicit recovery of one submitted, unconfirmed browser account on this
   * site. It is never selected automatically and never registers or places. */
  accountRecovery?: { credentialId: string; requestKey?: string; mode?: "ACCOUNT_ONLY" | "ACTIVATION_ONLY" };
}

export interface StartProjectDto {
  /** Explicitly begins the autonomous journey for one operator-selected
   * domain. Unlike the generic pool, it admits an automation-allowed
   * candidate so DomainJourney can research and promote its route. */
  journeyDomain?: string;
  canary?: {
    /** EXISTING_ACCOUNT_LOGIN_PROOF (Root1425): ONE login-only proof of the exact submitted account `accountRef`, over
     * the approved EXISTING_CREDENTIAL route; registration, CAPTCHA and placement are fixed at 0. */
    authorityKind?: "APPROVED_ADAPTER" | "EXISTING_ACCOUNT_LOGIN_PROOF";
    accountRef?: string;
    domain: string;
    adapterVersionId: string;
    targetLinkId: string;
    perDomainAiBudgetUsd?: number;
    globalAiBudgetUsd?: number;
    maxRegistrationSubmissions?: 0 | 1;
    maxCaptchaSolves?: number;
    maxPlacementMutations?: 0 | 1;
    maxBusinessRetries?: 0;
    /** Root2734, optional: the login e-mail confirmation capability (veriflow-login-email-confirmation-capability/v1)
     * for exactly the bound credential and this domain. EXISTING_ACCOUNT_LOGIN_PROOF (bound proof credential) or an
     * APPROVED_ADAPTER FULL_FLOW start over an EXISTING_CREDENTIAL route with registration fixed at 0. */
    loginEmailConfirmation?: unknown;
  };
}

type ProjectCanaryCommon = Readonly<{
  domain: string;
  targetLinkId: string;
  executionScope: "FULL_FLOW" | "ACCOUNT_PROOF";
  maxRegistrationSubmissions: 0 | 1;
  maxCaptchaSolves: number;
  maxPlacementMutations: 0 | 1;
  perDomainAiBudgetUsd: number;
  globalAiBudgetUsd: number;
  // Project-owned conveyors reject RETRY_FAILED. Queue redelivery is an
  // idempotent transport concern and does not create another business attempt.
  maxBusinessRetries: 0;
  /** Root2734: only when the start carried it (EXISTING_ACCOUNT_LOGIN_PROOF, or a FULL_FLOW start of either authority
   * kind whose route is an EXISTING_CREDENTIAL route); checked against the bound credential at admission. */
  loginEmailConfirmation?: LoginEmailConfirmationCapability;
}>;
type ProjectCanaryEnvelope = ProjectCanaryCommon & Readonly<{
  authorityKind: "APPROVED_ADAPTER" | "EXISTING_ACCOUNT_LOGIN_PROOF";
  adapterVersionId: string;
  /** Only for EXISTING_ACCOUNT_LOGIN_PROOF: the opaque projectAccountRef of the one account to prove. */
  accountRef?: string;
}>;

type ProjectCandidateCanaryEnvelope = ProjectCanaryCommon & Readonly<{
  authorityKind: "CANDIDATE_DRAFT";
  siteId: string;
  candidateId: string;
  candidateRef: string;
  candidateHash: string;
}>;

type ProjectCanaryAuthorityEnvelope = ProjectCanaryEnvelope | ProjectCandidateCanaryEnvelope;

type ProjectExistingAccount = Extract<ReturnType<typeof resolveProjectAccountCapability> | ReturnType<typeof resolveSubmittedAccountRecoveryCapability>, { state: "existing" }>["account"];
type ProjectCanaryAdmission = Readonly<{
  envelope: ProjectCanaryAuthorityEnvelope;
  siteId: string;
  targetLinkId: string;
  route: ConveyorExecutionRoute;
  routeFence: PlacementConveyorRouteFence;
  costForecast: ProjectRouteCostForecast;
  /** Root1780: the bound proof account as its LOGIN_PROOF_ONLY contract fixes it (entrypoint, identifier kind). */
  loginProofAccount?: ExistingAccountPlacementInput;
  accountRecovery?: SubmittedAccountRecoverySelection;
  /** K4 (A1-F1): opaque projectAccountRefs of unresolved registration predecessors acknowledged by an explicit ceiling-1 canary start; omitted otherwise. */
  acknowledgedRegistrationPredecessors?: ReadonlyArray<string>;
}>;

type SubmittedAccountRecoverySelection = Readonly<{ credentialId: string; originalRunId: string; requestKey?: string; mode?: "ACCOUNT_ONLY" | "ACTIVATION_ONLY"; reservationLifecycleId?: string }>;
type CandidateCanaryAccountRecovery = Readonly<{ credentialId: string; requestKey: string | null; mode: "ACCOUNT_ONLY" | "ACTIVATION_ONLY"; reservationLifecycleId?: string }>;

type ProjectJourneyAdmission = Readonly<{
  domain: string;
  siteId: string;
  targetLinkId: string;
}>;

type SchedulableProject = Prisma.ProjectGetPayload<{
  include: {
    targetLinks: true;
    stopLists: true;
    jobs: { include: { site: true; placement: true } };
  };
}>;

type ProjectRunRecord = ProjectRun;

const PROJECT_TARGET_LINK_ORDER: Prisma.TargetLinkOrderByWithRelationInput[] = [{ position: "asc" }, { id: "asc" }];

const NEW_RUN_PROJECT_STATUSES = new Set<ProjectStatus>([
  ProjectStatus.draft,
  ProjectStatus.stopped,
  ProjectStatus.completed,
  ProjectStatus.manual_review,
  ProjectStatus.insufficient_sites
]);

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scaling: ScalingService,
    private readonly resourceLeases: ResourceLeaseService,
    @Optional() private readonly crowdPlacement?: CrowdPlacementService,
    @Optional() private readonly conveyors?: PlatformConveyorService,
    @Optional() private readonly placementReads?: PlacementReadService,
    @Optional() private readonly adapterResolver?: AdapterResolverService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly journeys?: DomainJourneyService,
    @Optional() private readonly workerRuntime?: WorkerRuntimeReadinessService,
    @Optional() private readonly auditContext?: AuditRequestContext,
  ) {}

  async list() {
    const projects = await this.prisma.project.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        _count: {
          select: {
            jobs: true,
            errors: true
          }
        }
      }
    });
    if (!this.placementReads) throw new Error("PLACEMENT_READ_MODEL_UNAVAILABLE");
    const acceptedByProject = await this.placementReads.acceptedCounts(projects);
    return projects.map((project) => ({
      ...project,
      maxBudgetUsd: Number(project.maxBudgetUsd),
      _count: { ...project._count, placements: acceptedByProject.get(project.id) ?? 0 },
    }));
  }

  async get(id: string) {
    const project = await this.prisma.project.findUnique({
      where: { id },
      include: {
        targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER },
        stopLists: true,
        jobs: { include: { site: true }, orderBy: { createdAt: "desc" } },
        errors: { include: { site: true }, orderBy: { createdAt: "desc" } },
        reports: { orderBy: { createdAt: "desc" } },
        runs: {
          orderBy: { sequence: "desc" },
          include: {
            startedBy: { select: { id: true, email: true } },
            selectionDecisions: {
              orderBy: { createdAt: "asc" },
              include: { site: true }
            },
            jobs: {
              orderBy: { createdAt: "asc" },
              select: {
                id: true,
                siteId: true,
                status: true,
                queuedAt: true,
                startedAt: true,
                finishedAt: true,
                createdAt: true,
                placement: {
                  select: {
                    status: true,
                    publicLinkClass: true,
                    publicLinkReason: true,
                    publicLinkVerifiedAt: true,
                  },
                },
              }
            },
            placementConveyors: {
              select: {
                status: true,
                attempts: {
                  orderBy: [{ inputIndex: "asc" }, { attemptNumber: "desc" }],
                  select: {
                    inputIndex: true,
                    attemptNumber: true,
                    status: true,
                    outcome: true,
                    verifiedPublic: true,
                  },
                },
              },
            }
          }
        }
      }
    });
    if (!project) throw new NotFoundException("Project not found");
    if (!this.placementReads) throw new Error("PLACEMENT_READ_MODEL_UNAVAILABLE");
    const [placements, domainJourneys] = await Promise.all([
      this.placementReads.list(id),
      this.prisma.domainJourney.findMany({
        where: { projectId: id },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          targetLinkId: true,
          siteId: true,
          status: true,
          candidateId: true,
          runId: true,
          failureCode: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);
    const journeySites = domainJourneys.length ? await this.prisma.site.findMany({
      where: { id: { in: [...new Set(domainJourneys.map((journey) => journey.siteId))] } },
      select: { id: true, domain: true },
    }) : [];
    const journeyDomains = new Map(journeySites.map((site) => [site.id, site.domain]));
    return {
      ...project,
      maxBudgetUsd: Number(project.maxBudgetUsd),
      placements,
      domainJourneys: domainJourneys.map((journey) => {
        const run = project.runs.find((entry) => entry.id === journey.runId);
        const status = journey.status === "VERIFIED_PUBLIC" ? journey.status
          : run?.status === "paused" ? "PAUSED"
          : run && ["stopped", "manual_review", "insufficient_sites", "completed"].includes(run.status) ? "STOPPED" : journey.status;
        return { ...journey, status, failureCode: journey.failureCode ?? (status === "STOPPED" ? `DOMAIN_JOURNEY_PROJECT_${run?.status.toUpperCase()}` : null), domain: journeyDomains.get(journey.siteId) ?? null };
      }),
      runs: project.runs.map(({ placementConveyors, ...run }) => ({
        ...run,
        execution: summarizeProjectRunExecution(
          run.executionOwner,
          placementConveyors,
          run.jobs,
          project.placementPolicy,
          placements.filter((placement) => placement.projectRunId === run.id),
          parseDomainBatchPlan(run.domainPlan)?.rows.length ?? 0,
          run.status,
          domainJourneys.filter((journey) => journey.runId === run.id && journey.status === "STOPPED").length,
        ),
      })),
    };
  }

  async previewQualification(projectId: string) {
    const runtime = this.workerRuntime
      ? await this.workerRuntime.inspect()
      : { ready: false, blockers: ["WORKER_RUNTIME_UNAVAILABLE"] };
    const project = await this.loadProjectForQualification(projectId);
    if (project.placementWorkflow !== ProjectPlacementWorkflow.direct) {
      throw new BadRequestException("Qualification preview is available only for direct projects");
    }
    if (!this.adapterResolver) throw new BadRequestException("Canonical adapter resolver is unavailable");
    const budget = await readProjectBudget(this.prisma, { projectId, maximumUsd: project.maxBudgetUsd });
    const evaluation = await this.evaluateProjectSitePool(project);
    const targetLink = evaluation.targetLinksForNextSlots[0] ?? project.targetLinks[0];
    const targetLinkId = targetLink?.id;
    const selectedReasons = new Map(evaluation.selection.selected.map((entry) => [entry.site.id, entry.reason ?? "canonical_vnext_conveyor"]));
    const rejectedReasons = new Map(evaluation.rejected.map((entry) => [entry.site.id, entry.reason]));
    const candidates = evaluation.sites.map((site) => ({
      siteId: site.id,
      domain: site.domain,
      admitted: selectedReasons.has(site.id),
      blocker: rejectedReasons.get(site.id) ?? null,
      accountCapability: evaluation.accountCapabilities.get(site.id)?.state ?? "not_admitted",
    }));
    const routes = new Map<string, ConveyorExecutionRoute>();
    const routeCandidates = candidates.filter((candidate) => candidate.admitted).slice(0, 100);
    if (targetLinkId) {
      for (let offset = 0; offset < routeCandidates.length; offset += 10) {
        await Promise.all(routeCandidates.slice(offset, offset + 10).map(async (candidate) => {
          const site = evaluation.sites.find((entry) => entry.id === candidate.siteId)!;
          const capability = evaluation.accountCapabilities.get(site.id);
          routes.set(site.id, await this.adapterResolver!.resolveConveyorRoute({
            domain: site.domain,
            siteId: site.id,
            entityId: targetLinkId,
            automationAllowed: site.automationAllowed,
            humanGates: [],
            existingAccountReady: capability?.state === "existing",
            existingCredentialAccessKind: capability?.state === "existing" ? capability.account.credentialAccessKind : undefined,
          }));
        }));
      }
    }
    const needsProxyQuote = routeCandidates.some((candidate) => evaluation.sites.find((site) => site.id === candidate.siteId)?.requiresProxy);
    const proxyPools = needsProxyQuote ? (await this.prisma.proxyEndpoint.findMany({
      where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
      select: { pool: { select: { id: true, provider: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } },
      orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
      take: 1,
    })).flatMap((endpoint) => endpoint.pool ? [endpoint.pool] : []) : [];
    const qualified = candidates.map((candidate) => {
      const route = routes.get(candidate.siteId) ?? null;
      const routeReady = candidate.admitted && isRoutableVNextProjectRoute(route);
      const site = evaluation.sites.find((entry) => entry.id === candidate.siteId)!;
      const accountRouteKind = route?.accountRouteKind;
      const mailboxRequired = accountRouteKind === "FRESH_REGISTRATION"
        ? route?.mailboxRequired ?? null
        : false;
      const costForecast = routeReady && accountRouteKind ? forecastProjectRouteCost({
        executorKind: route?.semanticExecutorKind ?? "SEMANTIC_BROWSER",
        accountRouteKind,
        mailboxRequired,
        requiresProxy: site.requiresProxy,
        proxyPools,
        // Match PROJECT_CANARY_BOUNDS in the approved-adapter UI, not the omitted API default.
        maxCaptchaSolves: 1,
        captchaProvider: this.config?.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase() || null,
      }, this.config) : null;
      const availableBudgetUsd = budget.remainingUsd;
      const requiredBudgetUsd = Math.min(.26, availableBudgetUsd);
      const budgetReady = requiredBudgetUsd >= .01 && availableBudgetUsd >= requiredBudgetUsd
        && costForecast?.status === "READY"
        && costForecast.safeMaximumUsd !== null
        && costForecast.safeMaximumUsd <= requiredBudgetUsd;
      const readyNow = runtime.ready && routeReady && budgetReady;
      return {
        ...candidate,
        routePreview: route,
        costForecast,
        readyNow,
        boundedUnknownCandidate: candidate.admitted && route?.route === "UNKNOWN",
        routeBlocker: candidate.admitted && !routeReady
          ? route?.route === "KNOWN" ? "VNEXT_SEMANTIC_ADAPTER_REQUIRED" : route?.reasonCode ?? "ROUTE_PREVIEW_UNAVAILABLE"
          : candidate.admitted && costForecast?.status === "BLOCKED" ? costForecast.blockers[0]
          : candidate.admitted && !budgetReady ? "PROJECT_BUDGET_EXHAUSTED"
          : candidate.admitted && !runtime.ready ? runtime.blockers[0] ?? "RUNTIME_NOT_READY" : null,
      };
    });
    const visibleCandidates = qualified
      .sort((left, right) => qualificationRank(right) - qualificationRank(left))
      .slice(0, 20);
    return {
      projectId,
      placementPolicy: project.placementPolicy,
      targetLink: targetLink ? {
        id: targetLink.id,
        url: targetLink.url,
        linkFormat: targetLink.linkFormat,
      } : null,
      remainingLinks: evaluation.remainingLinks,
      budget,
      counts: {
        pool: candidates.length,
        admitted: candidates.filter((candidate) => candidate.admitted).length,
        rejected: candidates.filter((candidate) => !candidate.admitted).length,
        readyNow: qualified.filter((candidate) => candidate.readyNow).length,
        boundedUnknown: qualified.filter((candidate) => candidate.boundedUnknownCandidate).length,
        routeScanned: routes.size,
        routeScanTruncated: candidates.filter((candidate) => candidate.admitted).length > routeCandidates.length,
      },
      runtime,
      candidates: visibleCandidates,
    };
  }

  async domainBatchCatalog(projectId: string) {
    const project = await this.loadProjectForQualification(projectId);
    if (!this.placementReads) throw new Error("PLACEMENT_READ_MODEL_UNAVAILABLE");
    const [sites, summary] = await Promise.all([
      this.prisma.site.findMany({ select: { id: true, domain: true, url: true, status: true, automationAllowed: true }, orderBy: { domain: "asc" } }),
      this.placementReads.placedSiteSummary(),
    ]);
    return {
      targets: project.targetLinks.map(({ id, url, anchor, linkFormat }) => ({ id, url, anchor, linkFormat })),
      sites: sites.filter((site) => !isInternalHarnessSite(site) && site.domain !== "crowd-fixture.test").map((site) => ({
        siteId: site.id, domain: site.domain, status: site.status, automationAllowed: site.automationAllowed,
        historyCount: summary.succeededPlacementCountBySite[site.id] ?? 0,
      })).sort((a, b) => b.historyCount - a.historyCount || a.domain.localeCompare(b.domain)),
    };
  }

  async previewDomainBatch(projectId: string, raw: unknown): Promise<DomainBatchPreview> {
    const input = normalizeDomainBatchInput(raw);
    const project = await this.loadProjectForQualification(projectId);
    if (project.placementWorkflow !== "direct") throw new BadRequestException("DOMAIN_BATCH_DIRECT_PROJECT_REQUIRED");
    if (!this.adapterResolver || !this.placementReads) throw new BadRequestException("DOMAIN_BATCH_SERVICES_UNAVAILABLE");
    const [budget, evaluation, summary, runtime] = await Promise.all([
      readProjectBudget(this.prisma, { projectId, maximumUsd: project.maxBudgetUsd }),
      this.evaluateProjectSitePool(project, { domains: input.entries.map((entry) => entry.domain) }),
      this.placementReads.placedSiteSummary(),
      this.workerRuntime?.inspect() ?? Promise.resolve({ ready: false, blockers: ["WORKER_RUNTIME_UNAVAILABLE"] }),
    ]);
    const permissions = await this.prisma.sitePermissionEvidence.findMany({
      where: { ...activeSitePermissionWhere(), siteId: { in: evaluation.sites.map((site) => site.id) } }, select: { siteId: true },
    });
    const permitted = new Set(permissions.map((row) => row.siteId));
    const blockedDomains = new Set(project.stopLists.map((entry) => normalizeDomain(entry.value)));
    const assignedTargets = new Map<string, number>();
    const targetCapacity = new Map<string, number>();
    for (const target of evaluation.targetLinksForNextSlots) targetCapacity.set(target.id, (targetCapacity.get(target.id) ?? 0) + 1);
    const rows: DomainBatchRow[] = [];
    for (const [slot, entry] of input.entries.entries()) {
      const site = evaluation.sites.find((value) => value.domain === entry.domain);
      const target = project.targetLinks.find((value) => value.id === entry.targetLinkId);
      if (!site) throw new BadRequestException(`DOMAIN_BATCH_SITE_NOT_AVAILABLE:${entry.domain}`);
      if (!target) throw new BadRequestException("DOMAIN_BATCH_TARGET_NOT_OWNED");
      const blockers: string[] = [];
      if (isInternalHarnessSite(site) || site.domain === "crowd-fixture.test") blockers.push("DOMAIN_BATCH_TEST_SITE");
      if (!["candidate", "active"].includes(site.status) || site.executorType === "manual") blockers.push("DOMAIN_BATCH_SITE_NOT_ELIGIBLE");
      if (!site.automationAllowed || !permitted.has(site.id)) blockers.push("DOMAIN_JOURNEY_PERMISSION_REQUIRED");
      if ([...blockedDomains].some((domain) => site.domain === domain || site.domain.endsWith(`.${domain}`))) blockers.push("DOMAIN_BATCH_STOP_LIST");
      if (site.disabledUntil && site.disabledUntil > new Date()) blockers.push("DOMAIN_BATCH_SITE_COOLDOWN");
      const readonlyBlocker = structuredReadonlyAdmissionBlocker(site);
      if (readonlyBlocker) blockers.push(readonlyBlocker);
      if (evaluation.acceptedPlacementRows.some((row) => row.siteId === site.id)
        || evaluation.consumedJobs.some((job) => job.siteId === site.id)
        || evaluation.consumedConveyors.some((conveyor) => conveyor.attempts.some((attempt) => attempt.siteId === site.id))
        || evaluation.standaloneOpenAttempts.some((attempt) => attempt.siteId === site.id)) blockers.push("DOMAIN_BATCH_SITE_ALREADY_CONSUMED");
      assignedTargets.set(target.id, (assignedTargets.get(target.id) ?? 0) + 1);
      if (assignedTargets.get(target.id)! > (targetCapacity.get(target.id) ?? 0)) blockers.push("DOMAIN_BATCH_TARGET_QUOTA_EXCEEDED");
      const account = resolveProjectAccountCapability(site);
      const route = await this.adapterResolver.resolveConveyorRoute({
        domain: site.domain, siteId: site.id, entityId: target.id, automationAllowed: site.automationAllowed, humanGates: [],
        existingAccountReady: account.state === "existing",
        existingCredentialAccessKind: account.state === "existing" ? account.account.credentialAccessKind : undefined,
      });
      const loginResearchRequired = route.accountRouteKind !== "ACCOUNTLESS" && needsProjectLoginEvidence(site);
      if (account.state === "blocked" && route.accountRouteKind !== "ACCOUNTLESS" && !loginResearchRequired) blockers.push("DOMAIN_BATCH_ACCOUNT_SELECTION_REQUIRED");
      // An actually submitted, never confirmed registration may have created
      // the account. Never turn it silently into a fresh registration; report
      // only the count (no identifiers or secrets).
      const unresolvedPredecessors = account.state === "fresh" && route.accountRouteKind !== "ACCOUNTLESS" ? unresolvedSubmittedRegistrationCount(site) : 0;
      if (unresolvedPredecessors) blockers.push(`DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=${unresolvedPredecessors}`);
      const previewedCredentialId = account.state === "existing" ? account.account.credentialId : loginResearchRequired ? projectLoginResearchCredentialId(site) : null;
      const prepared = !loginResearchRequired && isApprovedVNextProjectRoute(route);
      const candidate = !loginResearchRequired && isDirectCandidateRoute(route);
      const researchMaxUsd = prepared || candidate ? 0 : input.researchBudgetUsd;
      if (!prepared && !candidate && researchMaxUsd === 0) blockers.push("DOMAIN_BATCH_RESEARCH_BUDGET_REQUIRED");
      if (prepared || candidate) {
        const forecast = await this.projectRouteCostForecast(site, route, input.maxCaptchaSolves);
        if (!forecast || forecast.status !== "READY") blockers.push(...(forecast?.blockers ?? ["DOMAIN_BATCH_COST_UNAVAILABLE"]));
        else if (forecast.safeMaximumUsd === null || forecast.safeMaximumUsd > input.executionBudgetUsd || candidate && forecast.safeMaximumUsd === input.executionBudgetUsd) blockers.push("DOMAIN_BATCH_EXECUTION_BUDGET_TOO_SMALL");
      }
      rows.push({ slot, siteId: site.id, domain: site.domain, targetLinkId: target.id, targetUrl: target.url, anchor: target.anchor,
        linkFormat: target.linkFormat, historyCount: summary.succeededPlacementCountBySite[site.id] ?? 0, account: account.state,
        ...(previewedCredentialId ? { accountRef: projectAccountRef(previewedCredentialId) } : {}),
        route: prepared ? "PREPARED" : candidate ? "CANDIDATE" : "RESEARCH_REQUIRED",
        routeRef: prepared ? route.adapterVersionId ?? null : candidate ? route.candidateHash ?? null : null,
        researchMaxUsd, executionMaxUsd: input.executionBudgetUsd, blockers });
    }
    const maximumUsd = Number(rows.reduce((sum, row) => sum + row.researchMaxUsd + row.executionMaxUsd, 0).toFixed(6));
    const unsigned = { schemaVersion: "project-domain-plan/v1" as const, projectId, projectNumber: project.number,
      projectUpdatedAt: project.updatedAt.toISOString(), placementPolicy: project.placementPolicy, input, rows, maximumUsd };
    const plan: DomainBatchPlan = { ...unsigned, previewHash: domainPlanHash(unsigned) };
    const blockers: string[] = [];
    if (!NEW_RUN_PROJECT_STATUSES.has(project.status)) blockers.push("DOMAIN_BATCH_PROJECT_NOT_STARTABLE");
    if (input.entries.length > evaluation.remainingLinks) blockers.push("DOMAIN_BATCH_PROJECT_QUOTA_EXCEEDED");
    if (maximumUsd > budget.remainingUsd) blockers.push("PROJECT_BUDGET_EXHAUSTED");
    if (rows.some((row) => row.blockers.length)) blockers.push("DOMAIN_BATCH_HAS_BLOCKED_SITES");
    return { plan, admitted: !blockers.length, blockers, remainingUsd: budget.remainingUsd, runtimeReady: runtime.ready, runtimeBlockers: runtime.blockers, briefMarkdown: domainBatchBrief(plan) };
  }

  async startDomainBatch(projectId: string, body: { input?: unknown; previewHash?: unknown }, userId?: string, poolOwner?: { poolId: string; leaseToken: string }) {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["input", "previewHash"].includes(key))
      || typeof body.previewHash !== "string" || !/^[a-f0-9]{64}$/u.test(body.previewHash)) throw new BadRequestException("DOMAIN_BATCH_PREVIEW_REQUIRED");
    const prior = await this.prisma.projectRun.findUnique({ where: { domainPlanHash: body.previewHash } });
    if (prior) {
      if (prior.projectId !== projectId) throw new BadRequestException("DOMAIN_BATCH_PROJECT_MISMATCH");
      return { run: prior, replayed: true };
    }
    const preview = await this.previewDomainBatch(projectId, body.input);
    if (preview.plan.previewHash !== body.previewHash) throw new ConflictException("DOMAIN_BATCH_PREVIEW_CHANGED");
    if (!preview.admitted) throw new BadRequestException(preview.blockers.join(","));
    if (!this.conveyors) throw new BadRequestException("DOMAIN_BATCH_SERVICES_UNAVAILABLE");
    await this.conveyors.assertProjectLiveAdmissionReady();
    const context = await this.createProjectRun(projectId, userId, { maxUsd: preview.plan.maximumUsd }, new Date(preview.plan.projectUpdatedAt), preview.plan, poolOwner);
    await this.audit.write({ userId, action: "project.domain_batch.start", entity: "project", entityId: projectId,
      metadata: { projectRunId: context.run.id, previewHash: body.previewHash, domains: preview.plan.rows.map((row) => row.domain), maximumUsd: preview.plan.maximumUsd } });
    return { run: context.run, replayed: false };
  }

  async domainBatchBrief(projectId: string, runId: string) {
    const run = await this.prisma.projectRun.findFirst({ where: { id: runId, projectId } });
    const plan = parseDomainBatchPlan(run?.domainPlan);
    if (!plan || plan.projectId !== projectId) throw new NotFoundException("DOMAIN_BATCH_PLAN_NOT_FOUND");
    return { plan, markdown: domainBatchBrief(plan) };
  }

  async controlPlacementPool(projectId: string, poolId: string, action: "pause" | "resume" | "stop") {
    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const pool = await tx.placementPool.findFirst({ where: { id: poolId, projectId } });
      if (!pool) throw new NotFoundException("POOL_NOT_FOUND");
      const status = action === "pause" ? "PAUSED" : action === "stop" ? "STOPPED" : "RUNNING";
      if (pool.status === status) return pool;
      if (!OPEN_POOL_STATUSES.includes(pool.status)) throw new ConflictException("POOL_ALREADY_TERMINAL");
      if (action === "resume" && pool.status !== "PAUSED") throw new ConflictException("POOL_RESUME_REQUIRES_PAUSED");
      const now = new Date();
      const run = await tx.projectRun.findFirst({ where: { placementPoolId: pool.id, status: { in: ["queued", "running", "paused"] } }, orderBy: { sequence: "desc" } });
      if (run) {
        if (action === "resume") {
          await resumeProjectRunConveyorsTx(tx, run.id, Boolean(run.executionAdmittedAt));
          await tx.projectRun.update({ where: { id: run.id }, data: { status: "queued", pausedAt: null } });
          await tx.project.update({ where: { id: projectId }, data: { status: "queued" } });
        } else {
          await stopProjectRunConveyorsTx(tx, run.id, now);
          await tx.projectRun.update({ where: { id: run.id }, data: { status: action === "stop" ? "stopped" : "paused", ...(action === "stop" ? { stoppedAt: now } : { pausedAt: now }) } });
          await tx.project.update({ where: { id: projectId }, data: { status: action === "stop" ? "stopped" : "paused" } });
        }
      }
      return tx.placementPool.update({ where: { id: pool.id }, data: { status, leaseToken: null, leaseUntil: null, nextRunAt: now, lastReason: `OPERATOR_${action.toUpperCase()}` } });
    });
  }

  /** Admit each prepared frozen slot independently. Research on another domain
   * cannot block it; the repository fences ownership, budget and replay. */
  async reconcileDomainBatches() {
    if (!this.journeys || !this.conveyors) return;
    const runs = await this.prisma.projectRun.findMany({ where: { domainPlanHash: { not: null }, status: { in: ["queued", "running"] } }, take: 30, orderBy: { createdAt: "asc" } });
    for (const run of runs) {
      const plan = parseDomainBatchPlan(run.domainPlan);
      if (!plan) continue;
      const journeys = await this.prisma.domainJourney.findMany({ where: { projectId: run.projectId, runId: run.id } });
      try { await this.conveyors.assertProjectLiveAdmissionReady(); } catch { continue; }
      for (const row of plan.rows) {
        const journey = journeys.find((value) => value.siteId === row.siteId && value.targetLinkId === row.targetLinkId);
        if (!journey || journey.status !== "CANDIDATE_READY") continue;
        try {
          const conveyor = await this.journeys.prepareBatchJourney(journey.id);
          if (!conveyor) continue;
          await this.conveyors.admitPreparedProjectRun(run.id, [conveyor.id], run.startedById ?? undefined);
          await this.prisma.domainJourney.updateMany({ where: { id: journey.id, runId: run.id, status: "CANDIDATE_READY" }, data: { status: "EXECUTION_QUEUED", failureCode: null } });
        } catch (error) {
          await this.prisma.domainJourney.updateMany({ where: { id: journey.id, runId: run.id, status: "CANDIDATE_READY" }, data: { failureCode: `DOMAIN_BATCH_ADMISSION:${error instanceof Error ? error.message.slice(0, 200) : "FAILED"}` } });
        }
      }
      // Re-deliver durable pending work even if a previous admission response
      // or queue delivery was lost. No new attempt is created by scheduling.
      await this.conveyors.scheduleProjectRun(run.id).catch(() => undefined);
      if (!run.executionAdmittedAt && journeys.length === plan.rows.length && journeys.every((journey) => journey.status === "STOPPED")) {
        await this.failProjectRunScheduling(run, run.startedById ?? undefined, new Error("DOMAIN_BATCH_NO_PREPARED_ROUTES"));
      }
    }
  }

  async create(input: CreateProjectDto, userId?: string) {
    const definition = normalizeProjectDefinition(input);

    const project = await this.prisma.project.create({
      data: {
        ...definition.project,
        targetLinks: {
          create: definition.targetLinks,
        },
        stopLists: {
          create: definition.stopList.map((value) => ({ value, kind: "domain" })),
        }
      },
      include: { targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER }, stopLists: true }
    });

    await this.audit.write({ userId, action: "project.create", entity: "project", entityId: project.id });
    return { ...project, maxBudgetUsd: Number(project.maxBudgetUsd) };
  }

  async updateDraft(projectId: string, input: UpdateProjectDto, userId?: string) {
    if (input.maxBudgetUsd === undefined) throw new BadRequestException("maxBudgetUsd is required when updating a project");
    const expectedUpdatedAt = parseProjectRevision(input.expectedUpdatedAt);
    const definition = normalizeProjectDefinition(input);
    const project = await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const current = await tx.project.findUnique({
        where: { id: projectId },
        include: {
          targetLinks: { select: { id: true } },
          _count: {
            select: {
              runs: true,
              jobs: true,
              placements: true,
              resourceLeases: true,
              discoveryRuns: true,
              crowdPlanRuns: true,
              crowdPlacementPlans: true,
            },
          },
        },
      });
      if (!current) throw new NotFoundException("Project not found");
      if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw new BadRequestException("PROJECT_DRAFT_STALE");
      }

      const targetLinkIds = current.targetLinks.map((targetLink) => targetLink.id);
      const [conveyors, mutationIntents, domainJourneys] = await Promise.all([
        targetLinkIds.length
          ? tx.placementConveyor.count({ where: { targetLinkId: { in: targetLinkIds } } })
          : 0,
        targetLinkIds.length
          ? tx.placementMutationIntent.count({ where: { targetLinkId: { in: targetLinkIds } } })
          : 0,
        tx.domainJourney.count({ where: { projectId } }),
      ]);
      const hasHistory = current.startedAt !== null
        || current.status !== ProjectStatus.draft
        || Object.values(current._count).some((count) => count > 0)
        || conveyors > 0
        || mutationIntents > 0
        || domainJourneys > 0;
      if (hasHistory) throw new BadRequestException("PROJECT_DEFINITION_IMMUTABLE_AFTER_PREPARATION");

      await tx.targetLink.deleteMany({ where: { projectId } });
      await tx.stopList.deleteMany({ where: { projectId } });
      return tx.project.update({
        where: { id: projectId },
        data: {
          ...definition.project,
          targetLinks: { create: definition.targetLinks },
          stopLists: { create: definition.stopList.map((value) => ({ value, kind: "domain" })) },
        },
        include: { targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER }, stopLists: true },
      });
    });

    await this.audit.write({ userId, action: "project.draft_update", entity: "project", entityId: project.id });
    return { ...project, maxBudgetUsd: Number(project.maxBudgetUsd) };
  }

  async importBriefXlsx(file?: Express.Multer.File, userId?: string) {
    const upload = requireXlsxUpload(file);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(upload.buffer as any);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) throw new BadRequestException("Workbook must contain at least one sheet");
    enforceImportRowLimit(Math.max(worksheet.actualRowCount, worksheet.rowCount), "Project brief import");
    const parsed = parseProjectBriefWorksheet(worksheet);
    const project = await this.create(
      {
        number: `AUTO-${Date.now()}`,
        targetUrl: parsed.targetUrl,
        requiredLinks: parsed.requiredLinks,
        targetLinks: parsed.targetLinks,
        stopList: parsed.stopList,
        notes: `Imported from brief XLSX. Source rows: ${JSON.stringify(parsed.sourceRows)}`
      },
      userId
    );

    await this.audit.write({
      userId,
      action: "project.import_brief",
      entity: "project",
      entityId: project.id,
      metadata: { rows: parsed.sourceRows.length, requiredLinks: parsed.requiredLinks, stopList: parsed.stopList.length }
    });

    return { project, rows: parsed.sourceRows.length, requiredLinks: parsed.requiredLinks, stopList: parsed.stopList.length };
  }

  async createBriefTemplate() {
    const workbook = buildProjectBriefTemplateWorkbook();
    return workbook.xlsx.writeBuffer();
  }

  async startBatch(input: StartProjectBatchDto = {}, userId?: string) {
    const normalized = normalizeProjectBatchStart(input, this.scaling.getPolicy());
    if (normalized.errors.length) {
      throw new BadRequestException({ message: "Invalid project batch start input", errors: normalized.errors });
    }
    if (!normalized.dryRun) {
      throw new BadRequestException("PROJECT_BATCH_LIVE_REQUIRES_EXPLICIT_CANARY_COMPOSITION");
    }

    const projects = await this.prisma.project.findMany({
      where: normalized.projectIds.length
        ? { id: { in: normalized.projectIds } }
        : {
            status: { in: normalized.statuses }
          },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      take: normalized.limit,
      select: {
        id: true,
        number: true,
        status: true,
        priority: true,
        requiredLinks: true,
        placementPolicy: true,
        _count: { select: { jobs: true, errors: true } }
      }
    });

    const selectedProjects = projects.slice(0, normalized.waveSize);
    if (!this.placementReads) throw new Error("PLACEMENT_READ_MODEL_UNAVAILABLE");
    const acceptedByProject = await this.placementReads.acceptedCounts(selectedProjects);
    const planned = selectedProjects.map((project) => ({
      projectId: project.id,
      number: project.number,
      status: project.status,
      priority: project.priority,
      requiredLinks: project.requiredLinks,
      existingJobs: project._count.jobs,
      placements: acceptedByProject.get(project.id) ?? 0,
      errors: project._count.errors
    }));

    await this.audit.write({
      userId,
      action: "project.batch_start.dry_run",
      entity: "project",
      metadata: {
        limit: normalized.limit,
        waveSize: normalized.waveSize,
        candidateCount: projects.length,
        selectedCount: selectedProjects.length
      }
    });
    return buildBatchStartResponse(normalized, projects.length, planned, [], [], []);
  }

  async start(projectId: string, userId?: string, input: StartProjectDto = {}) {
    const canary = normalizeProjectCanaryEnvelope(input);
    const journeyDomain = normalizeProjectJourneyDomain(input.journeyDomain);
    if (canary && journeyDomain) throw new BadRequestException("PROJECT_CANARY_AND_JOURNEY_DOMAIN_CONFLICT");
    const project = await this.loadProjectForQualification(projectId);
    let canaryAdmission: ProjectCanaryAdmission | null = null;
    let journeyAdmission: ProjectJourneyAdmission | null = null;
    let runBudgetReservation: { maxUsd: number } | undefined;
    if (project.placementWorkflow === ProjectPlacementWorkflow.direct) {
      if (!this.conveyors) throw new Error("PLATFORM_CONVEYOR_UNAVAILABLE");
      if (!this.adapterResolver) throw new BadRequestException("Canonical adapter resolver is unavailable");
      if (this.workerRuntime) {
        const runtime = await this.workerRuntime.inspect();
        if (!runtime.ready) {
          throw new ConflictException(`CANONICAL_BROWSER_RUNTIME_NOT_READY:${runtime.blockers.join(",") || "UNKNOWN"}`);
        }
      }
      if (canary) {
        canaryAdmission = await this.assertCanaryDomainAdmitted(project, canary, projectCanaryRegistrationCeilingExplicit(input));
        runBudgetReservation = { maxUsd: canary.globalAiBudgetUsd };
      } else {
        const budget = await readProjectBudget(this.prisma, { projectId: project.id, maximumUsd: project.maxBudgetUsd });
        if (budget.remainingUsd < .01) throw new BadRequestException("PROJECT_BUDGET_EXHAUSTED");
        runBudgetReservation = { maxUsd: budget.remainingUsd };
      }
      if (journeyDomain) journeyAdmission = await this.assertJourneyDomainAdmitted(project, journeyDomain);
    } else if (canary) {
      throw new BadRequestException("Project canary is available only for direct projects");
    }
    const context = await this.createProjectRun(projectId, userId, runBudgetReservation, project.updatedAt);
    if (context.project.placementWorkflow === ProjectPlacementWorkflow.forum_approval) {
      if (!this.crowdPlacement) throw new BadRequestException("Crowd placement module is unavailable");
      try {
        const result = await this.crowdPlacement.planExistingProjectRun(projectId, context.run.id, userId);
        await this.audit.write({
          userId,
          action: "project.start",
          entity: "project",
          entityId: projectId,
          metadata: {
            projectRunId: context.run.id,
            sequence: context.run.sequence,
            workflow: "forum_approval",
            plansCreated: result.plansCreated,
            jobsCreated: 0,
            externalWriteCreated: false
          }
        });
        return result;
      } catch (error) {
        await this.failProjectRunScheduling(context.run, userId, error);
        throw error;
      }
    }
    try {
      return await this.scheduleProjectRun(context.project, context.run, userId, "project.start", canaryAdmission, journeyAdmission);
    } catch (error) {
      await this.failProjectRunScheduling(context.run, userId, error);
      throw error;
    }
  }

  async startCandidateCanary(projectId: string, userId: string | undefined, input: StartCandidateCanaryDto) {
    const request = normalizeStartCandidateCanary(input);
    const project = await this.loadProjectForQualification(projectId);
    if (project.placementWorkflow !== ProjectPlacementWorkflow.direct) {
      throw new BadRequestException("Candidate canary is available only for direct projects");
    }
    if (!this.conveyors) throw new Error("PLATFORM_CONVEYOR_UNAVAILABLE");
    if (!this.adapterResolver) throw new BadRequestException("Canonical adapter resolver is unavailable");
    let effectiveRequest: typeof request = request;
    if (request.accountRecovery) {
      const replay = await this.submittedAccountRecoveryReplay(project.id, request);
      if (replay) return replay;
      const admission = {
        requestKey: request.accountRecovery.requestKey, projectId: project.id,
        releaseSha: this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "", now: new Date(),
      };
      if (request.accountRecovery.mode === "ACTIVATION_ONLY") {
        // The record names the exact reservation; the conveyor re-matches every binding under the locks.
        const record = request.accountRecovery.requestKey
          ? await this.prisma.accountActivationAuthorization.findUnique({ where: { requestKey: request.accountRecovery.requestKey }, select: { credentialId: true, siteId: true, projectId: true, reservationLifecycleId: true } })
          : null;
        const site = await this.prisma.site.findUnique({ where: { id: request.siteId }, select: { domain: true } });
        if (!record || !site || record.credentialId !== request.accountRecovery.credentialId || record.siteId !== request.siteId || record.projectId !== project.id) {
          throw new ConflictException("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
        }
        const marker = { credentialId: record.credentialId, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: record.reservationLifecycleId };
        const refusal = await accountActivationAdmissionRefusal(this.prisma as unknown as Prisma.TransactionClient, marker, request.siteId, normalizeDomain(site.domain), admission);
        if (refusal) throw new ConflictException(refusal);
        effectiveRequest = Object.freeze({ ...request, accountRecovery: Object.freeze({ ...request.accountRecovery, reservationLifecycleId: record.reservationLifecycleId }) });
      } else {
        // Checked again under advisory locks when the conveyor is created.
        const refusal = await accountRecoveryPriorUseRefusal(this.prisma, request.accountRecovery.credentialId, request.siteId, admission);
        if (refusal) throw new ConflictException(refusal);
      }
    }
    if (this.workerRuntime) {
      const runtime = await this.workerRuntime.inspect();
      if (!runtime.ready) {
        throw new ConflictException(`CANONICAL_BROWSER_RUNTIME_NOT_READY:${runtime.blockers.join(",") || "UNKNOWN"}`);
      }
    }

    const canaryAdmission = await this.assertCandidateCanaryAdmitted(project, effectiveRequest);
    const context = await this.createProjectRun(
      projectId,
      userId,
      { maxUsd: canaryAdmission.envelope.globalAiBudgetUsd },
      project.updatedAt,
    );
    try {
      return await this.scheduleProjectRun(context.project, context.run, userId, "project.candidate_canary.start", canaryAdmission);
    } catch (error) {
      await this.failProjectRunScheduling(context.run, userId, error);
      throw error;
    }
  }

  async resume(projectId: string, userId?: string) {
    const project = await this.loadProjectForQualification(projectId);
    const context = await this.resumeProjectRun(projectId);
    if (context.project.placementWorkflow === ProjectPlacementWorkflow.forum_approval) {
      if (context.run.executionOwner === "vnext") {
        if (!this.conveyors) throw new BadRequestException("Canonical placement engine is unavailable");
        const scheduled = await this.conveyors.scheduleProjectRun(context.run.id);
        await this.audit.write({
          userId,
          action: "project.resume",
          entity: "project",
          entityId: projectId,
          metadata: {
            projectRunId: context.run.id,
            workflow: "forum_approval",
            executionOwner: "vnext",
            conveyorsCreated: 0,
            jobsCreated: scheduled,
          }
        });
        return { run: context.run, conveyorsCreated: 0, jobsCreated: scheduled, plansCreated: 0, selected: [], rejected: [] };
      }
      const plansCreated = await this.prisma.crowdPlacementPlan.count({ where: { projectRunId: context.run.id } });
      await this.audit.write({
        userId,
        action: "project.resume",
        entity: "project",
        entityId: projectId,
        metadata: { projectRunId: context.run.id, workflow: "forum_approval", plansCreated, jobsCreated: 0 }
      });
      return { run: context.run, jobsCreated: 0, plansCreated, selected: [], rejected: [] };
    }
    // Resume only re-opens the exact project-owned conveyors that were paused
    // transactionally. New sites belong to a new project run.
    await this.audit.write({
      userId,
      action: "project.resume",
      entity: "project",
      entityId: projectId,
      metadata: {
        projectRunId: context.run.id,
        sequence: context.run.sequence,
        conveyorsCreated: 0,
        jobsCreated: 0,
        externalWriteCreated: false,
        reason: "existing_vnext_conveyors_resumed_only",
      },
    });
    return { run: context.run, conveyorsCreated: 0, jobsCreated: 0, selected: [], rejected: [] };
  }

  async pause(projectId: string, userId?: string) {
    const now = new Date();
    const project = await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const current = await tx.project.findUnique({ where: { id: projectId } });
      if (!current) throw new NotFoundException("Project not found");

      await tx.placementPool.updateMany({ where: { projectId, status: "RUNNING" }, data: { status: "PAUSED", leaseToken: null, leaseUntil: null, lastReason: "PROJECT_PAUSED" } });

      const run = await tx.projectRun.findFirst({
        where: { projectId, status: { in: ["planning", "awaiting_approval", "queued", "running", "paused"] } },
        orderBy: { sequence: "desc" }
      });
      if (!run) throw new BadRequestException("Project has no active run to pause");
      if (current.status === ProjectStatus.paused && run.status === "paused") return current;
      if (
        current.status !== ProjectStatus.planning
        && current.status !== ProjectStatus.awaiting_approval
        && current.status !== ProjectStatus.queued
        && current.status !== ProjectStatus.running
      ) {
        throw new BadRequestException(`Project cannot be paused from status ${current.status}`);
      }

      if (run.executionOwner === "vnext") {
        await stopProjectRunConveyorsTx(tx, run.id, now);
      }
      await tx.projectRun.update({
        where: { id: run.id },
        data: { status: "paused", pausedAt: now }
      });
      return tx.project.update({ where: { id: projectId }, data: { status: "paused" } });
    });

    await this.audit.write({ userId, action: "project.paused", entity: "project", entityId: project.id });
    return project;
  }

  async stop(projectId: string, userId?: string) {
    const now = new Date();
    const stopped = await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const current = await tx.project.findUnique({ where: { id: projectId } });
      if (!current) throw new NotFoundException("Project not found");
      await tx.placementPool.updateMany({ where: { projectId, status: { in: OPEN_POOL_STATUSES } }, data: { status: "STOPPED", leaseToken: null, leaseUntil: null, lastReason: "PROJECT_STOPPED" } });
      if (current.status === ProjectStatus.stopped) {
        const latestRun = await tx.projectRun.findFirst({ where: { projectId }, orderBy: { sequence: "desc" }, select: { id: true } });
        return { project: current, projectRunId: latestRun?.id ?? null };
      }

      const run = await tx.projectRun.findFirst({
        where: {
          projectId,
          status: { in: ["planning", "awaiting_approval", "queued", "running", "paused", "manual_review", "insufficient_sites"] }
        },
        orderBy: { sequence: "desc" }
      });
      const jobScope: Prisma.JobWhereInput = run
        ? { projectRunId: run.id }
        : { projectId, projectRunId: null };
      const cancellableJobs = await tx.job.findMany({
        where: {
          ...jobScope,
          status: { in: ["queued", "running", "retrying"] }
        },
        select: { id: true, emailAccountId: true }
      });
      const jobIds = cancellableJobs.map((job) => job.id);

      if (jobIds.length) {
        await tx.job.updateMany({
          where: { id: { in: jobIds } },
          data: { status: "cancelled", finalReason: "Project run stopped", finishedAt: now, ...PROJECT_JOB_WRITER }
        });
      }
      await this.resourceLeases.releaseManyJobLeasesTx(tx, jobIds, "project_run_stopped");

      const emailIds = cancellableJobs.map((job) => job.emailAccountId).filter((id): id is string => Boolean(id));
      if (emailIds.length) {
        await tx.emailAccount.updateMany({
          where: { id: { in: emailIds }, status: "reserved" },
          data: { status: "available", projectId: null }
        });
      }
      if (run) {
        if (run.executionOwner === "vnext") {
          await stopProjectRunConveyorsTx(tx, run.id, now);
        }
        await tx.projectRun.update({
          where: { id: run.id },
          data: { status: "stopped", stoppedAt: now }
        });
      }

      const project = await tx.project.update({
        where: { id: projectId },
        data: { status: "stopped", stoppedAt: now }
      });
      return { project, projectRunId: run?.id ?? null };
    });

    await this.audit.write({ userId, action: "project.stopped", entity: "project", entityId: stopped.project.id });
    if (this.crowdPlacement && stopped.projectRunId) {
      await this.crowdPlacement.stopProjectRun(projectId, stopped.projectRunId, "project_run_stopped");
    }
    return stopped.project;
  }

  async setStatus(projectId: string, status: ProjectStatus, userId?: string) {
    if (status === ProjectStatus.paused) return this.pause(projectId, userId);
    if (status === ProjectStatus.stopped) return this.stop(projectId, userId);
    const project = await this.prisma.project.update({ where: { id: projectId }, data: { status } });
    await this.audit.write({ userId, action: `project.${status}`, entity: "project", entityId: project.id });
    return project;
  }

  private async loadProjectForQualification(projectId: string) {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      include: {
        targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER },
        stopLists: true,
        jobs: { include: { site: true, placement: true } },
      },
    });
    if (!project) throw new NotFoundException("Project not found");
    return project;
  }

  /** The proof account bound to its LOGIN_PROOF_ONLY contract: the contract's same-site login form and identifier kind
   * replace the generic EMAIL default; the historical hint is the contract's platform-observed evidence. */
  private async loginProofRouteAccount(adapterVersionId: string, domain: string, account: ProjectExistingAccount): Promise<ExistingAccountPlacementInput> {
    const version = await this.prisma.adapterVersion.findUnique({ where: { id: adapterVersionId }, select: { contract: true } });
    const contract = parseVNextLoginProofAdapter(version?.contract);
    if (!contract || contract.exactDomain !== normalizeDomain(domain)) throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:LOGIN_PROOF_CONTRACT_INVALID");
    return Object.freeze({
      ...account,
      credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const,
      loginEntrypoint: contract.entrypoints.login,
      loginIdentifierRef: contract.loginIdentifierRef,
      placementHint: Object.freeze({ ...account.placementHint, historicalEvidenceRef: contract.loginEvidence.evidenceHash }),
    });
  }

  async intakeSubmittedProof(projectId: string, actorId: string) {
    return intakeSubmittedAccountProof(this.prisma, projectId, actorId);
  }

  private async assertCanaryDomainAdmitted(
    project: SchedulableProject,
    canary: ProjectCanaryEnvelope,
    registrationCeilingExplicit: boolean,
  ): Promise<ProjectCanaryAdmission> {
    const loginProof = canary.authorityKind === "EXISTING_ACCOUNT_LOGIN_PROOF";
    const evaluation = await this.evaluateProjectSitePool(project, { domain: canary.domain, ...(loginProof ? { loginProofAccountRef: canary.accountRef } : {}) });
    const selected = evaluation.selection.selected.find((entry) => entry.site.domain === canary.domain);
    if (!selected) {
      const blocker = evaluation.rejected.find((entry) => entry.site.domain === canary.domain)?.reason
        ?? (evaluation.remainingLinks === 0 ? "project_quota_already_reserved" : "site_not_in_current_project_pool");
      throw new BadRequestException(`CANARY_DOMAIN_NOT_ADMITTED:${blocker}`);
    }
    if (!this.adapterResolver) throw new BadRequestException("Canonical adapter resolver is unavailable");
    const targetLinkId = evaluation.targetLinksForNextSlots[0]?.id;
    if (!targetLinkId) throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:target_link_slots_exhausted");
    if (targetLinkId !== canary.targetLinkId) {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:TARGET_LINK_COMPOSITION_CHANGED");
    }
    // F1: a run that allows a placement is refused up front while an unresolved placement write exists for this site and link.
    if (!loginProof) await this.assertNoUnresolvedPlacementWrite(selected.site.id, project.targetLinks.find((link) => link.id === targetLinkId), "CANARY_DOMAIN_NOT_ADMITTED");
    const capability = evaluation.accountCapabilities.get(selected.site.id);
    if (loginProof && capability?.state !== "existing") {
      throw new BadRequestException(`CANARY_DOMAIN_NOT_ADMITTED:${capability && "reason" in capability ? capability.reason : "LOGIN_PROOF_ACCOUNT_NOT_BOUND"}`);
    }
    if (canary.loginEmailConfirmation) {
      // A proof start has already refused a non-existing capability above; a FULL_FLOW start needs the one bound account.
      if (capability?.state !== "existing") throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:ACCOUNT_NOT_BOUND");
      await assertLoginEmailConfirmationForCanary(canary.loginEmailConfirmation, capability.account, selected.site, loginProof);
    }
    const route = await this.adapterResolver.resolveConveyorRoute({
      domain: selected.site.domain,
      siteId: selected.site.id,
      entityId: targetLinkId,
      automationAllowed: selected.site.automationAllowed,
      humanGates: [],
      existingAccountReady: capability?.state === "existing",
      existingCredentialAccessKind: capability?.state === "existing" ? capability.account.credentialAccessKind : undefined,
      // Root1780: only this explicit login-proof authority may resolve a LOGIN_PROOF_ONLY approval of its bound account.
      ...(loginProof && capability?.state === "existing" ? { loginProofCredentialId: capability.account.credentialId } : {}),
    });
    let routeFence: PlacementConveyorRouteFence;
    const loginProofRoute = loginProof && isLoginProofProjectRoute(route);
    if (!isApprovedVNextProjectRoute(route) && !loginProofRoute) {
      throw new BadRequestException(`CANARY_DOMAIN_NOT_ADMITTED:${route.route === "KNOWN" ? "VNEXT_SEMANTIC_ADAPTER_REQUIRED" : route.reasonCode}`);
    }
    if (route.adapterVersionId !== canary.adapterVersionId) {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:ADAPTER_VERSION_CHANGED");
    }
    // A login-only proof never falls back to a fresh registration or an accountless route.
    if (loginProof && route.accountRouteKind !== "EXISTING_CREDENTIAL") {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:LOGIN_PROOF_EXISTING_CREDENTIAL_ROUTE_REQUIRED");
    }
    // The e-mail-code step belongs to the existing credential's login only; a registration or accountless route has none.
    if (!loginProof && canary.loginEmailConfirmation && route.accountRouteKind !== "EXISTING_CREDENTIAL") {
      throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXISTING_CREDENTIAL_ROUTE_REQUIRED");
    }
    if (canary.maxRegistrationSubmissions !== (route.accountRouteKind === "FRESH_REGISTRATION" ? 1 : 0)) {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED");
    }
    // The default ceiling 1 of an omitted maxRegistrationSubmissions is not
    // registration authority over an unresolved predecessor: only an explicit
    // ceiling 1 may register another fresh identity there.
    const canarySite = evaluation.productionSites.find((site) => site.id === selected.site.id);
    const unresolvedPredecessors = canarySite ? unresolvedSubmittedRegistrationCount(canarySite) : 0;
    if (route.accountRouteKind === "FRESH_REGISTRATION" && !registrationCeilingExplicit
      && (!canarySite || unresolvedPredecessors > 0)) {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    }
    const acknowledgedRegistrationPredecessors = route.accountRouteKind === "FRESH_REGISTRATION"
      && registrationCeilingExplicit
      && canary.maxRegistrationSubmissions === 1
      && canarySite
      && unresolvedPredecessors > 0
      ? unresolvedSubmittedRegistrationAccountRefs(canarySite)
      : undefined;
    routeFence = projectCanaryRouteFence(route, loginProofRoute);
    const loginProofAccount = loginProofRoute && capability?.state === "existing"
      ? await this.loginProofRouteAccount(route.adapterVersionId!, selected.site.domain, capability.account)
      : undefined;
    const costForecast = await this.assertCanaryRouteCostReady(selected.site, route, canary);
    return Object.freeze({
      envelope: canary,
      siteId: selected.site.id,
      targetLinkId,
      route,
      routeFence,
      costForecast,
      ...(loginProofAccount ? { loginProofAccount } : {}),
      ...(acknowledgedRegistrationPredecessors?.length ? { acknowledgedRegistrationPredecessors } : {}),
    });
  }

  /**
   * F1: the cross-run placement-write guard, run at canary admission (before any run, conveyor or login exists) so a
   * doomed run is refused before its one LOGIN submit. Same check as PrismaMutationAdmission.admit (the second line):
   * any run's PREPARED / DISPATCHED / RECONCILIATION_REQUIRED PLACEMENT_WRITE on this site for this target row or any target
   * row with the same URL. Uses the (siteId, targetLinkId, status) index, bounded by the site's intents.
   */
  private async assertNoUnresolvedPlacementWrite(siteId: string, targetLink: { id: string; url: string } | undefined, prefix: string) {
    if (!targetLink) return;
    const unresolved = await this.prisma.placementMutationIntent.findFirst({
      where: { operation: "PLACEMENT_WRITE", siteId, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] },
        OR: [{ targetLinkId: targetLink.id }, { targetLink: { url: targetLink.url } }] },
      select: { id: true },
    });
    if (unresolved) throw new BadRequestException(`${prefix}:UNRESOLVED_PLACEMENT_WRITE_PRESENT`);
  }

  /**
   * Records one owner-approved additional recovery login for a submitted credential whose last recovery login stayed
   * unknown (account-recovery-reauthorization.ts). The same original-lineage eligibility a recovery admission runs is
   * checked first; the record then binds that lineage, the latest used recovery login, the request's key and the
   * running release. It writes the record and one AuditEvent, nothing else, and starts nothing.
   */
  async createAccountRecoveryReauthorization(projectId: string, userId: string | undefined, input: unknown) {
    if (!userId) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_ACTOR_REQUIRED");
    const request = normalizeCreateReauthorization(input);
    const project = await this.loadProjectForQualification(projectId);
    const eligibility = await this.assertSubmittedAccountRecoveryEligible(project, request.siteId, request.credentialId);
    const credential = await this.prisma.siteAccountCredential.findUnique({ where: { id: request.credentialId }, select: { mutationIntentId: true } });
    const created = await this.prisma.$transaction((tx) => createReauthorizationTx(tx, {
      ...request, projectId: project.id, approvedByUserId: userId,
      originalRegistrationIntentId: credential?.mutationIntentId ?? "", originalRunId: eligibility.originalRunId,
      runningReleaseSha: this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "", now: new Date(),
    }), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 });
    // The transaction wrote its own AuditEvent; the request needs no fallback http_request event.
    this.auditContext?.markWritten();
    return created;
  }

  async revokeAccountRecoveryReauthorization(projectId: string, authorizationId: string, userId: string | undefined, input: { reason?: unknown }) {
    if (!userId) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_ACTOR_REQUIRED");
    const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 1000 || /[\0\r\n]/u.test(reason)) throw new BadRequestException("ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:reason");
    const revoked = await this.prisma.$transaction((tx) => revokeReauthorizationTx(tx, { id: authorizationId, projectId, revokedByUserId: userId, reason, now: new Date() }));
    this.auditContext?.markWritten();
    return revoked;
  }

  async listAccountRecoveryReauthorizations(projectId: string) {
    const rows = await this.prisma.accountRecoveryReauthorization.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } });
    return rows.map(publicReauthorization);
  }

  /**
   * Records one owner-approved activation of a submitted credential's e-mail (account-activation-authorization.ts). The same
   * original-lineage eligibility a recovery admission runs is checked first; the record then binds that lineage, the exact
   * mail reservation lifecycle, the latest used recovery login, the request's key and the running release. It writes the
   * record and one AuditEvent, nothing else, and starts nothing.
   */
  async createAccountActivationAuthorization(projectId: string, userId: string | undefined, input: unknown) {
    if (!userId) throw new BadRequestException("ACCOUNT_ACTIVATION_AUTHORIZATION_ACTOR_REQUIRED");
    const request = normalizeCreateActivation(input);
    const project = await this.loadProjectForQualification(projectId);
    await this.assertSubmittedAccountRecoveryEligible(project, request.siteId, request.credentialId);
    const site = await this.prisma.site.findUnique({ where: { id: request.siteId }, select: { domain: true } });
    if (!site) throw new BadRequestException("ACCOUNT_ACTIVATION_AUTHORIZATION_INPUT_INVALID:siteId");
    const created = await this.prisma.$transaction((tx) => createActivationTx(tx, {
      ...request, projectId: project.id, domain: normalizeDomain(site.domain), approvedByUserId: userId,
      runningReleaseSha: this.config?.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "", now: new Date(),
    }), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30_000 });
    // The transaction wrote its own AuditEvent; the request needs no fallback http_request event.
    this.auditContext?.markWritten();
    return created;
  }

  async revokeAccountActivationAuthorization(projectId: string, authorizationId: string, userId: string | undefined, input: { reason?: unknown }) {
    if (!userId) throw new BadRequestException("ACCOUNT_ACTIVATION_AUTHORIZATION_ACTOR_REQUIRED");
    const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 1000 || /[\0\r\n]/u.test(reason)) throw new BadRequestException("ACCOUNT_ACTIVATION_AUTHORIZATION_INPUT_INVALID:reason");
    const revoked = await this.prisma.$transaction((tx) => revokeActivationTx(tx, { id: authorizationId, projectId, revokedByUserId: userId, reason, now: new Date() }));
    this.auditContext?.markWritten();
    return revoked;
  }

  async listAccountActivationAuthorizations(projectId: string) {
    const rows = await this.prisma.accountActivationAuthorization.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } });
    return rows.map(publicActivation);
  }

  /** U2 replay: one recovery conveyor per credential and project. A repeated
   * request returns that run instead of starting another login. */
  private async submittedAccountRecoveryReplay(
    projectId: string,
    request: Readonly<{ siteId: string; candidateId: string; accountRecovery: CandidateCanaryAccountRecovery | null }>,
  ) {
    // A keyed request replays only its own key. A keyless request is bound to
    // the credential's first recovery; a new attempt needs a new key.
    const { credentialId, requestKey } = request.accountRecovery!;
    const prior = await this.prisma.placementConveyor.findFirst({
      where: requestKey
        ? { projectRun: { projectId }, policy: { path: ["accountRecoveryRequestKey"], equals: requestKey } }
        : { projectRun: { projectId }, policy: { path: ["accountRecovery", "credentialId"], equals: credentialId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, status: true, policy: true, projectRun: true, attempts: { select: { siteId: true }, take: 1 } },
    });
    if (!prior?.projectRun) return null;
    const policy = prior.policy && typeof prior.policy === "object" && !Array.isArray(prior.policy) ? prior.policy as Record<string, unknown> : {};
    const fence = policy.routeFence as Record<string, unknown> | undefined;
    const marker = policy.accountRecovery as Record<string, unknown> | undefined;
    // A key replays only the mode it admitted: an activation key never replays as a login, nor the reverse.
    if (fence?.candidateId !== request.candidateId || prior.attempts[0]?.siteId !== request.siteId
      || requestKey && marker?.credentialId !== credentialId || (marker?.mode ?? "ACCOUNT_ONLY") !== request.accountRecovery!.mode) {
      throw new ConflictException("ACCOUNT_RECOVERY_NOT_ADMITTED:REPLAY_CONFLICT");
    }
    // The replay re-admits nothing, so it carries no new canary envelope.
    return { run: prior.projectRun, conveyorsCreated: 0, jobsCreated: 0, selected: [], rejected: [], canary: null, replayed: true as const, conveyorId: prior.id };
  }

  private async assertSubmittedAccountRecoveryEligible(
    project: SchedulableProject,
    siteId: string,
    credentialId: string,
  ): Promise<SubmittedAccountRecoverySelection> {
    const credential = await this.prisma.siteAccountCredential.findUnique({
      where: { id: credentialId },
      select: { ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE.accountCredentials.select, registrationAuthorityPlanHash: true, siteId: true },
    });
    const [mutation, originalAttempt, siteCredentials, runningSiteAttempt, unfinishedPlatformAccount] = await Promise.all([
      credential?.mutationIntentId ? this.prisma.placementMutationIntent.findUnique({
        where: { id: credential.mutationIntentId },
        select: { id: true, operation: true, status: true, reconciliationCode: true, settlementReceiptRef: true, siteId: true, runId: true, fulfillmentRef: true },
      }) : null,
      credential?.runId ? this.prisma.placementConveyorAttempt.findUnique({
        where: { platformRunId: credential.runId },
        select: { siteId: true, status: true, conveyor: { select: { projectRun: { select: { projectId: true } } } } },
      }) : null,
      this.prisma.siteAccountCredential.findMany({ where: { siteId }, select: { ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE.accountCredentials.select, registrationAuthorityPlanHash: true, siteId: true } }),
      this.prisma.placementConveyorAttempt.findFirst({ where: { siteId, status: "RUNNING" }, select: { id: true } }),
      this.prisma.platformAccount.findFirst({ where: { siteAccountCredentialId: credentialId, run: { finishedAt: null } }, select: { id: true } }),
    ]);
    const refusal = submittedAccountRecoveryRefusal({
      projectId: project.id,
      siteId,
      credential,
      mutation,
      expectedSettlementReceiptRef: mutation ? mutationReconciliationReceiptRef(mutation.id, "INDETERMINATE") : null,
      originalAttempt,
      siteCredentials,
      runningSiteAttempt: Boolean(runningSiteAttempt),
      unfinishedPlatformAccount: Boolean(unfinishedPlatformAccount),
    });
    if (refusal) throw new BadRequestException(`ACCOUNT_RECOVERY_NOT_ADMITTED:${refusal}`);
    return Object.freeze({ credentialId, originalRunId: credential!.runId! });
  }

  private async assertCandidateCanaryAdmitted(
    project: SchedulableProject,
    request: Readonly<{ siteId: string; candidateId: string; maxCaptchaSolves: number; maxRegistrationSubmissions?: 0 | 1; loginEmailConfirmation?: LoginEmailConfirmationCapability; accountRecovery: CandidateCanaryAccountRecovery | null }>,
  ): Promise<ProjectCanaryAdmission> {
    const candidate = await this.prisma.vNextAdapterCandidateDraft.findUnique({
      where: { id: request.candidateId },
      include: { site: { select: { id: true, domain: true, automationAllowed: true } } },
    });
    if (!candidate || candidate.siteId !== request.siteId || candidate.site?.id !== request.siteId) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:CANDIDATE_SITE_MISMATCH");
    }
    if (candidate.status !== VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:CANDIDATE_NOT_CANARY_ELIGIBLE");
    }
    if (!candidate.site.automationAllowed) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:SITE_AUTOMATION_NOT_ALLOWED");
    }

    const accountRecovery = request.accountRecovery
      ? {
        ...await this.assertSubmittedAccountRecoveryEligible(project, request.siteId, request.accountRecovery.credentialId),
        ...(request.accountRecovery.requestKey ? { requestKey: request.accountRecovery.requestKey } : {}),
        mode: request.accountRecovery.mode,
        ...(request.accountRecovery.mode === "ACTIVATION_ONLY" ? { reservationLifecycleId: request.accountRecovery.reservationLifecycleId } : {}),
      }
      : undefined;
    if (accountRecovery?.mode === "ACTIVATION_ONLY" && (!accountRecovery.requestKey || !accountRecovery.reservationLifecycleId)) {
      throw new ConflictException("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    }
    if (accountRecovery) {
      const contract = parseVNextAdapterCandidateDraft(candidate.contract);
      if (!contract || contract.accountRoute !== "ACCOUNT_REQUIRED" || contract.executor.kind !== "SEMANTIC_BROWSER"
        || contract.planningMode !== "STAGED" || !(contract.routes.LOGIN?.length || contract.routes.REGISTRATION?.length)) {
        throw new BadRequestException("ACCOUNT_RECOVERY_NOT_ADMITTED:CANDIDATE_NOT_STAGED_BROWSER_ACCOUNT_ROUTE");
      }
    }

    const domain = normalizeDomain(candidate.site.domain);
    const evaluation = await this.evaluateProjectSitePool(project, { domain, candidateCanarySiteId: request.siteId, accountRecovery });
    const selected = evaluation.selection.selected.find((entry) => entry.site.id === request.siteId);
    if (!selected) {
      const blocker = evaluation.rejected.find((entry) => entry.site.id === request.siteId)?.reason
        ?? (evaluation.remainingLinks === 0 ? "project_quota_already_reserved" : "site_not_in_current_project_pool");
      throw new BadRequestException(`CANDIDATE_CANARY_NOT_ADMITTED:${blocker}`);
    }
    if (!this.adapterResolver) throw new BadRequestException("Canonical adapter resolver is unavailable");
    const targetLinkId = evaluation.targetLinksForNextSlots[0]?.id;
    if (!targetLinkId) throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:target_link_slots_exhausted");
    await this.assertNoUnresolvedPlacementWrite(selected.site.id, project.targetLinks.find((link) => link.id === targetLinkId), "CANDIDATE_CANARY_NOT_ADMITTED");
    const capability = evaluation.accountCapabilities.get(selected.site.id);
    const route = await this.adapterResolver.resolveConveyorRoute({
      domain: selected.site.domain,
      siteId: selected.site.id,
      entityId: targetLinkId,
      automationAllowed: selected.site.automationAllowed,
      humanGates: [],
      existingAccountReady: capability?.state === "existing",
      existingCredentialAccessKind: capability?.state === "existing" ? capability.account.credentialAccessKind : undefined,
    });
    if (!isDirectCandidateRoute(route)) {
      throw new BadRequestException(`CANDIDATE_CANARY_NOT_ADMITTED:${route.route === "KNOWN" ? "VNEXT_CANDIDATE_ROUTE_REQUIRED" : route.reasonCode}`);
    }
    if (route.candidateId !== request.candidateId) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:CANDIDATE_ROUTE_CHANGED");
    }
    if (accountRecovery && (route.accountRouteKind !== "EXISTING_CREDENTIAL" || capability?.state !== "existing"
      || capability.account.credentialId !== accountRecovery.credentialId)) {
      throw new BadRequestException("ACCOUNT_RECOVERY_NOT_ADMITTED:ROUTE_NOT_EXISTING_CREDENTIAL");
    }
    if (request.loginEmailConfirmation) {
      // Same gates as the approved FULL_FLOW canary: the one bound browser credential, this site's host, an existing-credential route.
      if (capability?.state !== "existing") throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:ACCOUNT_NOT_BOUND");
      await assertLoginEmailConfirmationForCanary(request.loginEmailConfirmation, capability.account, selected.site, false);
      if (route.accountRouteKind !== "EXISTING_CREDENTIAL") throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXISTING_CREDENTIAL_ROUTE_REQUIRED");
    }
    const routeRegistrationCeiling = route.accountRouteKind === "FRESH_REGISTRATION" ? 1 as const : 0 as const;
    if (request.maxRegistrationSubmissions !== undefined && request.maxRegistrationSubmissions !== routeRegistrationCeiling) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED");
    }
    // Mirrors the approved canary: the route-derived ceiling 1 of an omitted
    // maxRegistrationSubmissions is not registration authority over an
    // unresolved predecessor; only an explicit ceiling 1 may register another
    // fresh identity there.
    const candidateSite = evaluation.productionSites.find((site) => site.id === selected.site.id);
    const unresolvedPredecessors = candidateSite ? unresolvedSubmittedRegistrationCount(candidateSite) : 0;
    if (route.accountRouteKind === "FRESH_REGISTRATION" && request.maxRegistrationSubmissions === undefined
      && (!candidateSite || unresolvedPredecessors > 0)) {
      throw new BadRequestException("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    }
    const acknowledgedRegistrationPredecessors = route.accountRouteKind === "FRESH_REGISTRATION"
      && request.maxRegistrationSubmissions === 1
      && candidateSite
      && unresolvedPredecessors > 0
      ? unresolvedSubmittedRegistrationAccountRefs(candidateSite)
      : undefined;
    const envelope = Object.freeze({
      authorityKind: "CANDIDATE_DRAFT" as const,
      domain: selected.site.domain,
      siteId: selected.site.id,
      candidateId: route.candidateId,
      candidateRef: route.candidateRef,
      candidateHash: route.candidateHash,
      targetLinkId,
      executionScope: "FULL_FLOW" as const,
      maxRegistrationSubmissions: routeRegistrationCeiling,
      maxCaptchaSolves: request.maxCaptchaSolves,
      maxPlacementMutations: 1 as const,
      perDomainAiBudgetUsd: projectCanaryAiBudget(undefined, "perDomainAiBudgetUsd"),
      globalAiBudgetUsd: projectCanaryAiBudget(undefined, "globalAiBudgetUsd"),
      maxBusinessRetries: 0 as const,
      ...(request.loginEmailConfirmation ? { loginEmailConfirmation: request.loginEmailConfirmation } : {}),
    });
    const costForecast = await this.assertCanaryRouteCostReady(selected.site, route, envelope);
    return Object.freeze({
      envelope,
      siteId: selected.site.id,
      targetLinkId,
      route,
      routeFence: projectRouteFence(route),
      costForecast,
      ...(accountRecovery ? { accountRecovery } : {}),
      ...(acknowledgedRegistrationPredecessors?.length ? { acknowledgedRegistrationPredecessors } : {}),
    });
  }

  private async assertJourneyDomainAdmitted(project: SchedulableProject, domain: string): Promise<ProjectJourneyAdmission> {
    const targetLinkId = project.targetLinks[0]?.id;
    if (!targetLinkId) throw new BadRequestException("JOURNEY_TARGET_LINK_REQUIRED");
    // DomainJourney owns discovery.  A new domain must not first pass the
    // old runnable-pool, permission, or quota filters before it can be
    // researched and classified.
    const site = await this.prisma.site.upsert({
      where: { domain },
      create: { domain, url: `https://${domain}`, automationAllowed: false },
      update: {},
      select: { id: true },
    });
    return Object.freeze({ domain, siteId: site.id, targetLinkId });
  }

  private async assertCanaryRouteCostReady(
    site: { requiresProxy?: boolean },
    route: ConveyorExecutionRoute,
    canary: ProjectCanaryAuthorityEnvelope,
  ) {
    const accountRouteKind = route.accountRouteKind;
    if (!accountRouteKind) throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_ROUTE_UNAVAILABLE");
    const requiresProxy = Boolean(site.requiresProxy);
    const proxyPools = requiresProxy ? (await this.prisma.proxyEndpoint.findMany({
      where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
      select: { pool: { select: { id: true, provider: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } },
      orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
      take: 1,
    })).flatMap((endpoint) => endpoint.pool ? [endpoint.pool] : []) : [];
    const mailboxRequired = accountRouteKind === "FRESH_REGISTRATION" ? route.mailboxRequired ?? null : false;
    const forecast = forecastProjectRouteCost({
      executorKind: route.semanticExecutorKind ?? "SEMANTIC_BROWSER",
      accountRouteKind,
      mailboxRequired,
      requiresProxy,
      proxyPools,
      maxCaptchaSolves: canary.maxCaptchaSolves,
      captchaProvider: this.config?.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase() || null,
    }, this.config);
    if (forecast.status === "BLOCKED") throw new BadRequestException(`CANARY_DOMAIN_NOT_ADMITTED:${forecast.blockers[0]}`);
    if (forecast.safeMaximumUsd === null || forecast.safeMaximumUsd > Math.min(canary.perDomainAiBudgetUsd, canary.globalAiBudgetUsd)) {
      throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:PROJECT_BUDGET_EXHAUSTED");
    }
    return forecast;
  }

  private async projectRouteCostForecast(
    site: { requiresProxy?: boolean },
    route: ConveyorExecutionRoute,
    maxCaptchaSolves: number,
  ) {
    const accountRouteKind = route.accountRouteKind;
    if (!accountRouteKind) return null;
    const requiresProxy = Boolean(site.requiresProxy);
    const proxyPools = requiresProxy ? (await this.prisma.proxyEndpoint.findMany({
      where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
      select: { pool: { select: { id: true, provider: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } },
      orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
      take: 1,
    })).flatMap((endpoint) => endpoint.pool ? [endpoint.pool] : []) : [];
    return forecastProjectRouteCost({
      executorKind: route.semanticExecutorKind ?? "SEMANTIC_BROWSER",
      accountRouteKind,
      mailboxRequired: accountRouteKind === "FRESH_REGISTRATION" ? route.mailboxRequired ?? null : false,
      requiresProxy,
      proxyPools,
      maxCaptchaSolves,
      captchaProvider: this.config?.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase() || null,
    }, this.config);
  }

  private async createProjectRun(
    projectId: string,
    userId?: string,
    budgetReservation?: { maxUsd: number; excludeCandidateAuthorityId?: string },
    expectedProjectUpdatedAt?: Date,
    domainPlan?: DomainBatchPlan,
    poolOwner?: { poolId: string; leaseToken: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      if (domainPlan) {
        const prior = await tx.projectRun.findUnique({ where: { domainPlanHash: domainPlan.previewHash } });
        if (prior) return { project: await this.loadProjectForQualification(projectId), run: prior };
      }
      const pool = await tx.placementPool.findFirst({ where: { projectId, status: { in: OPEN_POOL_STATUSES } } });
      if (pool && (!poolOwner || pool.id !== poolOwner.poolId)) throw new ConflictException("PROJECT_OWNED_BY_PLACEMENT_POOL");
      if (poolOwner && (!pool || pool.status !== "RUNNING" || pool.leaseToken !== poolOwner.leaseToken || !pool.leaseUntil || pool.leaseUntil <= new Date()
        || pool.deadlineAt <= new Date() || !domainPlan || parseDomainBatchPlan(pool.pendingPlan)?.previewHash !== domainPlan.previewHash)) throw new ConflictException("POOL_ADMISSION_FENCE_CHANGED");
      if (pool && Number(pool.allocatedUsd) + (domainPlan?.maximumUsd ?? 0) > (pool.config as unknown as PlacementPoolConfig).maximumUsd + 1e-7) throw new ConflictException("POOL_BUDGET_EXHAUSTED");
      const project = await tx.project.findUnique({
        where: { id: projectId },
        include: {
          targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER },
          stopLists: true,
          jobs: { include: { site: true, placement: true } }
        }
      });
      if (!project) throw new NotFoundException("Project not found");
      if (expectedProjectUpdatedAt && project.updatedAt.getTime() !== expectedProjectUpdatedAt.getTime()) {
        throw new BadRequestException("PROJECT_DEFINITION_CHANGED_AFTER_QUALIFICATION");
      }
      if (!NEW_RUN_PROJECT_STATUSES.has(project.status)) {
        const hint = project.status === ProjectStatus.paused ? "; use resume instead" : "";
        throw new BadRequestException(`Project cannot start a new run from status ${project.status}${hint}`);
      }

      if (budgetReservation) {
        const budget = await readProjectBudget(tx, {
          projectId,
          maximumUsd: project.maxBudgetUsd,
        });
        if (budgetReservation.maxUsd > budget.remainingUsd) {
          throw new BadRequestException("PROJECT_BUDGET_EXHAUSTED");
        }
      }

      const [runningAttempt, unresolvedMutationIntent] = await Promise.all([
        tx.placementConveyorAttempt.findFirst({
          where: {
            status: "RUNNING",
            conveyor: { projectRun: { projectId } },
          },
          select: { id: true },
        }),
        tx.placementMutationIntent.findFirst({
          where: {
            status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] },
            conveyorAttempt: { conveyor: { projectRun: { projectId } } },
          },
          select: { id: true },
        }),
      ]);
      if (runningAttempt || unresolvedMutationIntent) {
        throw new BadRequestException("PROJECT_EXECUTION_RECONCILIATION_PENDING");
      }

      const latestRun = await tx.projectRun.findFirst({
        where: { projectId },
        orderBy: { sequence: "desc" }
      });
      if (latestRun && ["completed", "manual_review", "insufficient_sites"].includes(project.status)) {
        await tx.projectRun.update({
          where: { id: latestRun.id },
          data: {
            status: project.status as ProjectRunStatus,
            ...(project.status === ProjectStatus.completed && !latestRun.completedAt ? { completedAt: new Date() } : {})
          }
        });
      }

      const now = new Date();
      const initialStatus = project.placementWorkflow === ProjectPlacementWorkflow.forum_approval
        ? ProjectRunStatus.planning
        : ProjectRunStatus.queued;
      const run = await tx.projectRun.create({
        data: {
          projectId,
          sequence: (latestRun?.sequence ?? 0) + 1,
          status: initialStatus,
          executionOwner: project.placementWorkflow === ProjectPlacementWorkflow.forum_approval ? "crowd" : "vnext",
          budgetMaxUsd: budgetReservation?.maxUsd ?? 0,
          ...(domainPlan ? { domainPlan: domainPlan as unknown as Prisma.InputJsonValue, domainPlanHash: domainPlan.previewHash } : {}),
          ...(pool ? { placementPoolId: pool.id } : {}),
          startedById: userId,
          startedAt: now
        }
      });
      await tx.project.update({
        where: { id: projectId },
        data: { status: initialStatus, startedAt: now, stoppedAt: null }
      });
      if (domainPlan) {
        for (const row of domainPlan.rows) await tx.domainJourney.upsert({
          where: { projectId_targetLinkId_siteId: { projectId, targetLinkId: row.targetLinkId, siteId: row.siteId } },
          create: { projectId, targetLinkId: row.targetLinkId, siteId: row.siteId, runId: run.id, status: "DISCOVERY_REQUIRED" },
          update: { runId: run.id, status: "DISCOVERY_REQUIRED", candidateId: null, failureCode: null },
        });
        await tx.projectRunSelectionDecision.createMany({ data: domainPlan.rows.map((row) => ({
          projectRunId: run.id, siteId: row.siteId, outcome: "selected" as const, reason: "domain_batch_frozen_plan",
          details: row as unknown as Prisma.InputJsonValue,
        })) });
      }
      if (pool && domainPlan) {
        await tx.placementPool.update({ where: { id: pool.id }, data: {
          pendingPlan: Prisma.DbNull,
          allocatedUsd: { increment: domainPlan.maximumUsd },
          examined: [...pool.examined as unknown as ExaminedDomain[], ...domainPlan.rows.map(({ siteId, domain }) => ({ siteId, domain, reason: "SCHEDULED" }))],
          lastReason: "BATCH_SCHEDULED",
        } });
      }
      return { project, run };
    });
  }

  private async resumeProjectRun(projectId: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const project = await tx.project.findUnique({
        where: { id: projectId },
        include: {
          targetLinks: { orderBy: PROJECT_TARGET_LINK_ORDER },
          stopLists: true,
          jobs: { include: { site: true, placement: true } }
        }
      });
      if (!project) throw new NotFoundException("Project not found");
      if (project.status !== ProjectStatus.paused) {
        throw new BadRequestException(`Project cannot resume from status ${project.status}`);
      }

      const pausedRun = await tx.projectRun.findFirst({
        where: { projectId, status: "paused" },
        orderBy: { sequence: "desc" }
      });
      if (!pausedRun) throw new BadRequestException("Paused project has no paused run");

      const awaitingCrowdApproval = project.placementWorkflow === ProjectPlacementWorkflow.forum_approval
        ? await tx.crowdPlacementPlan.count({
            where: {
              projectRunId: pausedRun.id,
              status: { in: ["awaiting_approval", "approved"] }
            }
          }) > 0
        : false;
      const resumedStatus = pausedRun.executionOwner === "vnext"
        ? ProjectRunStatus.queued
        : project.placementWorkflow === ProjectPlacementWorkflow.forum_approval
        ? awaitingCrowdApproval ? ProjectRunStatus.awaiting_approval : ProjectRunStatus.planning
        : ProjectRunStatus.queued;
      const run = await tx.projectRun.update({
        where: { id: pausedRun.id },
        data: { status: resumedStatus, pausedAt: null }
      });
      if (run.executionOwner === "vnext") {
        await resumeProjectRunConveyorsTx(tx, run.id, !run.domainPlan || Boolean(run.executionAdmittedAt));
      }
      await tx.project.update({ where: { id: projectId }, data: { status: resumedStatus } });
      await tx.placementPool.updateMany({ where: { projectId, status: "PAUSED" }, data: { status: "RUNNING", nextRunAt: new Date(), lastReason: null } });
      return { project, run };
    });
  }

  private async evaluateProjectSitePool(
    project: SchedulableProject,
    options: { domain?: string; domains?: string[]; candidateCanarySiteId?: string; loginProofAccountRef?: string; accountRecovery?: SubmittedAccountRecoverySelection } = {},
  ) {
    if (!this.placementReads) throw new BadRequestException("Canonical placement read model is unavailable");
    if (options.loginProofAccountRef !== undefined && options.accountRecovery !== undefined) {
      throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
    }
    const now = new Date();
    const placementSuccessPolicy = readPlacementSuccessPolicy();
    const allowPersistedPlacementOnly = allowsPersistedFallbackPlacement(placementSuccessPolicy);
    const poolWhere = buildProjectSitePoolWhere(project.placementPolicy, now, allowPersistedPlacementOnly);
    const [sites, existingConveyors, standaloneOpenAttempts, placementRows] = await Promise.all([
      this.prisma.site.findMany({
        where: options.domain ? { AND: [poolWhere, { domain: options.domain }] } : options.domains ? { domain: { in: options.domains } } : poolWhere,
        orderBy: [{ priority: "desc" }, { domain: "asc" }],
        include: {
          publicLinkSourceJob: { include: { placement: true } },
          placements: {
            select: {
              id: true,
              jobId: true,
              siteId: true,
              status: true,
              publicLinkClass: true,
              placedUrl: true,
              job: { select: { id: true, siteId: true, status: true, selectionReason: true } },
            },
          },
          ...(options.accountRecovery
            ? {
                ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE,
                accountCredentials: {
                  ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE.accountCredentials,
                  select: { ...PROJECT_ACCOUNT_CAPABILITY_INCLUDE.accountCredentials.select, registrationAuthorityPlanHash: true },
                },
              }
            : PROJECT_ACCOUNT_CAPABILITY_INCLUDE),
          anonymousEnrichments: {
            where: { blockedReason: { startsWith: "robots_" } },
            select: { blockedReason: true },
            take: 1,
          },
          scenarios: {
            select: {
              id: true,
              status: true,
              lastSmokeStatus: true,
              lastSmokeJobId: true,
              lastSmokeAt: true,
            },
          },
        },
      }),
      this.prisma.placementConveyor.findMany({
        where: { projectRun: { projectId: project.id } },
        include: {
          projectRun: { select: { status: true } },
          attempts: {
            orderBy: [{ inputIndex: "asc" }, { attemptNumber: "desc" }],
            include: {
              placementMutationIntents: { select: { id: true, status: true, operation: true } },
              platformRun: {
                select: {
                  events: {
                    where: { eventType: { in: [
                      "FULFILLMENT_CAPTCHA_AUTHORIZED",
                      "FULFILLMENT_CAPTCHA_SETTLED",
                      "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED",
                      "FULFILLMENT_CAPTCHA_HYDRATION_SETTLED",
                      "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED",
                      "FULFILLMENT_CAPTCHA_REVEAL_SETTLED",
                      "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT",
                      "FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED",
                      "FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED",
                    ] } },
                    select: { id: true, sequence: true, eventType: true, payload: true },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.placementConveyorAttempt.findMany({
        where: {
          status: { in: ["PENDING", "RUNNING"] },
          conveyor: { projectRunId: null, targetLink: { projectId: project.id } },
        },
        select: { id: true, siteId: true, domain: true, conveyor: { select: { targetLinkId: true } } },
      }),
      this.placementReads.list(project.id),
    ]);

    const poolRejections = sites.flatMap((site) => {
      const reason = projectPoolProductionBlocker(site);
      return reason ? [{ site, reason }] : [];
    });
    const productionSites = sites.filter((site) => !projectPoolProductionBlocker(site));
    // Only an explicit EXISTING_ACCOUNT_LOGIN_PROOF or accountRecovery authority evaluates its exact domain/site with the opt-in capability.
    const accountCapabilities = new Map(
      productionSites.map((site) => [site.id, options.loginProofAccountRef !== undefined && site.domain === options.domain
        ? resolveLoginProofAccountCapability(site, options.loginProofAccountRef)
        : options.accountRecovery && site.id === options.candidateCanarySiteId
        ? resolveSubmittedAccountRecoveryCapability(site, options.accountRecovery.credentialId, now)
        : resolveProjectAccountCapability(site)] as const),
    );
    const acceptedPlacementRows = placementRows.filter(
      (placement) => !isInternalHarnessSite(placement.site) && isExactPlacementAcceptedForPolicy(project.placementPolicy, placement),
    );
    const legacyReservationJobs = project.jobs.filter(
      (job) => job.sourceLane !== "VNEXT" && !isInternalHarnessSite(job.site) && ["queued", "running", "retrying"].includes(job.status),
    );
    const consumedJobs = project.jobs.filter(
      (job) => !isInternalHarnessSite(job.site) && isProjectJobSiteConsumed(job),
    );
    const reservedConveyors = existingConveyors.filter(isActiveProjectConveyorReservation);
    // The original indeterminate registration consumed its site. Only the
    // explicit recovery of that registration's credential may look past it.
    // A recovery proves one account and places nothing. Neither its own attempt
    // nor, once its credential is confirmed, the original registration attempt
    // it recovered consumes the site as a placement would. Any placement write,
    // evidence or placement intent keeps a site consumed.
    const recoveredRunIds = new Set(sites.flatMap((site) => (site.accountCredentials ?? []).flatMap((credential) =>
      credential.status === "confirmed" && credential.confirmedAt && credential.runId
        && existingConveyors.some((conveyor) => accountRecoveryConveyorCredentialId(conveyor) === credential.id
          && latestConveyorAttempt(conveyor)?.status === "TERMINAL" && latestConveyorAttempt(conveyor)?.accountProven === true)
        ? [credential.runId] : [])));
    const consumedConveyors = existingConveyors.filter((conveyor) => {
      const latest = latestConveyorAttempt(conveyor);
      return isProjectConveyorSiteConsumed(conveyor)
        && !(options.accountRecovery && latest?.platformRunId === options.accountRecovery.originalRunId
          && latest?.siteId === options.candidateCanarySiteId)
        && !(latest && isPlacementFreeTerminalAttempt(latest)
          && (accountRecoveryConveyorCredentialId(conveyor) !== null || Boolean(latest.platformRunId && recoveredRunIds.has(latest.platformRunId))));
    });
    const remainingLinks = Math.max(
      project.requiredLinks - acceptedPlacementRows.length - legacyReservationJobs.length - reservedConveyors.length,
      0,
    );
    const targetLinksForNextSlots = selectProjectTargetSlots({
      requiredLinks: project.requiredLinks,
      targetLinks: project.targetLinks,
      reservedTargetLinkIds: [
        ...acceptedPlacementRows.flatMap((placement) => placement.targetLink?.id ? [placement.targetLink.id] : []),
        ...legacyReservationJobs.flatMap((job) => job.targetLinkId ? [job.targetLinkId] : []),
        ...reservedConveyors.map((conveyor) => conveyor.targetLinkId),
      ],
      remainingLinks,
    });
    const currentTargetLinkId = targetLinksForNextSlots[0]?.id ?? null;
    const currentTargetStandaloneAttempts = standaloneOpenAttempts.filter(
      (attempt) => attempt.conveyor.targetLinkId === currentTargetLinkId,
    );
    const standaloneOpenSiteIds = new Set(currentTargetStandaloneAttempts.flatMap((attempt) => attempt.siteId ? [attempt.siteId] : []));
    const standaloneOpenDomains = new Set(currentTargetStandaloneAttempts.map((attempt) => attempt.domain));
    const executionBlockers = new Map(productionSites.map((site) => {
      const capability = accountCapabilities.get(site.id);
      let blocker: string | null = null;
      if (standaloneOpenSiteIds.has(site.id) || standaloneOpenDomains.has(site.domain)) {
        blocker = "unfinished_standalone_attempt";
      } else if (capability?.state === "blocked") {
        // A candidate canary's registration ceiling is derived from the route
        // (an explicit ceiling must match it). An ambiguous or unusable
        // confirmed account must not become a fresh registration there either.
        blocker = "reason" in capability ? capability.reason : "existing_account_capability_unresolved";
      } else if (capability?.state === "fresh") {
        blocker = structuredReadonlyAdmissionBlocker(site, now);
      }
      return [site.id, blocker] as const;
    }));
    const executableProductionSites = productionSites.filter((site) => !executionBlockers.get(site.id));
    const toCandidate = (site: (typeof productionSites)[number]) => ({
      id: site.id,
      domain: site.domain,
      status: site.status,
      supportsAnchor: site.supportsAnchor,
      supportsDescription: site.supportsDescription,
      requiresEmail: site.requiresEmail,
      requiresProxy: site.requiresProxy,
      automationAllowed: site.automationAllowed,
      publicLinkClass: site.publicLinkClass,
      disabledUntil: site.disabledUntil,
      executorType: site.executorType,
      priority: site.priority,
      permissionEvidenceId: undefined,
      candidateCanaryEligible: site.id === options.candidateCanarySiteId,
    });
    const selection = remainingLinks > 0 && targetLinksForNextSlots.length > 0
      ? selectSitesForProject({
          requiredCount: executableProductionSites.length,
          targetLinks: targetLinksForNextSlots.map((targetLink) => ({
            url: targetLink.url,
            anchor: targetLink.anchor,
            description: targetLink.description,
            linkFormat: targetLink.linkFormat,
          })),
          sites: executableProductionSites.map(toCandidate),
          stopDomains: project.stopLists.map((entry) => entry.value),
          alreadyUsedSiteIds: Array.from(new Set([
            ...acceptedPlacementRows.map((placement) => placement.siteId),
            ...legacyReservationJobs.map((job) => job.siteId),
            ...consumedJobs.map((job) => job.siteId),
            ...consumedConveyors.flatMap((conveyor) => latestConveyorAttempt(conveyor)?.siteId ? [latestConveyorAttempt(conveyor)!.siteId!] : []),
          ])),
          placementPolicy: project.placementPolicy,
          allowPersistedPlacementOnly,
        })
      : {
          selected: [],
          rejected: executableProductionSites.map((site) => ({
            site: toCandidate(site),
            reason: remainingLinks === 0 ? "project_quota_already_reserved" : "target_link_slots_exhausted",
          })),
        };
    const rejected = [
      ...selection.rejected,
      ...poolRejections.map(({ site, reason }) => ({ site: toCandidate(site), reason })),
      ...productionSites
        .flatMap((site) => executionBlockers.get(site.id) ? [{ site: toCandidate(site), reason: executionBlockers.get(site.id)! }] : []),
    ];
    return {
      sites,
      existingConveyors,
      standaloneOpenAttempts,
      placementRows,
      productionSites,
      accountCapabilities,
      executableProductionSites,
      acceptedPlacementRows,
      legacyReservationJobs,
      consumedJobs,
      reservedConveyors,
      consumedConveyors,
      remainingLinks,
      targetLinksForNextSlots,
      selection,
      rejected,
    };
  }

  private async scheduleProjectRun(
    project: SchedulableProject,
    run: ProjectRunRecord,
    userId?: string,
    auditAction: "project.start" | "project.resume" | "project.candidate_canary.start" = "project.start",
    canaryAdmission: ProjectCanaryAdmission | null = null,
    journeyAdmission: ProjectJourneyAdmission | null = null,
  ) {
    if (!this.conveyors) throw new BadRequestException("Canonical placement engine is unavailable");
    if (journeyAdmission) {
      const targetLink = project.targetLinks.find((entry) => entry.id === journeyAdmission.targetLinkId);
      if (!targetLink) throw new BadRequestException("JOURNEY_TARGET_LINK_REQUIRED");
      // Research has no prepared conveyor yet. DomainJourney admits execution
      // only after it has constructed and submitted the exact route.
      const updatedRun = await this.finalizeProjectRunScheduling(project.id, run.id, "queued", [{
        projectRunId: run.id,
        siteId: journeyAdmission.siteId,
        outcome: "selected",
        reason: "domain_journey_discovery",
        details: { targetLinkId: targetLink.id },
      }], { deferAdmission: true });
      if (!this.journeys) throw new BadRequestException("DOMAIN_JOURNEY_UNAVAILABLE");
      if (["queued", "running"].includes(updatedRun.status)) await this.journeys.advance({
        projectId: project.id,
        targetLinkId: targetLink.id,
        siteId: journeyAdmission.siteId,
        domain: journeyAdmission.domain,
        runId: run.id,
        actorId: userId,
      });
      await this.audit.write({
        userId,
        action: auditAction,
        entity: "project",
        entityId: project.id,
        metadata: {
          projectRunId: run.id,
          sequence: run.sequence,
          conveyorsCreated: 0,
          jobsCreated: 0,
          journeyDomain: journeyAdmission.domain,
          reason: "domain_journey_discovery_queued",
        },
      });
      return { run: updatedRun, conveyorsCreated: 0, jobsCreated: 0, selected: [], rejected: [] };
    }
    const evaluation = canaryAdmission
      ? await this.evaluateProjectSitePool(project, { domain: canaryAdmission.envelope.domain, candidateCanarySiteId: canaryAdmission.siteId,
        ...(canaryAdmission.envelope.authorityKind === "EXISTING_ACCOUNT_LOGIN_PROOF" ? { loginProofAccountRef: canaryAdmission.envelope.accountRef } : {}),
        ...(canaryAdmission.accountRecovery ? { accountRecovery: canaryAdmission.accountRecovery } : {}) })
      : await this.evaluateProjectSitePool(project);
    const {
      existingConveyors,
      accountCapabilities,
      productionSites,
      legacyReservationJobs,
      reservedConveyors,
      remainingLinks,
      targetLinksForNextSlots,
      selection,
      rejected,
    } = evaluation;
    if (remainingLinks === 0) {
      const hasRunning = legacyReservationJobs.some((job) => job.status === "running")
        || reservedConveyors.some((conveyor) => latestConveyorAttempt(conveyor)?.status === "RUNNING");
      const hasPending = legacyReservationJobs.some((job) => ["queued", "retrying"].includes(job.status))
        || reservedConveyors.some((conveyor) => latestConveyorAttempt(conveyor)?.status === "PENDING");
      const nextStatus = hasRunning ? "running" : hasPending ? "queued" : "completed";
      const updatedRun = await this.finalizeProjectRunScheduling(project.id, run.id, nextStatus, []);
      await this.audit.write({
        userId,
        action: auditAction,
        entity: "project",
        entityId: project.id,
        metadata: { projectRunId: run.id, sequence: run.sequence, conveyorsCreated: 0, jobsCreated: 0, rejected: 0, reason: "required_links_already_reserved" }
      });
      return {
        run: updatedRun,
        conveyorsCreated: 0,
        jobsCreated: 0,
        selected: [],
        rejected: []
      };
    }
    if (targetLinksForNextSlots.length === 0) {
      const updatedRun = await this.finalizeProjectRunScheduling(project.id, run.id, "insufficient_sites", []);
      await this.audit.write({
        userId,
        action: auditAction,
        entity: "project",
        entityId: project.id,
        metadata: {
          projectRunId: run.id,
          sequence: run.sequence,
          conveyorsCreated: 0,
          jobsCreated: 0,
          rejected: 0,
          reason: "target_link_slots_exhausted"
        }
      });
      return {
        run: updatedRun,
        conveyorsCreated: 0,
        jobsCreated: 0,
        selected: [],
        rejected: []
      };
    }

    if (canaryAdmission) {
      const selected = selection.selected.find((entry) => entry.site.id === canaryAdmission.siteId);
      if (!selected) {
        const blocker = rejected.find((entry) => entry.site.id === canaryAdmission.siteId)?.reason ?? "site_not_in_current_project_pool";
        throw new BadRequestException(`CANARY_DOMAIN_NOT_ADMITTED:${blocker}`);
      }
      if (targetLinksForNextSlots[0]?.id !== canaryAdmission.targetLinkId) {
        throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:TARGET_LINK_COMPOSITION_CHANGED");
      }
    }
    const currentRunConveyors = existingConveyors.filter((conveyor) => conveyor.projectRunId === run.id);
    let nextSlot = currentRunConveyors.reduce((maximum, conveyor) => Math.max(maximum, conveyor.projectRunSlot ?? -1), -1) + 1;
    const requestedForSlots = (canaryAdmission
      ? selection.selected.filter((entry) => entry.site.id === canaryAdmission.siteId)
      : selection.selected
    ).slice(0, canaryAdmission ? 1 : targetLinksForNextSlots.length);
    if (!this.adapterResolver && !canaryAdmission) throw new BadRequestException("Canonical adapter resolver is unavailable");
    const routeResults = await Promise.all(requestedForSlots.map(async (selected, index) => {
      if (canaryAdmission) return { selected, route: canaryAdmission.route, targetLink: targetLinksForNextSlots[index]!, costForecast: canaryAdmission.costForecast };
      const targetLink = targetLinksForNextSlots[index]!;
      const capability = accountCapabilities.get(selected.site.id);
      const route = await this.adapterResolver!.resolveConveyorRoute({
        domain: selected.site.domain,
        siteId: selected.site.id,
        entityId: targetLink.id,
        automationAllowed: selected.site.automationAllowed,
        humanGates: [],
        existingAccountReady: capability?.state === "existing",
        existingCredentialAccessKind: capability?.state === "existing" ? capability.account.credentialAccessKind : undefined,
      });
      const costForecast = isRoutableVNextProjectRoute(route)
        ? await this.projectRouteCostForecast(selected.site, route, 1)
        : null;
      return { selected, route, targetLink, costForecast };
    }));
    const routable: typeof routeResults = [];
    const routeRejected: Array<{ site: (typeof routeResults)[number]["selected"]["site"]; reason: string }> = [];
    let remainingRunBudgetUsd = Number(run.budgetMaxUsd);
    for (const entry of routeResults) {
      if (!canaryAdmission && !isRoutableVNextProjectRoute(entry.route)) {
        routeRejected.push({ site: entry.selected.site, reason: entry.route.route === "KNOWN" ? "VNEXT_SEMANTIC_ADAPTER_REQUIRED" : entry.route.reasonCode });
        continue;
      }
      // A site-pool start carries no explicit registration authority. An
      // unresolved, actually submitted or dispatched predecessor may have
      // created the account, so it never becomes a fresh registration here.
      const poolSite = productionSites.find((site) => site.id === entry.selected.site.id);
      if (!canaryAdmission && entry.route.accountRouteKind === "FRESH_REGISTRATION" && (!poolSite || unresolvedSubmittedRegistrationCount(poolSite) > 0)) {
        routeRejected.push({ site: entry.selected.site, reason: "PROJECT_ACCOUNT_PREDECESSOR_UNRESOLVED" });
        continue;
      }
      if (!entry.costForecast || entry.costForecast.status !== "READY" || entry.costForecast.safeMaximumUsd === null) {
        routeRejected.push({ site: entry.selected.site, reason: entry.costForecast?.blockers[0] ?? "PROJECT_PROVIDER_COST_FORECAST_REQUIRED" });
        continue;
      }
      if (!canaryAdmission && entry.costForecast.safeMaximumUsd > remainingRunBudgetUsd) {
        routeRejected.push({ site: entry.selected.site, reason: "PROJECT_BUDGET_EXHAUSTED" });
        continue;
      }
      routable.push(entry);
      remainingRunBudgetUsd = Math.max(0, remainingRunBudgetUsd - entry.costForecast.safeMaximumUsd);
    }
    const selectedForSlots = routable.map((entry) => entry.selected);
    const rejectedForRun = [
      ...(canaryAdmission ? rejected.filter((entry) => entry.site.id === canaryAdmission.siteId) : rejected),
      ...routeRejected,
    ];
    const createdConveyors: Array<{ id: string; siteId: string; targetLinkId: string; slot: number; status: string }> = [];
    for (const entry of routable) {
      const { selected, route, targetLink } = entry;
      const slot = nextSlot++;
      const accountCapability = accountCapabilities.get(selected.site.id);
      const existingAccount = canaryAdmission?.loginProofAccount
        ?? (route.accountRouteKind === "EXISTING_CREDENTIAL" && accountCapability?.state === "existing"
          ? projectRouteExistingAccount(route, accountCapability.account)
          : null);
      const accountRecovery = canaryAdmission?.accountRecovery;
      if (accountRecovery && existingAccount?.credentialId !== accountRecovery.credentialId) {
        throw new BadRequestException("ACCOUNT_RECOVERY_NOT_ADMITTED:ROUTE_NOT_EXISTING_CREDENTIAL");
      }
      const conveyor = await this.conveyors.submitProject(
        {
          domains: [selected.site.domain],
          targetLinkId: targetLink.id,
          executionScope: canaryAdmission?.envelope.executionScope ?? "FULL_FLOW",
          allowedEffects: "LIVE",
          ...(canaryAdmission ? {
            perDomainAiBudgetUsd: canaryAdmission.envelope.perDomainAiBudgetUsd,
            globalAiBudgetUsd: canaryAdmission.envelope.globalAiBudgetUsd,
            maxRegistrationSubmissions: canaryAdmission.envelope.maxRegistrationSubmissions,
            // The bounded candidate canary is authorised for ONE attempt on ONE site. Cap it on the conveyor so the
            // automatic transient-retry successor can never be created, rather than relying on an operator stopping the
            // project in time. Set ONLY on this path: the ordinary project branch below is deliberately untouched.
            maxTotalAttemptsPerDomain: 1,
            maxCaptchaSolves: canaryAdmission.envelope.maxCaptchaSolves,
          } : {
            perDomainAiBudgetUsd: Math.max(.01, entry.costForecast!.safeMaximumUsd!),
            globalAiBudgetUsd: Math.max(.01, entry.costForecast!.safeMaximumUsd!),
            maxCaptchaSolves: 1,
          }),
          routeFence: canaryAdmission?.routeFence ?? projectRouteFence(route),
          ...(existingAccount ? { existingAccounts: [existingAccount] } : {}),
          ...(canaryAdmission?.envelope.loginEmailConfirmation
            ? { loginEmailConfirmation: canaryAdmission.envelope.loginEmailConfirmation } : {}),
          ...(accountRecovery ? { accountRecovery: accountRecovery.mode === "ACTIVATION_ONLY"
            ? { credentialId: accountRecovery.credentialId, mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: accountRecovery.reservationLifecycleId! }
            : { credentialId: accountRecovery.credentialId, mode: "ACCOUNT_ONLY" as const } } : {}),
          ...(accountRecovery?.requestKey ? { accountRecoveryRequestKey: accountRecovery.requestKey } : {}),
          ...(canaryAdmission?.acknowledgedRegistrationPredecessors?.length
            ? { acknowledgedRegistrationPredecessors: canaryAdmission.acknowledgedRegistrationPredecessors } : {}),
        },
        `project-run:${run.id}:slot:${slot}`,
        userId,
        { projectRunId: run.id, slot },
        entry.costForecast!,
      );
      createdConveyors.push({ id: conveyor.id, siteId: selected.site.id, targetLinkId: targetLink.id, slot, status: conveyor.status });
    }

    const selectedSiteIds = new Set(createdConveyors.map((conveyor) => conveyor.siteId));
    const decisions: Prisma.ProjectRunSelectionDecisionCreateManyInput[] = [
      ...selectedForSlots
        .filter((selected) => selectedSiteIds.has(selected.site.id))
        .map((selected) => {
          const conveyor = createdConveyors.find((entry) => entry.siteId === selected.site.id)!;
          return {
          projectRunId: run.id,
          siteId: selected.site.id,
          outcome: "selected" as const,
          reason: selected.reason ?? "canonical_vnext_conveyor",
          details: {
            targetLinkId: conveyor.targetLinkId,
            fallbackAction: selected.fallbackAction,
          }
        }}),
      ...rejectedForRun.map((rejected) => ({
        projectRunId: run.id,
        siteId: rejected.site.id,
        outcome: "rejected" as const,
        reason: rejected.reason
      }))
    ];
    const nextStatus = createdConveyors.some((conveyor) => conveyor.status === "ADMISSION_PENDING") ? "queued" : "insufficient_sites";
    const updatedRun = await this.finalizeProjectRunScheduling(project.id, run.id, nextStatus, decisions);

    // A recovery proves one account and stops; it is not a placement journey.
    if (!canaryAdmission?.accountRecovery) await Promise.all(routeResults.map(async ({ selected, targetLink }) => {
      const capability = accountCapabilities.get(selected.site.id);
      await this.journeys?.advance({
        projectId: project.id,
        targetLinkId: targetLink.id,
        siteId: selected.site.id,
        domain: selected.site.domain,
        runId: run.id,
        actorId: userId,
        existingAccountReady: capability?.state === "existing",
      });
    }));

    await this.audit.write({
      userId,
      action: auditAction,
      entity: "project",
      entityId: project.id,
      metadata: {
        projectRunId: run.id,
        sequence: run.sequence,
        conveyorsCreated: createdConveyors.length,
        jobsCreated: createdConveyors.length,
        legacyJobsCreated: 0,
        rejected: rejectedForRun.length,
        ...(canaryAdmission ? { canary: { ...publicCanaryEnvelope(canaryAdmission.envelope), route: canaryAdmission.route } } : {}),
      }
    });

    return {
      run: updatedRun,
      conveyorsCreated: createdConveyors.length,
      // Transitional API compatibility: this is the admitted operation count,
      // not proof that a legacy Job row was created.
      jobsCreated: createdConveyors.length,
      selected: selectedForSlots.filter((selected) => selectedSiteIds.has(selected.site.id)),
      rejected: rejectedForRun,
      ...(canaryAdmission ? { canary: { ...publicCanaryEnvelope(canaryAdmission.envelope), route: canaryAdmission.route } } : {}),
    };
  }

  private async finalizeProjectRunScheduling(
    projectId: string,
    projectRunId: string,
    nextStatus: "queued" | "running" | "completed" | "insufficient_sites",
    decisions: Prisma.ProjectRunSelectionDecisionCreateManyInput[],
    options: { deferAdmission?: boolean } = {},
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const currentRun = await tx.projectRun.findUnique({ where: { id: projectRunId } });
      if (!currentRun) throw new NotFoundException("Project run not found");
      if (decisions.length) {
        await tx.projectRunSelectionDecision.createMany({ data: decisions, skipDuplicates: true });
      }
      if (!["queued", "running"].includes(currentRun.status)) return currentRun;

      const updatedRun = await tx.projectRun.update({
        where: { id: projectRunId },
        data: {
          status: nextStatus,
          ...(!options.deferAdmission ? { executionAdmittedAt: currentRun.executionAdmittedAt ?? new Date() } : {}),
          ...(nextStatus === "completed" ? { completedAt: new Date() } : {})
        }
      });
      if (!options.deferAdmission) await tx.placementConveyor.updateMany({
        where: { projectRunId, status: "ADMISSION_PENDING" },
        data: { status: "RUNNING" },
      });
      await tx.project.update({ where: { id: projectId }, data: { status: nextStatus } });
      return updatedRun;
    });
    if (!options.deferAdmission && ["queued", "running"].includes(updated.status)) {
      await this.conveyors?.scheduleProjectRun(projectRunId);
    }
    return updated;
  }

  private async failProjectRunScheduling(run: ProjectRunRecord, userId: string | undefined, error: unknown) {
    await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, run.projectId);
      const currentRun = await tx.projectRun.findUnique({ where: { id: run.id } });
      if (!currentRun || !["planning", "awaiting_approval", "queued", "running"].includes(currentRun.status)) return;
      const now = new Date();
      if (currentRun.executionOwner === "vnext") {
        await stopProjectRunConveyorsTx(tx, run.id, now);
      }
      await tx.projectRun.update({
        where: { id: run.id },
        data: {
          status: "manual_review",
          ...(currentRun.executionOwner === "vnext" ? { executionReconciledAt: now } : {}),
        },
      });
      await tx.project.updateMany({
        where: { id: run.projectId, status: { in: ["planning", "awaiting_approval", "queued", "running"] } },
        data: { status: "manual_review" }
      });
    });
    await this.audit.write({
      userId,
      action: "project.run_scheduling_failed",
      entity: "project",
      entityId: run.projectId,
      metadata: {
        projectRunId: run.id,
        sequence: run.sequence,
        reason: error instanceof Error ? error.message : String(error)
      }
    });
  }
}

const PROJECT_CANARY_MAX_CAPTCHA_SOLVES = 5;

function normalizeStartCandidateCanary(input: StartCandidateCanaryDto | null | undefined) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequestException("Invalid candidate canary body");
  const body = input as unknown as Record<string, unknown>;
  if (body.accountRecovery !== undefined && (
    body.loginEmailConfirmation !== undefined
    || body.authorityKind !== undefined
    || body.accountRef !== undefined
    || body.executionScope === "ACCOUNT_PROOF"
  )) {
    throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
  }
  const allowedFields = new Set(["siteId", "candidateId", "maxCaptchaSolves", "maxRegistrationSubmissions", "loginEmailConfirmation", "accountRecovery"]);
  const unknownFields = Object.keys(body).filter((key) => !allowedFields.has(key));
  if (unknownFields.length) throw new BadRequestException(`Unsupported candidate canary fields: ${unknownFields.join(", ")}`);
  if (typeof body.siteId !== "string" || !body.siteId.trim() || body.siteId.length > 200) {
    throw new BadRequestException("siteId must be one exact site id");
  }
  if (typeof body.candidateId !== "string" || !body.candidateId.trim() || body.candidateId.length > 200) {
    throw new BadRequestException("candidateId must be one exact candidate id");
  }
  const rawMaxCaptchaSolves = body.maxCaptchaSolves === undefined ? 0 : body.maxCaptchaSolves;
  if (typeof rawMaxCaptchaSolves !== "number" || !Number.isInteger(rawMaxCaptchaSolves) || rawMaxCaptchaSolves < 0 || rawMaxCaptchaSolves > PROJECT_CANARY_MAX_CAPTCHA_SOLVES) {
    throw new BadRequestException(`maxCaptchaSolves must be an integer between 0 and ${PROJECT_CANARY_MAX_CAPTCHA_SOLVES}`);
  }
  const maxCaptchaSolves = rawMaxCaptchaSolves;
  const maxRegistrationSubmissions = body.maxRegistrationSubmissions;
  if (maxRegistrationSubmissions !== undefined && maxRegistrationSubmissions !== 0 && maxRegistrationSubmissions !== 1) {
    throw new BadRequestException("maxRegistrationSubmissions must be exactly 0 or 1");
  }
  const accountRecovery = normalizeCandidateCanaryAccountRecovery(body.accountRecovery);
  if (accountRecovery && maxCaptchaSolves !== 0) throw new BadRequestException("accountRecovery requires maxCaptchaSolves 0");
  if (accountRecovery && maxRegistrationSubmissions !== undefined && maxRegistrationSubmissions !== 0) {
    throw new BadRequestException("accountRecovery requires maxRegistrationSubmissions 0");
  }
  // The candidate's host is known only at admission, which checks it; here: strict parse and not yet expired.
  const loginEmailConfirmation = body.loginEmailConfirmation === undefined ? undefined : parseCanaryLoginEmailConfirmation(body.loginEmailConfirmation);
  return Object.freeze({
    siteId: body.siteId.trim(),
    candidateId: body.candidateId.trim(),
    maxCaptchaSolves,
    accountRecovery,
    ...(maxRegistrationSubmissions === undefined ? {} : { maxRegistrationSubmissions }),
    ...(loginEmailConfirmation ? { loginEmailConfirmation } : {}),
  });
}

function normalizeCandidateCanaryAccountRecovery(value: unknown): Readonly<{ credentialId: string; requestKey: string | null; mode: "ACCOUNT_ONLY" | "ACTIVATION_ONLY"; reservationLifecycleId?: string }> | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("accountRecovery must be an object");
  const record = value as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((key) => key !== "credentialId" && key !== "requestKey" && key !== "mode");
  if (unknownFields.length) throw new BadRequestException(`Unsupported accountRecovery fields: ${unknownFields.join(", ")}`);
  if (typeof record.credentialId !== "string" || !bodyStringSafe(record.credentialId)) {
    throw new BadRequestException("accountRecovery.credentialId must be one exact credential id");
  }
  if (record.requestKey !== undefined && (typeof record.requestKey !== "string" || record.requestKey.trim().length < 8 || record.requestKey.length > 200 || /[\r\n\0]/u.test(record.requestKey))) {
    throw new BadRequestException("accountRecovery.requestKey must contain 8-200 safe characters");
  }
  if (record.mode !== undefined && record.mode !== "ACCOUNT_ONLY" && record.mode !== "ACTIVATION_ONLY") {
    throw new BadRequestException("accountRecovery.mode must be ACCOUNT_ONLY or ACTIVATION_ONLY");
  }
  const mode = record.mode === "ACTIVATION_ONLY" ? "ACTIVATION_ONLY" as const : "ACCOUNT_ONLY" as const;
  const requestKey = typeof record.requestKey === "string" ? record.requestKey.trim() : null;
  if (mode === "ACTIVATION_ONLY" && !requestKey) throw new BadRequestException("accountRecovery.requestKey is required for ACTIVATION_ONLY");
  return Object.freeze({ credentialId: record.credentialId.trim(), requestKey, mode });
}

function bodyStringSafe(value: string) {
  return Boolean(value.trim()) && value.length <= 200 && !/[\r\n\0]/u.test(value);
}

/** True only when the operator stated the approved canary's registration ceiling. */
function projectCanaryRegistrationCeilingExplicit(input: StartProjectDto | null | undefined) {
  const canary = input && typeof input === "object" ? (input as Record<string, unknown>).canary : undefined;
  return Boolean(canary && typeof canary === "object" && !Array.isArray(canary)
    && (canary as Record<string, unknown>).maxRegistrationSubmissions !== undefined);
}

function normalizeProjectCanaryEnvelope(input: StartProjectDto | null | undefined): ProjectCanaryEnvelope | null {
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input)) throw new BadRequestException("Invalid project start body");
  const body = input as Record<string, unknown>;
  if (body.accountRecovery !== undefined) throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
  const unknownBodyFields = Object.keys(body).filter((key) => key !== "canary" && key !== "journeyDomain");
  if (unknownBodyFields.length) throw new BadRequestException(`Unsupported project start fields: ${unknownBodyFields.join(", ")}`);
  if (!("canary" in body)) return null;
  const raw = body.canary;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequestException("canary must be an object");
  const canary = raw as Record<string, unknown>;
  if (canary.accountRecovery !== undefined) throw new BadRequestException(ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE);
  const allowedFields = new Set([
    "authorityKind",
    "domain",
    "adapterVersionId",
    "targetLinkId",
    "perDomainAiBudgetUsd",
    "globalAiBudgetUsd",
    "maxRegistrationSubmissions",
    "maxCaptchaSolves",
    "maxPlacementMutations",
    "maxBusinessRetries",
    "accountRef",
    "loginEmailConfirmation",
  ]);
  const unknownFields = Object.keys(canary).filter((key) => !allowedFields.has(key));
  if (unknownFields.length) throw new BadRequestException(`Unsupported canary fields: ${unknownFields.join(", ")}`);
  if (typeof canary.domain !== "string" || canary.domain.includes("://") || /[/?#]/u.test(canary.domain)) {
    throw new BadRequestException("canary.domain must be one bare domain");
  }
  const domain = normalizeDomain(canary.domain);
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)) {
    throw new BadRequestException("canary.domain must be one valid domain");
  }
  const authorityKind = canary.authorityKind === undefined ? "APPROVED_ADAPTER" : canary.authorityKind;
  if (authorityKind !== "APPROVED_ADAPTER" && authorityKind !== "EXISTING_ACCOUNT_LOGIN_PROOF") throw new BadRequestException("canary.authorityKind is invalid");
  const loginProof = authorityKind === "EXISTING_ACCOUNT_LOGIN_PROOF";
  if (!loginProof && canary.accountRef !== undefined) throw new BadRequestException("canary.accountRef requires EXISTING_ACCOUNT_LOGIN_PROOF");
  if (loginProof && (typeof canary.accountRef !== "string" || !/^account-ref:[a-f0-9]{64}$/u.test(canary.accountRef))) {
    throw new BadRequestException("canary.accountRef must be one exact account-ref");
  }
  if (typeof canary.adapterVersionId !== "string" || !canary.adapterVersionId.trim() || canary.adapterVersionId.length > 200) {
    throw new BadRequestException("canary.adapterVersionId must be one exact adapter version id");
  }
  if (typeof canary.targetLinkId !== "string" || !canary.targetLinkId.trim() || canary.targetLinkId.length > 200) {
    throw new BadRequestException("canary.targetLinkId must be one exact target link id");
  }
  const targetLinkId = canary.targetLinkId.trim();
  // A start carrying the e-mail-code capability is an existing-credential start: its registration ceiling defaults to 0.
  const capabilityStart = canary.loginEmailConfirmation !== undefined;
  const maxRegistrationSubmissions = canary.maxRegistrationSubmissions === undefined ? (loginProof || capabilityStart ? 0 : 1) : canary.maxRegistrationSubmissions;
  if (maxRegistrationSubmissions !== 0 && maxRegistrationSubmissions !== 1) throw new BadRequestException("canary.maxRegistrationSubmissions must be exactly 0 or 1");
  if (loginProof && maxRegistrationSubmissions !== 0) throw new BadRequestException("canary.maxRegistrationSubmissions is fixed at 0");
  if (!loginProof && capabilityStart && maxRegistrationSubmissions !== 0) throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:REGISTRATION_ROUTE");
  const rawMaxCaptchaSolves = canary.maxCaptchaSolves === undefined ? 0 : canary.maxCaptchaSolves;
  if (typeof rawMaxCaptchaSolves !== "number" || !Number.isInteger(rawMaxCaptchaSolves) || rawMaxCaptchaSolves < 0 || rawMaxCaptchaSolves > PROJECT_CANARY_MAX_CAPTCHA_SOLVES) throw new BadRequestException(`canary.maxCaptchaSolves must be an integer between 0 and ${PROJECT_CANARY_MAX_CAPTCHA_SOLVES}`);
  if (loginProof && rawMaxCaptchaSolves !== 0) throw new BadRequestException("canary.maxCaptchaSolves is fixed at 0");
  const maxCaptchaSolves = rawMaxCaptchaSolves;
  assertFixedCanaryBound(canary, "maxPlacementMutations", loginProof ? 0 : 1);
  assertFixedCanaryBound(canary, "maxBusinessRetries", 0);
  const perDomainAiBudgetUsd = projectCanaryAiBudget(canary.perDomainAiBudgetUsd, "perDomainAiBudgetUsd");
  const globalAiBudgetUsd = projectCanaryAiBudget(canary.globalAiBudgetUsd, "globalAiBudgetUsd");
  const common = {
    domain,
    targetLinkId,
    executionScope: loginProof ? "ACCOUNT_PROOF" : "FULL_FLOW",
    maxRegistrationSubmissions,
    maxCaptchaSolves,
    maxPlacementMutations: loginProof ? 0 : 1,
    perDomainAiBudgetUsd,
    globalAiBudgetUsd,
    maxBusinessRetries: 0,
  } as const;
  // Root2734: the optional capability is parsed strictly, for this exact domain and still valid; its credential (and, for
  // a proof, the proof authority's expiry) is checked at admission, before anything is created. A FULL_FLOW start
  // accepts it too, but only with registration fixed at 0 (above) and over an EXISTING_CREDENTIAL route (admission).
  const loginEmailConfirmation = canary.loginEmailConfirmation !== undefined ? parseCanaryLoginEmailConfirmation(canary.loginEmailConfirmation, domain) : undefined;
  if (loginProof) {
    return Object.freeze({ ...common, authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF" as const, adapterVersionId: canary.adapterVersionId.trim(), accountRef: canary.accountRef as string,
      ...(loginEmailConfirmation ? { loginEmailConfirmation } : {}) });
  }
  return Object.freeze({ ...common, authorityKind: "APPROVED_ADAPTER" as const, adapterVersionId: canary.adapterVersionId.trim(),
    ...(loginEmailConfirmation ? { loginEmailConfirmation } : {}) });
}

/** Root2734: strict parse of the optional capability, still unexpired and, when the host is already known, for that exact
 * host. One fixed 400 per refusal, in the order the proof lane always used. */
function parseCanaryLoginEmailConfirmation(raw: unknown, domain?: string): LoginEmailConfirmationCapability {
  const capability = parseLoginEmailConfirmationCapability(raw);
  if (capability === null) throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED");
  if (domain !== undefined && capability.siteHost !== domain) throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:SITE_HOST_MISMATCH");
  if (!(Date.parse(capability.expiresAt) > Date.now())) throw new BadRequestException("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXPIRED");
  return capability;
}

/**
 * Root2734: the capability names exactly the bound credential (the one that becomes the policy's existing credential, and
 * for a proof also the proof scope's credentialRef) and the selected site's exact canonical host.
 * - Proof lane (proofLane true): it never outlives the pinned proof authority (proof or identity discovery alike), which
 *   must itself be bound to this credential and domain. Read only when the optional field is present: the absent path
 *   never reads the authority here.
 * - FULL_FLOW: there is no proof authority to read; the credential must be a browser login (never a typed API token).
 */
async function assertLoginEmailConfirmationForCanary(capability: LoginEmailConfirmationCapability, account: Readonly<{ credentialId: string; credentialAccessKind: string }>,
  site: Readonly<{ domain: string }>, proofLane: boolean) {
  const invalid = (reason: string) => new BadRequestException(`LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:${reason}`);
  const credentialId = account.credentialId;
  if (capability.credentialRef !== credentialId) throw invalid("CREDENTIAL_MISMATCH");
  if (capability.siteHost !== site.domain.trim().toLowerCase()) throw invalid("SITE_HOST_MISMATCH");
  if (!proofLane) {
    if (account.credentialAccessKind !== "SEMANTIC_BROWSER_LOGIN") throw invalid("ACCOUNT_NOT_BROWSER_LOGIN");
    return;
  }
  const authority = await readAccountProofAuthority().catch(() => null);
  if (!authority || authority.destination?.credentialId !== credentialId || authority.domain !== site.domain.trim().toLowerCase()) throw invalid("PROOF_AUTHORITY_UNBOUND");
  if (!(Date.parse(capability.expiresAt) <= Date.parse(authority.expiresAt))) throw invalid("OUTLIVES_PROOF_AUTHORITY");
}

/** The audit and API projection of a canary envelope: the capability's raw credential id stays out (the operator binds
 * the account by its opaque accountRef or by the route's own bound account); absent capability, the envelope is unchanged. */
function publicCanaryEnvelope(envelope: ProjectCanaryAuthorityEnvelope) {
  if (!envelope.loginEmailConfirmation) return envelope;
  const { loginEmailConfirmation, ...rest } = envelope;
  return { ...rest, loginEmailConfirmation: { schema: loginEmailConfirmation.schema, siteHost: loginEmailConfirmation.siteHost,
    maxConfirmationSubmits: loginEmailConfirmation.maxConfirmationSubmits, expiresAt: loginEmailConfirmation.expiresAt } };
}

/** A journey is deliberately an exact-domain request, not a URL or search
 * expression. The site row supplies the canonical HTTPS entrypoint. */
export function normalizeProjectJourneyDomain(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.includes("://") || /[/?#]/u.test(value)) {
    throw new BadRequestException("journeyDomain must be one bare domain");
  }
  const domain = normalizeDomain(value);
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)) {
    throw new BadRequestException("journeyDomain must be one valid domain");
  }
  return domain;
}

function qualificationRank(candidate: {
  admitted: boolean;
  readyNow: boolean;
  boundedUnknownCandidate: boolean;
  routeBlocker: string | null;
}) {
  if (candidate.readyNow) return 100;
  if (candidate.boundedUnknownCandidate) {
    if (candidate.routeBlocker === "EXACT_ADAPTER_NOT_EXECUTABLE") return 52;
    if (candidate.routeBlocker === "NO_EXACT_ADAPTER") return 51;
    return 50;
  }
  return candidate.admitted ? 10 : 0;
}

function projectCanaryRouteFence(route: ConveyorExecutionRoute | null, loginProof = false): PlacementConveyorRouteFence {
  if (loginProof && isLoginProofProjectRoute(route)) {
    return Object.freeze({
      requiredRoute: "KNOWN" as const,
      requiredReasonCode: VNEXT_LOGIN_PROOF_ROUTE_REASON,
      adapterVersionId: route.adapterVersionId,
      accountRouteKind: "EXISTING_CREDENTIAL" as const,
      executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
    });
  }
  if (!isApprovedVNextProjectRoute(route) || !route.adapterVersionId) {
    throw new BadRequestException("CANARY_DOMAIN_NOT_ADMITTED:KNOWN_ROUTE_FENCE_UNAVAILABLE");
  }
  return Object.freeze({
    requiredRoute: "KNOWN" as const,
    requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY" as const,
    adapterVersionId: route.adapterVersionId,
    accountRouteKind: route.accountRouteKind,
    executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
  });
}

function projectRouteFence(route: ConveyorExecutionRoute | null): PlacementConveyorRouteFence {
  if (isApprovedVNextProjectRoute(route)) return projectCanaryRouteFence(route);
  if (isDirectCandidateRoute(route)) return Object.freeze({
    requiredRoute: "UNKNOWN" as const,
    requiredReasonCode: "VNEXT_CANDIDATE_READY" as const,
    candidateId: route.candidateId,
    candidateRef: route.candidateRef,
    candidateHash: route.candidateHash,
    executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
  });
  throw new BadRequestException("PROJECT_ROUTE_FENCE_UNAVAILABLE");
}

/** Root1780 LOGIN_PROOF_ONLY route. Never routable for a pool, journey, batch or FULL_FLOW start: only the explicit
 * EXISTING_ACCOUNT_LOGIN_PROOF admission consults it. */
function isLoginProofProjectRoute(route: ConveyorExecutionRoute | null | undefined): route is ConveyorExecutionRoute & {
  route: "KNOWN"; reasonCode: typeof VNEXT_LOGIN_PROOF_ROUTE_REASON; adapterVersionId: string; accountRouteKind: "EXISTING_CREDENTIAL"; executorKind: "BOUNDED_ADAPTIVE_AGENT";
} {
  return route?.route === "KNOWN" && route.reasonCode === VNEXT_LOGIN_PROOF_ROUTE_REASON
    && typeof route.adapterVersionId === "string" && route.adapterVersionId.length > 0
    && route.accountRouteKind === "EXISTING_CREDENTIAL" && route.executorKind === "BOUNDED_ADAPTIVE_AGENT";
}

function isApprovedVNextProjectRoute(route: ConveyorExecutionRoute | null | undefined): route is ConveyorExecutionRoute & {
  route: "KNOWN";
  reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY";
  adapterVersionId: string;
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
  executorKind: "BOUNDED_ADAPTIVE_AGENT";
} {
  return route?.route === "KNOWN"
    && route.reasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
    && typeof route.adapterVersionId === "string"
    && route.adapterVersionId.length > 0
    && ["ACCOUNTLESS", "EXISTING_CREDENTIAL", "FRESH_REGISTRATION"].includes(route.accountRouteKind ?? "")
    && route.executorKind === "BOUNDED_ADAPTIVE_AGENT";
}

function isDirectCandidateRoute(route: ConveyorExecutionRoute | null | undefined): route is ConveyorExecutionRoute & {
  route: "UNKNOWN";
  reasonCode: "VNEXT_CANDIDATE_READY";
  candidateId: string;
  candidateRef: string;
  candidateHash: string;
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
} {
  return route?.route === "UNKNOWN"
    && route.reasonCode === "VNEXT_CANDIDATE_READY"
    && route.executorKind === "BOUNDED_ADAPTIVE_AGENT"
    && typeof route.candidateId === "string"
    && typeof route.candidateRef === "string"
    && typeof route.candidateHash === "string"
    && Boolean(route.accountRouteKind);
}

function isRoutableVNextProjectRoute(route: ConveyorExecutionRoute | null | undefined) {
  return isApprovedVNextProjectRoute(route) || isDirectCandidateRoute(route);
}

function assertFixedCanaryBound(input: Record<string, unknown>, field: string, expected: number) {
  if (input[field] !== undefined && input[field] !== expected) {
    throw new BadRequestException(`canary.${field} is fixed at ${expected}`);
  }
}

function normalizeProjectDefinition(input: CreateProjectDto) {
  const number = input.number?.trim();
  const targetUrl = input.targetUrl?.trim();
  if (!number) throw new BadRequestException("Project number is required");
  if (isReservedSystemProjectNumber(number)) throw new BadRequestException("PROJECT_NUMBER_RESERVED");
  if (!isValidUrl(targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
  if (!Number.isInteger(input.requiredLinks) || input.requiredLinks <= 0) {
    throw new BadRequestException("requiredLinks must be a positive integer");
  }
  const maxBudgetUsd = normalizeProjectMaxBudgetUsd(input.maxBudgetUsd, input.requiredLinks);
  if (maxBudgetUsd === null) throw new BadRequestException("maxBudgetUsd must be between 0.26 and 100");
  if (input.placementPolicy && !Object.values(ProjectPlacementPolicy).includes(input.placementPolicy)) {
    throw new BadRequestException("placementPolicy must be strict_only or allow_placement_only");
  }
  if (input.placementWorkflow && !Object.values(ProjectPlacementWorkflow).includes(input.placementWorkflow)) {
    throw new BadRequestException("placementWorkflow must be direct or forum_approval");
  }

  const targetLinks = (input.targetLinks?.length
    ? input.targetLinks
    : [{ url: targetUrl, linkFormat: "plain_url" as const }])
    .map((targetLink, position) => ({
      position,
      url: targetLink.url?.trim(),
      anchor: targetLink.anchor?.trim() || null,
      description: targetLink.description?.trim() || null,
      linkFormat: targetLink.linkFormat ?? (targetLink.anchor?.trim() ? "anchor_html" : "plain_url"),
    }));
  for (const targetLink of targetLinks) {
    if (!isValidUrl(targetLink.url)) throw new BadRequestException(`Invalid target link URL: ${targetLink.url}`);
    if (!["plain_url", "anchor_html", "anchor_markdown", "anchor_bbcode"].includes(targetLink.linkFormat)) {
      throw new BadRequestException(`Invalid target link format: ${targetLink.linkFormat}`);
    }
  }
  if (targetLinks[0]?.url !== targetUrl) throw new BadRequestException("targetUrl must match the first target link");
  const stopList = [...new Set((input.stopList ?? []).map((value) => normalizeDomain(value)).filter(Boolean))];
  return {
    project: {
      number,
      targetUrl,
      requiredLinks: input.requiredLinks,
      maxBudgetUsd,
      placementPolicy: input.placementPolicy ?? ProjectPlacementPolicy.allow_placement_only,
      placementWorkflow: input.placementWorkflow ?? ProjectPlacementWorkflow.direct,
      priority: input.priority ?? 0,
      notes: input.notes,
    },
    targetLinks,
    stopList,
  };
}

function parseProjectRevision(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new BadRequestException("expectedUpdatedAt is required");
  const revision = new Date(value);
  if (Number.isNaN(revision.getTime())) throw new BadRequestException("expectedUpdatedAt must be an ISO timestamp");
  return revision;
}

function projectCanaryAiBudget(value: unknown, field: string) {
  const normalized = value === undefined ? 0.26 : value;
  if (typeof normalized !== "number" || !Number.isFinite(normalized) || normalized < 0.01 || normalized > 0.26) {
    throw new BadRequestException(`canary.${field} must be between 0.01 and 0.26`);
  }
  return Number(normalized.toFixed(6));
}

function projectPoolProductionBlocker(site: { id: string; domain: string }) {
  if (isInternalHarnessSite(site)) return "internal_harness_site";
  return null;
}

function latestConveyorAttempt<T extends { inputIndex: number; attemptNumber: number }>(conveyor: { attempts: T[] }) {
  return conveyor.attempts.reduce<T | null>((latest, attempt) => {
    if (!latest || attempt.inputIndex > latest.inputIndex || attempt.inputIndex === latest.inputIndex && attempt.attemptNumber > latest.attemptNumber) {
      return attempt;
    }
    return latest;
  }, null);
}

export function isActiveProjectConveyorReservation(conveyor: {
  status: string;
  projectRun?: { status: string } | null;
  attempts: Array<{ inputIndex: number; attemptNumber: number; status: string; outcome: string | null; verifiedPublic: boolean }>;
}) {
  const attempt = latestConveyorAttempt(conveyor);
  if (!attempt) return false;
  // A claimed attempt remains an ownership reservation even after its parent
  // run is moved to manual_review/stopped. It may still settle observation or
  // reconciliation and must not overlap a new run for the same site.
  if (attempt.status === "RUNNING") return true;
  return Boolean(
    conveyor.projectRun
    && ["queued", "running", "paused"].includes(conveyor.projectRun.status)
    && ["ADMISSION_PENDING", "RUNNING", "STOP_REQUESTED", "STOPPED"].includes(conveyor.status)
    && ["PENDING", "RUNNING"].includes(attempt.status)
  );
}

function accountRecoveryConveyorCredentialId(conveyor: { policy?: unknown }) {
  const policy = conveyor.policy && typeof conveyor.policy === "object" && !Array.isArray(conveyor.policy) ? conveyor.policy as Record<string, unknown> : {};
  const marker = parseAccountRecoveryMarker(policy.accountRecovery);
  return marker && marker !== "INVALID" ? marker.credentialId : null;
}

function isPlacementFreeTerminalAttempt(attempt: { status: string; placementWrites?: number; placementEvidenceId?: string | null; verifiedPublic: boolean; placementMutationIntents?: Array<{ operation?: string }> }) {
  return attempt.status === "TERMINAL" && attempt.placementWrites === 0 && !attempt.placementEvidenceId && !attempt.verifiedPublic
    && !(attempt.placementMutationIntents ?? []).some((intent) => intent.operation === "PLACEMENT_WRITE");
}

export function isProjectConveyorSiteConsumed(conveyor: {
  status: string;
  projectRun?: { status: string } | null;
  attempts: Array<{
    inputIndex: number;
    attemptNumber: number;
    siteId?: string | null;
    status: string;
    outcome: string | null;
    blockerCode?: string | null;
    verifiedPublic: boolean;
    accountProven?: boolean;
    registrationSubmits?: number;
    placementWrites?: number;
    placementEvidenceId?: string | null;
    startedAt?: Date | null;
    placementMutationIntents?: Array<{ id: string; status: string; operation?: string }>;
  }>;
}) {
  const attempt = latestConveyorAttempt(conveyor);
  if (!attempt) return false;
  if (["COMPLETED", "STOPPED"].includes(conveyor.status)
    && attempt.status === "TERMINAL" && attempt.outcome === "UNSUPPORTED"
    && attempt.registrationSubmits === 0 && attempt.placementWrites === 0
    && attempt.verifiedPublic === false && !attempt.placementEvidenceId
    && attempt.placementMutationIntents?.length === 0
    && ["exploration_limit_reached", "goal_account_strategy_invalid", "registration_credential_fields_unsupported",
      "registration_surface_not_unique", "registration_submit_not_unique", "registration_commit_not_owned",
      "registration_required_control_unsupported"].includes(attempt.blockerCode ?? "")) {
    // A new explicit project run may retry an observed form/navigation failure.
    // Missing receipts, CAPTCHA uncertainty and any external mutation remain
    // consumed; this does not enqueue or repeat the old attempt automatically.
    return false;
  }
  if (attempt.status === "TERMINAL"
    && (attempt.outcome === "INTERNAL_ERROR" || attempt.blockerCode === "INTERNAL_ERROR")
    && !attempt.placementMutationIntents?.length) {
    return false;
  }
  if (attempt.status === "TERMINAL"
    && attempt.accountProven
    && attempt.placementWrites === 0
    && attempt.placementMutationIntents?.length
    && attempt.placementMutationIntents.every((intent) => intent.operation === "REGISTRATION_SUBMIT" && intent.status === "SETTLED")) {
    return false;
  }
  return Boolean(
    attempt.startedAt
    || attempt.status === "RUNNING"
    || attempt.verifiedPublic
    || attempt.outcome === "VERIFIED_PUBLIC"
    || isActiveProjectConveyorReservation(conveyor)
  );
}

export function isProjectJobSiteConsumed(job: {
  status: string;
  startedAt?: Date | null;
  placement?: {
    status: string;
    publicLinkClass: string | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | string | null;
  } | null;
}) {
  return Boolean(
    ["queued", "running", "retrying"].includes(job.status)
    || job.startedAt
    || isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.allow_placement_only, job.placement)
  );
}

function selectProjectTargetSlots<T extends { id: string }>(input: {
  requiredLinks: number;
  targetLinks: T[];
  reservedTargetLinkIds: string[];
  remainingLinks: number;
}) {
  if (!input.targetLinks.length || input.remainingLinks <= 0) return [];
  if (input.targetLinks.length >= input.requiredLinks) {
    const reserved = new Set(input.reservedTargetLinkIds);
    return input.targetLinks.filter((target) => !reserved.has(target.id)).slice(0, input.remainingLinks);
  }
  const offset = input.reservedTargetLinkIds.length;
  return Array.from({ length: input.remainingLinks }, (_, index) => input.targetLinks[(offset + index) % input.targetLinks.length]!);
}

function summarizeProjectRunExecution(
  engine: "legacy" | "vnext" | "crowd",
  conveyors: Array<{
    status: string;
    attempts: Array<{ inputIndex: number; attemptNumber: number; status: string; outcome: string | null; verifiedPublic: boolean }>;
  }>,
  jobs: Array<{ status: string; placement?: {
    status: string;
    publicLinkClass: string | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | null;
  } | null }>,
  placementPolicy: ProjectPlacementPolicy,
  acceptedPlacements: Array<{
    status: string;
    publicLinkClass: string | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | null;
  }> = [],
  planned = 0,
  runStatus = "queued",
  stoppedJourneys = 0,
) {
  if (engine !== "vnext") {
    return {
      engine,
      total: jobs.length,
      queued: jobs.filter((job) => ["queued", "retrying"].includes(job.status)).length,
      running: jobs.filter((job) => job.status === "running").length,
      succeeded: jobs.filter((job) => job.status === "succeeded").length,
      blocked: jobs.filter((job) => ["failed", "manual_review", "dead_letter", "cancelled"].includes(job.status)).length,
      terminal: jobs.filter((job) => ["succeeded", "failed", "manual_review", "dead_letter", "cancelled"].includes(job.status)).length,
    };
  }
  const attempts = conveyors.flatMap((conveyor) => latestConveyorAttempt(conveyor) ?? []);
  const succeeded = acceptedPlacements.filter((placement) =>
    isExactPlacementAcceptedForPolicy(placementPolicy, placement)
  ).length;
  const terminal = attempts.filter((attempt) => attempt.status === "TERMINAL").length;
  const unmaterialized = Math.max(0, planned - attempts.length);
  const blockedBeforeExecution = ["stopped", "manual_review", "insufficient_sites", "completed"].includes(runStatus)
    ? unmaterialized : Math.min(unmaterialized, stoppedJourneys);
  return {
    engine,
    total: attempts.length + unmaterialized,
    preparing: unmaterialized - blockedBeforeExecution,
    queued: attempts.filter((attempt) => attempt.status === "PENDING").length,
    running: attempts.filter((attempt) => attempt.status === "RUNNING").length,
    succeeded,
    blocked: Math.max(0, terminal - succeeded) + blockedBeforeExecution,
    terminal: terminal + blockedBeforeExecution,
  };
}

async function stopProjectRunConveyorsTx(tx: Prisma.TransactionClient, projectRunId: string, now: Date) {
  const conveyors = await tx.placementConveyor.findMany({
    where: { projectRunId, status: { in: ["ADMISSION_PENDING", "RUNNING", "STOP_REQUESTED"] } },
    select: {
      id: true,
      status: true,
      _count: { select: { attempts: { where: { status: "RUNNING" } } } },
    },
  });
  for (const conveyor of conveyors) {
    await tx.placementConveyor.update({
      where: { id: conveyor.id },
      data: {
        status: conveyor._count.attempts > 0 ? "STOP_REQUESTED" : "STOPPED",
        stopRequestedAt: now,
      },
    });
  }
}

async function resumeProjectRunConveyorsTx(tx: Prisma.TransactionClient, projectRunId: string, admitted = true) {
  const conveyors = await tx.placementConveyor.findMany({
    where: { projectRunId, status: { in: ["STOPPED", "STOP_REQUESTED"] } },
    select: {
      id: true,
      policy: true,
      _count: { select: { attempts: { where: { status: { in: ["PENDING", "RUNNING"] } } } } },
    },
  });
  for (const conveyor of conveyors) {
    if (!conveyor._count.attempts) continue;
    const policy = record(conveyor.policy);
    const forecast = parseProjectRouteCostForecast(policy.providerCostForecast);
    const perDomainBudgetUsd = Number(policy.perDomainAiBudgetUsd);
    const globalBudgetUsd = Number(policy.globalAiBudgetUsd);
    if (!forecast || forecast.status !== "READY" || forecast.safeMaximumUsd === null
      || !Number.isFinite(perDomainBudgetUsd) || !Number.isFinite(globalBudgetUsd)
      || forecast.safeMaximumUsd > Math.min(perDomainBudgetUsd, globalBudgetUsd)) {
      throw new BadRequestException("PROJECT_RESUME_COST_QUOTE_REQUIRED");
    }
    await tx.placementConveyor.update({
      where: { id: conveyor.id },
      data: { status: admitted ? "RUNNING" : "ADMISSION_PENDING", stopRequestedAt: null, finishedAt: null },
    });
  }
}

function record(value: unknown): Record<string, any> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {}; }

export function buildProjectSitePoolWhere(
  _placementPolicy: ProjectPlacementPolicy,
  now: Date,
  _allowPersistedPlacementOnly = false
): Prisma.SiteWhereInput {
  return {
    executorType: { not: "manual" },
    AND: [
      { OR: [{ disabledUntil: null }, { disabledUntil: { lte: now } }] }
    ]
  };
}

function buildBatchStartResponse(
  normalized: ReturnType<typeof normalizeProjectBatchStart>,
  candidateCount: number,
  planned: Array<Record<string, unknown>>,
  started: Array<Record<string, unknown>>,
  skipped: Array<Record<string, unknown>>,
  failed: Array<Record<string, unknown>>
) {
  return {
    dryRun: normalized.dryRun,
    limit: normalized.limit,
    waveSize: normalized.waveSize,
    candidateCount,
    selectedCount: planned.length,
    remainingCandidateCount: Math.max(0, candidateCount - planned.length),
    statuses: normalized.statuses,
    projectIds: normalized.projectIds,
    planned,
    started,
    skipped,
    failed
  };
}
