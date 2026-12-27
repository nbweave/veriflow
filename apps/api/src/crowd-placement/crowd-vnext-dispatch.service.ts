import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  CrowdDispatchState,
  CrowdOpportunityAction,
  CrowdPlacementPlanStatus,
  CrowdVerificationStatus,
  Prisma,
  ProjectRunStatus,
  ProjectStatus,
  SiteStatus,
} from "@prisma/client";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { PrismaService } from "../prisma/prisma.service";
import { readProjectBudget } from "../projects/project-budget";
import { hasExplicitSiteMutationPermission } from "../sites/site-mutation-permission";
import { PlatformConveyorService } from "../platform/platform-conveyor.service";
import { forecastProjectRouteCost, type ProjectRouteCostForecast } from "../platform/platform-provider-cost";
import { AdapterResolverService } from "../platform/platform-resolver";
import { parseVNextSemanticAdapter } from "../platform/platform-vnext-semantic-adapter";
import { approvedCrowdPlacement, crowdExistingAccount, crowdKnownRouteFence } from "./crowd-vnext-dispatch-contract";
import { requiredPermissionScopes, stableHash } from "./crowd-placement-policy";
import { crowdWriteCapabilities } from "./crowd-write-capabilities";

const VNEXT_PLAN_INCLUDE = Prisma.validator<Prisma.CrowdPlacementPlanInclude>()({
  project: { select: { id: true, status: true, maxBudgetUsd: true } },
  projectRun: { select: { id: true, status: true, executionOwner: true, executionAdmittedAt: true, budgetMaxUsd: true } },
  planRun: { select: { id: true } },
  site: {
    select: {
      id: true,
      domain: true,
      status: true,
      automationAllowed: true,
      permissionSource: true,
      requiresProxy: true,
      disabledUntil: true,
      errorStreak: true,
    },
  },
  targetLink: true,
  activeApproval: {
    include: {
      opportunity: true,
      draftRevision: true,
      scenario: true,
      permissionEvidence: true,
      dispatchOutbox: true,
    },
  },
});

type VnextPlan = Prisma.CrowdPlacementPlanGetPayload<{ include: typeof VNEXT_PLAN_INCLUDE }>;

type PreparedPlan = Readonly<{
  plan: VnextPlan;
  outboxId: string;
  approvedPlacement: ReturnType<typeof approvedCrowdPlacement>;
  routeFence: ReturnType<typeof crowdKnownRouteFence>;
  existingAccount: ReturnType<typeof crowdExistingAccount>;
  costForecast: ProjectRouteCostForecast;
  budgetMaxUsd: number;
}>;

const RESOLVED_WITHOUT_DISPATCH = new Set<CrowdPlacementPlanStatus>([
  CrowdPlacementPlanStatus.verified,
  CrowdPlacementPlanStatus.failed,
  CrowdPlacementPlanStatus.adapter_repair,
  CrowdPlacementPlanStatus.removed,
  CrowdPlacementPlanStatus.rejected,
  CrowdPlacementPlanStatus.expired,
  CrowdPlacementPlanStatus.revoked,
  CrowdPlacementPlanStatus.cancelled,
  CrowdPlacementPlanStatus.manual_review,
]);

const DISPATCHABLE = new Set<CrowdPlacementPlanStatus>([
  CrowdPlacementPlanStatus.approved,
  CrowdPlacementPlanStatus.queue_pending,
  CrowdPlacementPlanStatus.queued,
  CrowdPlacementPlanStatus.running,
  CrowdPlacementPlanStatus.pending_moderation,
]);

@Injectable()
export class CrowdVnextDispatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conveyors: PlatformConveyorService,
    private readonly resolver: AdapterResolverService,
    private readonly config: ConfigService,
  ) {}

  async queuePlan(planId: string, actorId: string) {
    const batch = await this.loadBatch(planId);
    const conveyorIds: string[] = [];
    try {
      await this.conveyors.assertProjectLiveAdmissionReady();
      const existingReplay = await this.admittedReplay(batch, actorId);
      if (existingReplay) return existingReplay;

      const prepared = await this.prepareBatch(batch);
      await this.claimVnextOwnership(prepared, actorId);

      for (const [slot, entry] of prepared.entries()) {
        const conveyor = await this.conveyors.submitProject({
          domains: [entry.plan.site.domain],
          targetLinkId: entry.plan.targetLinkId,
          executionScope: "FULL_FLOW",
          allowedEffects: "LIVE",
          perDomainAiBudgetUsd: entry.budgetMaxUsd,
          globalAiBudgetUsd: entry.budgetMaxUsd,
          maxRegistrationSubmissions: 0,
          maxCaptchaSolves: 0,
          routeFence: entry.routeFence,
          existingAccounts: [entry.existingAccount],
          approvedPlacement: entry.approvedPlacement,
        }, `crowd-vnext:${entry.outboxId}`, actorId, {
          projectRunId: entry.plan.projectRunId,
          slot,
        }, entry.costForecast);
        conveyorIds.push(conveyor.id);
        await this.linkPreparedConveyor(entry, conveyor.id);
      }
      const admission = await this.conveyors.admitPreparedProjectRun(batch.projectRun.id, conveyorIds, actorId);
      const runnable = await this.markBatchAdmitted(prepared, conveyorIds, actorId);
      if (runnable) await this.conveyors.scheduleProjectRun(batch.projectRun.id);
      return {
        projectRunId: batch.projectRun.id,
        conveyorsCreated: conveyorIds.length,
        conveyorIds,
        replayed: admission.replayed,
        runnable,
        delivery: { delivered: runnable ? conveyorIds.length : 0, owner: "vnext" as const },
      };
    } catch (error) {
      await this.recordPreparationFailure(batch.projectRun.id, error);
      throw error;
    }
  }

  async processSettlements(limit = 10) {
    const candidates = await this.prisma.crowdDispatchOutbox.findMany({
      where: {
        placementConveyorId: { not: null },
        state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready, CrowdDispatchState.dispatching] },
        placementConveyor: { is: { projectRun: { is: { executionAdmittedAt: { not: null } } } } },
      },
      orderBy: { createdAt: "asc" },
      take: Math.max(1, Math.min(limit, 50)),
      include: {
        plan: { include: { targetLink: true } },
        placementConveyor: {
          include: {
            projectRun: { select: { executionAdmittedAt: true } },
            attempts: {
              orderBy: [{ attemptNumber: "desc" }, { createdAt: "desc" }],
              include: { placementEvidence: true },
            },
          },
        },
      },
    });
    let queued = 0;
    let running = 0;
    let verified = 0;
    let terminal = 0;
    let failed = 0;
    for (const candidate of candidates) {
      try {
        if (!candidate.placementConveyor?.projectRun?.executionAdmittedAt) continue;
        const attempt = candidate.placementConveyor?.attempts[0];
        if (!attempt) continue;
        if (attempt.status === "PENDING") {
          await this.updateActiveProjection(candidate.id, candidate.planId, CrowdDispatchState.ready, CrowdPlacementPlanStatus.queued, "vnext_queued");
          queued += 1;
          continue;
        }
        if (attempt.status === "RUNNING") {
          await this.updateActiveProjection(candidate.id, candidate.planId, CrowdDispatchState.dispatching, CrowdPlacementPlanStatus.running, "vnext_running");
          running += 1;
          continue;
        }
        if (attempt.status !== "TERMINAL") continue;
        if (attempt.outcome === "VERIFIED_PUBLIC" && attempt.verifiedPublic
          && attempt.placementEvidenceId === attempt.placementEvidence?.id
          && canonicalPublicEvidence(attempt.placementEvidence)) {
          await this.recordVerified(candidate.id, candidate.planId, attempt, candidate.plan.targetLink.url);
          verified += 1;
        } else {
          await this.recordTerminalFailure(candidate.id, candidate.planId, attempt);
          terminal += 1;
        }
      } catch {
        failed += 1;
        await this.prisma.crowdDispatchOutbox.updateMany({
          where: { id: candidate.id, state: { notIn: [CrowdDispatchState.dispatched, CrowdDispatchState.dead_letter] } },
          data: { lastError: "vnext_projection_failed" },
        }).catch(() => undefined);
      }
    }
    return { processed: candidates.length, queued, running, verified, terminal, failed };
  }

  async processPreparationRecoveries(limit = 1) {
    const candidates = await this.prisma.crowdDispatchOutbox.findMany({
      where: {
        state: CrowdDispatchState.blocked,
        blockedReasons: { has: "vnext_preparation_retryable" },
        vnextPreparationAttempts: { lt: 3 },
        OR: [{ availableAt: null }, { availableAt: { lte: new Date() } }],
        plan: { projectRun: { executionOwner: "vnext", status: { in: [ProjectRunStatus.queued, ProjectRunStatus.running] } } },
      },
      orderBy: { updatedAt: "asc" },
      take: 100,
      select: { planId: true, plan: { select: { projectRunId: true } }, approval: { select: { operatorId: true } } },
    });
    const oldestByRun = new Map<string, (typeof candidates)[number]>();
    for (const candidate of candidates) {
      if (!oldestByRun.has(candidate.plan.projectRunId)) oldestByRun.set(candidate.plan.projectRunId, candidate);
    }
    const batches = [...oldestByRun.values()].slice(0, Math.max(1, Math.min(limit, 3)));
    let recovered = 0;
    for (const candidate of batches) {
      try {
        await this.queuePlan(candidate.planId, candidate.approval.operatorId);
        recovered += 1;
      } catch {
        // queuePlan records the bounded durable failure and next availability.
      }
    }
    return { processed: batches.length, recovered };
  }

  private async loadBatch(triggerPlanId: string) {
    const trigger = await this.prisma.crowdPlacementPlan.findUnique({
      where: { id: triggerPlanId },
      select: { id: true, projectRunId: true },
    });
    if (!trigger) throw new NotFoundException("Crowd placement plan not found");
    const plans = await this.prisma.crowdPlacementPlan.findMany({
      where: { projectRunId: trigger.projectRunId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: VNEXT_PLAN_INCLUDE,
    });
    const selected = plans.filter((plan) => DISPATCHABLE.has(plan.status));
    const unresolved = plans.filter((plan) => !DISPATCHABLE.has(plan.status) && !RESOLVED_WITHOUT_DISPATCH.has(plan.status));
    if (unresolved.length) {
      throw new ConflictException({
        message: "Every plan in the Crowd run must be approved or explicitly resolved before VNext admission",
        code: "crowd_vnext_batch_decisions_incomplete",
        domains: unresolved.map((plan) => plan.site.domain),
      });
    }
    if (!selected.some((plan) => plan.id === triggerPlanId) || !selected.length) {
      throw new ConflictException({ message: "Crowd plan is not dispatchable", code: "crowd_vnext_plan_not_dispatchable" });
    }
    const projectRun = selected[0]!.projectRun;
    if (selected.some((plan) => plan.projectRunId !== projectRun.id || plan.projectId !== selected[0]!.projectId)) {
      throw new ConflictException({ message: "Crowd batch ownership changed", code: "crowd_vnext_batch_changed" });
    }
    return { triggerPlanId, plans, selected, projectRun };
  }

  private async admittedReplay(batch: Awaited<ReturnType<CrowdVnextDispatchService["loadBatch"]>>, actorId: string) {
    if (batch.projectRun.executionOwner !== "vnext" || !batch.projectRun.executionAdmittedAt) return null;
    const bindings = batch.selected.map((plan) => plan.activeApproval?.dispatchOutbox?.placementConveyorId ?? null);
    if (bindings.some((id) => !id)) {
      throw new ConflictException({ message: "Admitted Crowd run has an incomplete VNext binding", code: "crowd_vnext_binding_incomplete" });
    }
    const conveyorIds = bindings as string[];
    await this.conveyors.admitPreparedProjectRun(batch.projectRun.id, conveyorIds, actorId);
    const replayProjection = batch.selected.map((plan) => ({
      outboxId: plan.activeApproval!.dispatchOutbox!.id,
      plan,
    }));
    const runnable = await this.markBatchAdmitted(replayProjection, conveyorIds, actorId);
    if (runnable) await this.conveyors.scheduleProjectRun(batch.projectRun.id);
    return {
      projectRunId: batch.projectRun.id,
      conveyorsCreated: conveyorIds.length,
      conveyorIds,
      replayed: true,
      runnable,
      delivery: { delivered: runnable ? conveyorIds.length : 0, owner: "vnext" as const },
    };
  }

  private async prepareBatch(batch: Awaited<ReturnType<CrowdVnextDispatchService["loadBatch"]>>) {
    if (!["crowd", "vnext"].includes(batch.projectRun.executionOwner) || batch.projectRun.executionAdmittedAt) {
      throw new ConflictException({ message: "Crowd run cannot enter VNext preparation", code: "crowd_vnext_owner_conflict" });
    }
    const needsProxy = batch.selected.some((plan) => plan.site.requiresProxy);
    const proxyPools = needsProxy ? (await this.prisma.proxyEndpoint.findMany({
      where: PLACEMENT_PROXY_AVAILABILITY_WHERE,
      select: { pool: { select: { id: true, provider: true, costModel: true, perUseCostUsd: true, perUseSafeMaximumUsd: true, updatedAt: true } } },
      orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
      take: 1,
    })).flatMap((endpoint) => endpoint.pool ? [endpoint.pool] : []) : [];
    const prepared: PreparedPlan[] = [];
    for (const plan of batch.selected) prepared.push(await this.preparePlan(plan, proxyPools));
    const project = batch.selected[0]!.project;
    const budget = await readProjectBudget(this.prisma, {
      projectId: project.id,
      maximumUsd: project.maxBudgetUsd,
      excludeProjectRunId: batch.projectRun.id,
    });
    const required = money(prepared.reduce((sum, plan) => sum + plan.budgetMaxUsd, 0));
    if (required > budget.remainingUsd) {
      throw new ConflictException({ message: "Crowd VNext batch exceeds the project budget", code: "PROJECT_BUDGET_EXHAUSTED" });
    }
    return prepared;
  }

  private async preparePlan(plan: VnextPlan, proxyPools: Array<{ id: string; provider: string | null; costModel: string | null; perUseCostUsd: unknown; perUseSafeMaximumUsd: unknown; updatedAt: Date }>): Promise<PreparedPlan> {
    const approval = plan.activeApproval;
    const outbox = approval?.dispatchOutbox;
    const now = new Date();
    if (!approval || approval.decision !== "approved" || approval.revokedAt || approval.expiresAt && approval.expiresAt <= now) throw conflict("active_approval_missing");
    if (!outbox || outbox.approvalId !== approval.id || outbox.snapshotHash !== approval.snapshotHash) throw conflict("dispatch_snapshot_invalid");
    if (!crowdWriteCapabilities(plan.siteId, outbox.adapterKey).externalWriteEnabled) throw conflict("crowd_write_not_enabled_for_site");
    if (outbox.jobId || outbox.queueDeliveredAt || outbox.mutationStartedAt) throw conflict("legacy_crowd_dispatch_unresolved");
    if (plan.site.status !== SiteStatus.active || !plan.site.automationAllowed || !hasExplicitSiteMutationPermission(plan.site)) throw conflict("site_not_eligible");
    if (plan.site.disabledUntil && plan.site.disabledUntil > now) throw conflict("site_cooldown_active");
    if (plan.site.errorStreak >= 3) throw conflict("site_circuit_open");
    if (plan.selectedOpportunityId !== approval.opportunityId || plan.selectedDraftRevisionId !== approval.draftRevisionId || plan.activeApprovalId !== approval.id
      || approval.opportunity.contextHash !== approval.draftRevision.contextHash || approval.opportunity.termsPolicyHash !== approval.termsPolicyHash
      || approval.draftRevision.policyVersion !== plan.policyVersion || approval.policyVersion !== plan.policyVersion) throw conflict("crowd_snapshot_changed");
    const action = approval.opportunity.recommendedAction;
    if (action !== CrowdOpportunityAction.reply_existing && action !== CrowdOpportunityAction.create_topic) throw conflict("dispatch_action_not_supported");
    const scopes = requiredPermissionScopes(action);
    if (!approval.permissionEvidence || approval.permissionEvidence.siteId !== plan.siteId || approval.permissionEvidence.revokedAt
      || approval.permissionEvidence.validUntil && approval.permissionEvidence.validUntil <= now
      || !scopes.every((scope) => approval.permissionEvidence!.scope.includes(scope))) throw conflict("exact_permission_missing");
    if (!approval.scenario || approval.scenario.siteId !== plan.siteId || approval.scenario.id !== approval.scenarioId
      || approval.scenario.version !== approval.scenarioVersion || approval.scenario.status !== SiteStatus.active
      || approval.scenario.lastSmokeStatus !== "succeeded" || !approval.scenario.lastSmokeJobId) throw conflict("active_scenario_no_longer_runnable");
    const accountId = parseAccountId(approval.draftRevision.identityRef);
    const account = await this.prisma.siteAccountCredential.findUnique({ where: { id: accountId }, include: { emailAccount: true } });
    if (!account || account.siteId !== plan.siteId || account.status !== "confirmed" || !account.confirmedAt || !account.secretRef) {
      throw conflict("site_account_unavailable");
    }
    if (stableHash(frozenSnapshot(plan, approval, accountId)) !== approval.snapshotHash) throw conflict("crowd_snapshot_changed");
    const [duplicateLegacyJob, duplicatePlacement, duplicateVnextAttempt] = await Promise.all([
      this.prisma.job.findFirst({
        where: {
          projectId: plan.projectId,
          siteId: plan.siteId,
          status: { not: "cancelled" },
          purpose: { in: ["production_placement", "crowd_forum_placement"] },
        },
        select: { id: true },
      }),
      this.prisma.placement.findFirst({
        where: { projectId: plan.projectId, siteId: plan.siteId, status: { in: ["succeeded", "pending_moderation"] } },
        select: { id: true },
      }),
      this.prisma.placementConveyorAttempt.findFirst({
        where: {
          siteId: plan.siteId,
          conveyor: {
            targetLinkId: plan.targetLinkId,
            projectRun: { projectId: plan.projectId },
            ...(outbox.placementConveyorId ? { id: { not: outbox.placementConveyorId } } : {}),
          },
          OR: [
            { status: { in: ["PENDING", "RUNNING"] } },
            { status: "TERMINAL", outcome: "VERIFIED_PUBLIC", verifiedPublic: true },
          ],
        },
        select: { id: true },
      }),
    ]);
    if (duplicateLegacyJob || duplicatePlacement || duplicateVnextAttempt) throw conflict("project_site_duplicate");
    const route = await this.resolver.resolveConveyorRoute({
      domain: plan.site.domain,
      siteId: plan.siteId,
      entityId: plan.targetLinkId,
      automationAllowed: plan.site.automationAllowed,
      humanGates: [],
      existingAccountReady: true,
      existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
    });
    const routeFence = crowdKnownRouteFence(route);
    if (routeFence.requiredRoute !== "KNOWN") throw conflict("CROWD_VNEXT_EXACT_ADAPTER_REQUIRED");
    const adapterVersion = await this.prisma.adapterVersion.findUnique({ where: { id: routeFence.adapterVersionId }, select: { contract: true } });
    const semantic = adapterVersion ? parseVNextSemanticAdapter(adapterVersion.contract) : null;
    const loginEntrypoint = semantic?.entrypoints.login;
    if (!semantic || semantic.executor.kind !== "SEMANTIC_BROWSER" || !loginEntrypoint) throw conflict("CROWD_VNEXT_LOGIN_ENTRYPOINT_MISSING");
    const loginIdentifierRef = semantic.routes.LOGIN?.some((action) => action.tool === "FILL" && action.valueRef === "USERNAME") ? "USERNAME" as const : "EMAIL" as const;
    if (loginIdentifierRef === "EMAIL" && (!account.emailAccount || !account.emailAccount.secretRef
      || ["failed", "disabled"].includes(account.emailAccount.status))) throw conflict("site_account_unavailable");
    const costForecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "EXISTING_CREDENTIAL",
      mailboxRequired: false,
      requiresProxy: plan.site.requiresProxy,
      proxyPools,
      maxCaptchaSolves: 0,
      captchaProvider: this.config.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase() || null,
    }, this.config);
    if (costForecast.status !== "READY" || costForecast.safeMaximumUsd === null || costForecast.safeMaximumUsd > 1.15) {
      throw conflict(costForecast.blockers[0] ?? "CROWD_VNEXT_PROVIDER_COST_INVALID");
    }
    const budgetMaxUsd = money(Math.max(.01, costForecast.safeMaximumUsd));
    return Object.freeze({
      plan,
      outboxId: outbox.id,
      approvedPlacement: approvedCrowdPlacement({
        domain: plan.site.domain,
        contextUrl: approval.opportunity.canonicalUrl,
        action,
        title: approval.draftRevision.title,
        body: approval.draftRevision.body,
        targetUrl: approval.draftRevision.targetUrl,
        contentHash: approval.draftRevision.contentHash,
        approvalId: approval.id,
        snapshotHash: approval.snapshotHash,
      }),
      routeFence,
      existingAccount: crowdExistingAccount({
        domain: plan.site.domain,
        credentialId: accountId,
        loginEntrypoint,
        contextUrl: approval.opportunity.canonicalUrl,
        snapshotHash: approval.snapshotHash,
        loginIdentifierRef,
      }),
      costForecast,
      budgetMaxUsd,
    });
  }

  private async claimVnextOwnership(prepared: PreparedPlan[], actorId: string) {
    const first = prepared[0]!;
    const projectRunId = first.plan.projectRunId;
    const selectedPlanIds = prepared.map((entry) => entry.plan.id).sort();
    const budgetMaxUsd = money(prepared.reduce((sum, entry) => sum + entry.budgetMaxUsd, 0));
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${first.plan.projectId}`}))`);
      for (const planId of selectedPlanIds) {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`crowd-plan:${planId}`}))`);
      }
      const run = await tx.projectRun.findUnique({ where: { id: projectRunId }, select: { executionOwner: true, executionAdmittedAt: true, status: true } });
      if (!run || !["crowd", "vnext"].includes(run.executionOwner) || run.executionAdmittedAt || !["planning", "awaiting_approval", "queued"].includes(run.status)) {
        throw conflict("crowd_vnext_owner_conflict");
      }
      const currentPlans = await tx.crowdPlacementPlan.findMany({
        where: { projectRunId },
        select: { id: true, status: true, activeApproval: { select: { dispatchOutbox: { select: { id: true, jobId: true, queueDeliveredAt: true, mutationStartedAt: true } } } } },
      });
      const currentSelectedIds = currentPlans.filter((plan) => DISPATCHABLE.has(plan.status)).map((plan) => plan.id).sort();
      const currentUnresolved = currentPlans.filter((plan) => !DISPATCHABLE.has(plan.status) && !RESOLVED_WITHOUT_DISPATCH.has(plan.status));
      const legacyBinding = currentPlans.some((plan) => {
        const outbox = plan.activeApproval?.dispatchOutbox;
        return Boolean(outbox?.jobId || outbox?.queueDeliveredAt || outbox?.mutationStartedAt);
      });
      if (JSON.stringify(currentSelectedIds) !== JSON.stringify(selectedPlanIds) || currentUnresolved.length || legacyBinding
        || currentPlans.filter((plan) => DISPATCHABLE.has(plan.status)).some((plan) => !plan.activeApproval?.dispatchOutbox)) {
        throw conflict("crowd_vnext_batch_changed");
      }
      await tx.projectRun.update({ where: { id: projectRunId }, data: { executionOwner: "vnext", status: ProjectRunStatus.queued, budgetMaxUsd } });
      await tx.project.update({ where: { id: first.plan.projectId }, data: { status: ProjectStatus.queued } });
      for (const entry of prepared) {
        await tx.crowdDispatchOutbox.update({
          where: { id: entry.outboxId },
          data: { state: CrowdDispatchState.blocked, blockedReasons: ["vnext_preparing"], lastError: null, availableAt: null },
        });
        await tx.crowdPlacementPlan.update({
          where: { id: entry.plan.id },
          data: { status: CrowdPlacementPlanStatus.queue_pending, statusReason: "vnext_preparing", queuedAt: new Date() },
        });
        await tx.crowdPlanRun.update({ where: { id: entry.plan.planRunId }, data: { status: "queued" } });
      }
      await tx.auditEvent.create({
        data: {
          userId: actorId,
          action: "crowd.vnext.preparation_started",
          entity: "project_run",
          entityId: projectRunId,
          metadata: { planIds: selectedPlanIds, budgetMaxUsd, externalWriteCreated: false },
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  }

  private async linkPreparedConveyor(entry: PreparedPlan, conveyorId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${entry.plan.projectId}`}))`);
      const [run, conveyor] = await Promise.all([
        tx.projectRun.findUnique({
          where: { id: entry.plan.projectRunId },
          select: { status: true, executionOwner: true, executionAdmittedAt: true, project: { select: { status: true } } },
        }),
        tx.placementConveyor.findUnique({ where: { id: conveyorId }, select: { projectRunId: true, status: true } }),
      ]);
      if (!run || run.executionOwner !== "vnext" || run.executionAdmittedAt
        || (run.status !== ProjectRunStatus.queued && run.status !== ProjectRunStatus.running)
        || (run.project.status !== ProjectStatus.queued && run.project.status !== ProjectStatus.running)
        || !conveyor || conveyor.projectRunId !== entry.plan.projectRunId || conveyor.status !== "ADMISSION_PENDING") {
        throw conflict("crowd_vnext_binding_not_executable");
      }
      const outbox = await tx.crowdDispatchOutbox.findUnique({ where: { id: entry.outboxId }, select: { placementConveyorId: true } });
      if (outbox?.placementConveyorId && outbox.placementConveyorId !== conveyorId) throw conflict("crowd_vnext_binding_conflict");
      await tx.crowdDispatchOutbox.update({ where: { id: entry.outboxId }, data: { placementConveyorId: conveyorId } });
    });
  }

  private async markBatchAdmitted(prepared: Array<Pick<PreparedPlan, "outboxId" | "plan">>, conveyorIds: string[], actorId: string) {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const first = prepared[0];
      if (!first) return false;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${first.plan.projectId}`}))`);
      const run = await tx.projectRun.findUnique({
        where: { id: first.plan.projectRunId },
        select: { status: true, executionOwner: true, executionAdmittedAt: true, project: { select: { status: true } } },
      });
      if (!run || run.executionOwner !== "vnext" || !run.executionAdmittedAt
        || (run.status !== ProjectRunStatus.queued && run.status !== ProjectRunStatus.running)
        || (run.project.status !== ProjectStatus.queued && run.project.status !== ProjectStatus.running)) return false;
      for (const entry of prepared) {
        await tx.crowdDispatchOutbox.updateMany({
          where: { id: entry.outboxId, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
          data: { state: CrowdDispatchState.ready, blockedReasons: [], lastError: null, availableAt: now },
        });
        await tx.crowdPlacementPlan.updateMany({
          where: { id: entry.plan.id, status: { in: [CrowdPlacementPlanStatus.queue_pending, CrowdPlacementPlanStatus.queued] } },
          data: { status: CrowdPlacementPlanStatus.queued, statusReason: "vnext_queued" },
        });
        await tx.crowdPlanRun.update({ where: { id: entry.plan.planRunId }, data: { status: "running" } });
      }
      await tx.auditEvent.create({
        data: {
          userId: actorId,
          action: "crowd.vnext.batch_admitted",
          entity: "project_run",
          entityId: prepared[0]!.plan.projectRunId,
          metadata: { conveyorIds, externalWriteCreated: false },
        },
      });
      return true;
    });
  }

  private async recordPreparationFailure(projectRunId: string, error: unknown) {
    const code = safeCode(error);
    const runtimeUnavailable = isRuntimeReadinessFailure(error);
    const initial = await this.prisma.projectRun.findUnique({ where: { id: projectRunId }, select: { projectId: true } });
    if (!initial) return;
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${initial.projectId}`}))`);
      const run = await tx.projectRun.findUnique({
        where: { id: projectRunId },
        select: { status: true, executionOwner: true, executionAdmittedAt: true },
      });
      if (!run || run.executionOwner !== "vnext"
        || (run.status !== ProjectRunStatus.queued && run.status !== ProjectRunStatus.running)) return;
      await tx.crowdDispatchOutbox.updateMany({
        where: { plan: { projectRunId }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        data: {
          state: CrowdDispatchState.blocked,
          blockedReasons: ["vnext_preparation_retryable"],
          lastError: code,
          vnextPreparationAttempts: { increment: 1 },
          availableAt: new Date(now.getTime() + 30_000),
        },
      });
      const active = await tx.crowdDispatchOutbox.findMany({
        where: { plan: { projectRunId }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        select: { vnextPreparationAttempts: true },
      });
      if (!active.length || active.some((outbox) => outbox.vnextPreparationAttempts < 3)) return;
      if (runtimeUnavailable) {
        await tx.crowdDispatchOutbox.updateMany({
          where: { plan: { projectRunId }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
          data: { blockedReasons: ["vnext_runtime_not_ready"], availableAt: null },
        });
        await tx.auditEvent.create({
          data: {
            action: "crowd.vnext.runtime_waiting",
            entity: "project_run",
            entityId: projectRunId,
            metadata: { failureCode: code, externalWriteCreated: false },
          },
        });
        return;
      }
      if (run.executionAdmittedAt) {
        await tx.crowdDispatchOutbox.updateMany({
          where: { plan: { projectRunId }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
          data: { blockedReasons: ["vnext_canonical_recovery_pending"], availableAt: null },
        });
        await tx.auditEvent.create({
          data: {
            action: "crowd.vnext.canonical_recovery_pending",
            entity: "project_run",
            entityId: projectRunId,
            metadata: { failureCode: code, externalWriteCreated: false },
          },
        });
        return;
      }
      await tx.placementConveyor.updateMany({
        where: { projectRunId, status: "ADMISSION_PENDING" },
        data: { status: "STOPPED", stopRequestedAt: now, finishedAt: now },
      });
      await tx.crowdDispatchOutbox.updateMany({
        where: { plan: { projectRunId }, state: { in: [CrowdDispatchState.blocked, CrowdDispatchState.ready] } },
        data: { blockedReasons: ["vnext_preparation_exhausted"], availableAt: null },
      });
      await tx.crowdPlacementPlan.updateMany({
        where: { projectRunId, status: { in: [CrowdPlacementPlanStatus.queue_pending, CrowdPlacementPlanStatus.queued] } },
        data: { status: CrowdPlacementPlanStatus.manual_review, statusReason: "vnext_preparation_exhausted" },
      });
      await tx.crowdPlanRun.updateMany({ where: { projectRunId }, data: { status: "manual_review" } });
      await tx.projectRun.update({ where: { id: projectRunId }, data: { status: ProjectRunStatus.manual_review, executionReconciledAt: now } });
      await tx.project.updateMany({
        where: { id: initial.projectId, status: { notIn: [ProjectStatus.paused, ProjectStatus.stopped] } },
        data: { status: ProjectStatus.manual_review },
      });
      await tx.auditEvent.create({
        data: {
          action: "crowd.vnext.preparation_exhausted",
          entity: "project_run",
          entityId: projectRunId,
          metadata: { failureCode: code, maxAttempts: 3, externalWriteCreated: false },
        },
      });
    });
  }

  private async updateActiveProjection(outboxId: string, planId: string, state: CrowdDispatchState, status: CrowdPlacementPlanStatus, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.crowdDispatchOutbox.updateMany({
        where: { id: outboxId, state: { notIn: [CrowdDispatchState.dispatched, CrowdDispatchState.dead_letter] } },
        data: { state, blockedReasons: [], lastError: null },
      });
      await tx.crowdPlacementPlan.updateMany({ where: { id: planId, status: { notIn: [CrowdPlacementPlanStatus.verified, CrowdPlacementPlanStatus.failed] } }, data: { status, statusReason: reason } });
    });
  }

  private async recordVerified(outboxId: string, planId: string, attempt: { id: string; placementEvidenceId: string | null; placementEvidence: { id: string; publicUrl: string; finalUrl: string | null; httpStatus: number | null; publicLinkClass: string | null; checkedAt: Date } | null }, targetUrl: string) {
    const evidence = attempt.placementEvidence!;
    await this.prisma.$transaction(async (tx) => {
      await lockCrowdPlan(tx, planId);
      const plan = await tx.crowdPlacementPlan.findUnique({ where: { id: planId }, select: { publicVerifiedAt: true, verificationAttempt: true, planRunId: true } });
      if (!plan || plan.publicVerifiedAt) return;
      const checkedAt = evidence.checkedAt;
      await tx.crowdVerificationCheck.create({ data: {
        planId,
        attempt: plan.verificationAttempt + 1,
        status: CrowdVerificationStatus.public,
        permalink: evidence.finalUrl ?? evidence.publicUrl,
        expectedTargetUrl: targetUrl,
        expectedLinkFound: true,
        reason: "canonical_vnext_verified_public",
        evidence: { placementEvidenceId: evidence.id, conveyorAttemptId: attempt.id, httpStatus: evidence.httpStatus, publicLinkClass: evidence.publicLinkClass } as Prisma.InputJsonValue,
        checkedAt,
      } });
      await tx.crowdDispatchOutbox.update({ where: { id: outboxId }, data: { state: CrowdDispatchState.dispatched, dispatchedAt: checkedAt, lastError: null } });
      await tx.crowdPlacementPlan.update({ where: { id: planId }, data: {
        status: CrowdPlacementPlanStatus.verified,
        statusReason: "canonical_vnext_verified_public",
        submittedAt: checkedAt,
        publicVerifiedAt: checkedAt,
        verificationAttempt: plan.verificationAttempt + 1,
        nextVerificationAt: null,
      } });
      await reconcilePlanRunProjection(tx, plan.planRunId);
      await tx.auditEvent.create({ data: {
        action: "crowd.vnext.verified_public",
        entity: "crowd_placement_plan",
        entityId: planId,
        metadata: { placementEvidenceId: evidence.id, conveyorAttemptId: attempt.id, externalWriteCreated: true },
      } });
    });
  }

  private async recordTerminalFailure(outboxId: string, planId: string, attempt: { id: string; outcome: string | null; blockerCode: string | null }) {
    const reason = attempt.blockerCode ?? attempt.outcome ?? "vnext_terminal_failure";
    const ambiguous = reason.includes("RECONCILIATION") || ["HUMAN_REQUIRED", "HUMAN_ASSISTED"].includes(attempt.outcome ?? "");
    const adapterRepair = reason.startsWith("adapter-replay-") || reason === "EXACT_ADAPTER_NOT_EXECUTABLE";
    const status = adapterRepair ? CrowdPlacementPlanStatus.adapter_repair
      : ambiguous ? CrowdPlacementPlanStatus.manual_review
        : CrowdPlacementPlanStatus.failed;
    await this.prisma.$transaction(async (tx) => {
      await lockCrowdPlan(tx, planId);
      const plan = await tx.crowdPlacementPlan.findUnique({ where: { id: planId }, select: { planRunId: true } });
      if (!plan) return;
      await tx.crowdDispatchOutbox.updateMany({ where: { id: outboxId, state: { notIn: [CrowdDispatchState.dispatched, CrowdDispatchState.dead_letter] } }, data: { state: CrowdDispatchState.dead_letter, lastError: reason } });
      await tx.crowdPlacementPlan.updateMany({ where: { id: planId, status: { not: CrowdPlacementPlanStatus.verified } }, data: { status, statusReason: reason, nextVerificationAt: null } });
      await reconcilePlanRunProjection(tx, plan.planRunId);
      await tx.auditEvent.create({ data: {
        action: "crowd.vnext.terminal",
        entity: "crowd_placement_plan",
        entityId: planId,
        metadata: { conveyorAttemptId: attempt.id, outcome: attempt.outcome, blockerCode: attempt.blockerCode, externalWriteCreated: false },
      } });
    });
  }
}

function canonicalPublicEvidence(evidence: { verificationStatus: string; sourceLane: string; publicUrl: string } | null) {
  return Boolean(evidence && evidence.verificationStatus === "verified" && evidence.sourceLane === "VNEXT" && /^https:\/\//u.test(evidence.publicUrl));
}

async function reconcilePlanRunProjection(tx: Prisma.TransactionClient, planRunId: string) {
  const plans = await tx.crowdPlacementPlan.findMany({ where: { planRunId }, select: { status: true } });
  const active = plans.some((plan) => ["queue_pending", "queued", "running", "pending_moderation"].includes(plan.status));
  const attention = plans.some((plan) => ["manual_review", "adapter_repair"].includes(plan.status));
  const status = active ? "running" : attention ? "manual_review" : "completed";
  await tx.crowdPlanRun.update({ where: { id: planRunId }, data: { status } });
}

function frozenSnapshot(plan: VnextPlan, approval: NonNullable<VnextPlan["activeApproval"]>, accountId: string) {
  return {
    version: 1,
    plan: { id: plan.id, projectId: plan.projectId, projectRunId: plan.projectRunId, siteId: plan.siteId, targetLinkId: plan.targetLinkId, policyVersion: plan.policyVersion },
    opportunity: { id: approval.opportunity.id, canonicalUrl: approval.opportunity.canonicalUrl, action: approval.opportunity.recommendedAction, contextHash: approval.opportunity.contextHash, termsPolicyHash: approval.opportunity.termsPolicyHash },
    draft: { id: approval.draftRevision.id, revision: approval.draftRevision.revision, contentHash: approval.draftRevision.contentHash, identityRef: approval.draftRevision.identityRef, targetUrl: approval.draftRevision.targetUrl },
    scenario: approval.scenario ? { id: approval.scenario.id, version: approval.scenario.version } : null,
    permission: approval.permissionEvidence ? { id: approval.permissionEvidence.id, registryDigest: approval.permissionEvidence.registryDigest, documentHash: approval.permissionEvidence.documentHash, scope: [...approval.permissionEvidence.scope].sort() } : null,
    account: accountId ? { id: accountId } : null,
    decision: approval.decision,
  };
}

function parseAccountId(identityRef: string) {
  const match = /^site-account:([A-Za-z0-9._-]+)$/u.exec(identityRef.trim());
  if (!match) throw conflict("site_account_binding_invalid");
  return match[1]!;
}

function conflict(code: string) {
  return new ConflictException({ message: code, code });
}

function safeCode(error: unknown) {
  const value = errorValue(error);
  if (typeof value !== "string" || !value.trim()) return "crowd_vnext_preparation_failed";
  const normalized = value.trim().slice(0, 200).replace(/[^A-Za-z0-9:_-]/gu, "_");
  return normalized || "crowd_vnext_preparation_failed";
}

function isRuntimeReadinessFailure(error: unknown) {
  const value = errorValue(error);
  return typeof value === "string" && (
    value.startsWith("CANONICAL_BROWSER_EXECUTION_DISABLED")
    || value.startsWith("CANONICAL_BROWSER_RUNTIME_NOT_READY")
  );
}

function errorValue(error: unknown) {
  if (error instanceof ConflictException) {
    const response = error.getResponse();
    return typeof response === "string" ? response : (response as { code?: unknown }).code;
  }
  return error instanceof Error ? error.message : null;
}

function money(value: number) {
  return Number(value.toFixed(6));
}

async function lockCrowdPlan(tx: Prisma.TransactionClient, planId: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`crowd-plan:${planId}`}))`);
}
