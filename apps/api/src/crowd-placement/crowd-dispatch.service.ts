import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException
} from "@nestjs/common";
import {
  CrowdDispatchState,
  CrowdOpportunityAction,
  CrowdPlacementPlanStatus,
  CrowdVerificationStatus,
  EmailStatus,
  JobPurpose,
  JobStatus,
  Prisma,
  ProjectRunStatus,
  ProjectStatus,
  SiteStatus
} from "@prisma/client";
import { QueueService } from "../common/queue.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { ResourceLeaseService } from "../common/resource-lease.service";
import { PrismaService } from "../prisma/prisma.service";
import { reconcileProjectStatusTx } from "../projects/project-placement-status";
import { verifyPublicLink } from "../sites/site-public-link-verifier";
import { requiredPermissionScopes, stableHash } from "./crowd-placement-policy";
import { CrowdVnextDispatchService } from "./crowd-vnext-dispatch.service";
import { crowdWriteCapabilities } from "./crowd-write-capabilities";
export { crowdWriteCapabilities } from "./crowd-write-capabilities";

const CROWD_DISPATCH_WRITER = buildWriterStamp("crowd-dispatch-service");

const ACTIVE_PROJECT_STATUSES = new Set<ProjectStatus>([
  ProjectStatus.planning,
  ProjectStatus.awaiting_approval,
  ProjectStatus.queued,
  ProjectStatus.running
]);
const ACTIVE_RUN_STATUSES = new Set<ProjectRunStatus>([
  ProjectRunStatus.planning,
  ProjectRunStatus.awaiting_approval,
  ProjectRunStatus.queued,
  ProjectRunStatus.running
]);

const DISPATCH_PLAN_INCLUDE = Prisma.validator<Prisma.CrowdPlacementPlanInclude>()({
  project: { select: { id: true, status: true, requiredLinks: true, placementPolicy: true } },
  projectRun: { select: { id: true, status: true } },
  site: { select: { id: true, domain: true, status: true, automationAllowed: true, disabledUntil: true, errorStreak: true } },
  targetLink: true,
  activeApproval: {
    include: {
      opportunity: true,
      draftRevision: true,
      scenario: true,
      permissionEvidence: true,
      dispatchOutbox: { include: { job: true } }
    }
  }
});

type DispatchPlan = Prisma.CrowdPlacementPlanGetPayload<{ include: typeof DISPATCH_PLAN_INCLUDE }>;

export interface CrowdWorkerEnvelope {
  mode: "submit" | "reconcile_only";
  outboxId: string;
  approvalId: string;
  adapterKey: "discourse-posts-v1";
  action: "reply_existing" | "create_topic";
  operation: "reply_topic" | "create_topic";
  endpointUrl: string;
  contextUrl: string;
  title?: string;
  body: string;
  targetUrl: string;
  identityRef: string;
  snapshotHash: string;
  dedupeKey: string;
  termsPolicyHash: string;
}

export interface CrowdWorkerResult {
  attempt: number;
  placedUrl: string;
  anchor?: string;
  placedAt?: string;
  crowd: {
    snapshotHash: string;
    externalPostId: string;
    submissionConfirmed: true;
  };
}

export interface CrowdWorkerError {
  attempt: number;
  stage: string;
  message: string;
  type?: string;
  screenshotPath?: string;
  tracePath?: string;
  logPath?: string;
  context?: Record<string, unknown>;
}

@Injectable()
export class CrowdDispatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly resourceLeases: ResourceLeaseService,
    private readonly vnextDispatch: CrowdVnextDispatchService,
  ) {}

  capabilities(siteId?: string, adapterKey?: string | null) {
    return crowdWriteCapabilities(siteId, adapterKey);
  }

  legacyDispatchRuntimeEnabled() {
    return this.queue.legacyPlacementQueueEnabled();
  }

  async queuePlan(planId: string, userId: string) {
    return this.vnextDispatch.queuePlan(planId, userId);
  }

  processVnextSettlements(limit = 10) {
    return this.vnextDispatch.processSettlements(limit);
  }

  processVnextPreparationRecoveries(limit = 1) {
    return this.vnextDispatch.processPreparationRecoveries(limit);
  }

  async processDispatchOutbox(limit = 1, exactOutboxId?: string) {
    if (!this.queue.legacyPlacementQueueEnabled() || process.env.PLACEMENT_MUTATION_ENABLED !== "true") {
      return { processed: 0, delivered: 0, disabled: true };
    }
    const candidates = await this.prisma.crowdDispatchOutbox.findMany({
      where: {
        ...(exactOutboxId ? { id: exactOutboxId } : {}),
        placementConveyorId: null,
        plan: { projectRun: { executionOwner: "crowd" } },
        state: CrowdDispatchState.ready,
        queueDeliveredAt: null,
        OR: [{ availableAt: null }, { availableAt: { lte: new Date() } }]
      },
      orderBy: { createdAt: "asc" },
      take: Math.max(1, Math.min(limit, 10)),
      select: { id: true }
    });
    let delivered = 0;
    for (const candidate of candidates) {
      let binding: { outboxId: string; jobId: string } | null = null;
      try {
        binding = await this.bindJob(candidate.id);
        await this.queue.addPlacementJob(binding.jobId, { removeOnComplete: true, removeOnFail: false });
        const now = new Date();
        await this.prisma.$transaction(async (tx) => {
          const updated = await tx.crowdDispatchOutbox.updateMany({
            where: { id: binding!.outboxId, jobId: binding!.jobId, state: CrowdDispatchState.ready, queueDeliveredAt: null },
            data: { queueDeliveredAt: now, lastError: null }
          });
          if (!updated.count) return;
          const outbox = await tx.crowdDispatchOutbox.findUniqueOrThrow({ where: { id: binding!.outboxId }, select: { planId: true } });
          await tx.crowdPlacementPlan.update({
            where: { id: outbox.planId },
            data: { status: CrowdPlacementPlanStatus.queued, statusReason: "worker_queued" }
          });
          await tx.auditEvent.create({
            data: {
              action: "crowd.queue.delivered",
              entity: "crowd_dispatch_outbox",
              entityId: binding!.outboxId,
              metadata: { jobId: binding!.jobId, externalWriteCreated: false }
            }
          });
        });
        delivered += 1;
      } catch (error) {
        await this.prisma.crowdDispatchOutbox.updateMany({
          where: { id: candidate.id, state: CrowdDispatchState.ready },
          data: { lastError: safeCode(error, "queue_delivery_failed"), availableAt: new Date(Date.now() + 30_000) }
        }).catch(() => undefined);
      }
    }
    return { processed: candidates.length, delivered, disabled: false };
  }

  async claimFailureTx(tx: Prisma.TransactionClient, jobId: string) {
    const binding = await tx.crowdDispatchOutbox.findUnique({
      where: { jobId },
      select: { id: true, state: true, queueDeliveredAt: true, planId: true }
    });
    if (!binding) return "crowd_dispatch_binding_missing";
    if (binding.state === CrowdDispatchState.dispatching) return null;
    if (binding.state !== CrowdDispatchState.ready || !binding.queueDeliveredAt) return "crowd_dispatch_not_ready";
    const plan = await this.loadPlanTx(tx, binding.planId);
    return this.preflightFailureTx(tx, plan);
  }

  async isReconciliationTx(tx: Prisma.TransactionClient, jobId: string) {
    const binding = await tx.crowdDispatchOutbox.findUnique({ where: { jobId }, select: { state: true, mutationStartedAt: true } });
    return binding?.state === CrowdDispatchState.dispatching && Boolean(binding.mutationStartedAt);
  }

  async isReconciliation(jobId: string) {
    return this.prisma.$transaction((tx) => this.isReconciliationTx(tx, jobId));
  }

  async markClaimedTx(tx: Prisma.TransactionClient, jobId: string) {
    const outbox = await tx.crowdDispatchOutbox.findUnique({ where: { jobId }, select: { planId: true, state: true } });
    if (!outbox) return;
    if (outbox.state === CrowdDispatchState.dispatching) return;
    const plan = await tx.crowdPlacementPlan.findUniqueOrThrow({ where: { id: outbox.planId }, select: { planRunId: true } });
    await tx.crowdPlacementPlan.update({
      where: { id: outbox.planId },
      data: { status: CrowdPlacementPlanStatus.running, statusReason: "worker_claimed" }
    });
    await tx.crowdPlanRun.update({ where: { id: plan.planRunId }, data: { status: "running" } });
  }

  async cancelBeforeMutationTx(tx: Prisma.TransactionClient, jobId: string, reason: string) {
    const outbox = await tx.crowdDispatchOutbox.findUnique({ where: { jobId }, select: { id: true, planId: true } });
    if (!outbox) return;
    const plan = await tx.crowdPlacementPlan.findUnique({ where: { id: outbox.planId }, select: { planRunId: true } });
    await tx.crowdDispatchOutbox.update({
      where: { id: outbox.id },
      data: { state: CrowdDispatchState.dead_letter, lastError: reason }
    });
    await tx.crowdPlacementPlan.update({
      where: { id: outbox.planId },
      data: { status: CrowdPlacementPlanStatus.manual_review, statusReason: reason }
    });
    if (plan) await tx.crowdPlanRun.update({ where: { id: plan.planRunId }, data: { status: "manual_review" } });
  }

  async getWorkerEnvelope(jobId: string): Promise<CrowdWorkerEnvelope> {
    const outbox = await this.prisma.crowdDispatchOutbox.findUnique({
      where: { jobId },
      include: { plan: { include: DISPATCH_PLAN_INCLUDE }, approval: true }
    });
    if (!outbox) throw new ConflictException({ message: "Crowd dispatch binding is missing", code: "crowd_dispatch_binding_missing" });
    if (outbox.state !== CrowdDispatchState.dispatching) {
      const failure = await this.prisma.$transaction((tx) => this.preflightFailureTx(tx, outbox.plan));
      if (failure) throw new ConflictException({ message: "Crowd runtime preflight failed", code: failure });
    }
    return parseWorkerEnvelope(outbox, outbox.state === CrowdDispatchState.dispatching ? "reconcile_only" : "submit");
  }

  async startMutation(jobId: string, attempt: number) {
    return this.prisma.$transaction(async (tx) => {
      const job = await tx.job.findUnique({ where: { id: jobId }, select: { status: true, attempt: true } });
      if (!job || job.status !== JobStatus.running || job.attempt !== attempt) {
        throw new ConflictException({ message: "Worker does not own the active Crowd attempt", code: "job_attempt_not_owned" });
      }
      const outbox = await tx.crowdDispatchOutbox.findUnique({ where: { jobId }, select: { id: true, planId: true, state: true, mutationStartedAt: true, mutationAttempt: true } });
      if (!outbox) throw new ConflictException({ message: "Crowd dispatch binding is missing", code: "crowd_dispatch_binding_missing" });
      await lockPlan(tx, outbox.planId);
      if (outbox.state === CrowdDispatchState.dispatching && outbox.mutationStartedAt) {
        if (outbox.mutationAttempt !== attempt) {
          throw new ConflictException({ message: "Crowd mutation checkpoint belongs to an earlier attempt; only reconciliation is allowed", code: "crowd_mutation_already_started" });
        }
        return { allowed: true as const, startedAt: outbox.mutationStartedAt, replayed: true };
      }
      if (outbox.state !== CrowdDispatchState.ready) {
        throw new ConflictException({ message: `Crowd mutation cannot start from ${outbox.state}`, code: "crowd_dispatch_not_ready" });
      }
      const plan = await this.loadPlanTx(tx, outbox.planId);
      const failure = await this.preflightFailureTx(tx, plan);
      if (failure) throw new ConflictException({ message: "Crowd mutation preflight failed", code: failure });
      const now = new Date();
      const claimed = await tx.crowdDispatchOutbox.updateMany({
        where: { id: outbox.id, state: CrowdDispatchState.ready, mutationStartedAt: null },
        data: { state: CrowdDispatchState.dispatching, mutationStartedAt: now, mutationAttempt: attempt, attemptCount: { increment: 1 } }
      });
      if (!claimed.count) throw new ConflictException({ message: "Crowd mutation checkpoint was already claimed", code: "crowd_mutation_checkpoint_conflict" });
      await tx.auditEvent.create({
        data: {
          action: "crowd.mutation.started",
          entity: "crowd_dispatch_outbox",
          entityId: outbox.id,
          metadata: { jobId, attempt, externalWriteCreated: false }
        }
      });
      return { allowed: true as const, startedAt: now, replayed: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordWorkerResult(jobId: string, input: CrowdWorkerResult) {
    if (!input.crowd?.submissionConfirmed || !input.crowd.externalPostId?.trim()) {
      throw new BadRequestException("Crowd result requires confirmed externalPostId");
    }
    const outbox = await this.prisma.crowdDispatchOutbox.findUnique({
      where: { jobId },
      include: { plan: { include: { targetLink: true, project: true } }, job: { include: { placement: true } } }
    });
    if (!outbox?.job) throw new NotFoundException("Crowd dispatch job not found");
    if (outbox.job.status === JobStatus.succeeded && outbox.job.placement?.placedUrl === input.placedUrl) return outbox.job.placement;
    if (outbox.job.status !== JobStatus.running || outbox.job.attempt !== input.attempt) {
      throw new ConflictException("Crowd result callback is stale or duplicated");
    }
    if (outbox.state !== CrowdDispatchState.dispatching || !outbox.mutationStartedAt) {
      throw new ConflictException({ message: "Crowd mutation checkpoint was not acquired", code: "crowd_mutation_checkpoint_missing" });
    }
    if (input.crowd.snapshotHash !== outbox.snapshotHash) {
      throw new ConflictException({ message: "Crowd result snapshot differs from approved snapshot", code: "crowd_snapshot_mismatch" });
    }
    assertSameSite(input.placedUrl, outbox.plan.siteId, await this.siteDomain(outbox.plan.siteId));

    const verification = await verifyPublicLink({
      placedUrl: input.placedUrl,
      targetUrl: outbox.plan.targetLink.url,
      expectedAnchor: outbox.plan.targetLink.anchor
    });
    const now = input.placedAt ? new Date(input.placedAt) : new Date();
    const publicNow = crowdVerificationAccepted(outbox.plan.project.placementPolicy, verification);
    const qualityRejected = verification.classification !== "blocked" && !publicNow;
    const nextVerificationAt = qualityRejected
      ? null
      : new Date(now.getTime() + (publicNow ? 24 * 60 * 60_000 : 15 * 60_000));
    const moderationDeadlineAt = new Date(now.getTime() + moderationTimeoutMs());

    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, outbox.planId);
      const claimed = await tx.job.updateMany({
        where: { id: jobId, status: JobStatus.running, attempt: input.attempt },
        data: {
          status: qualityRejected ? JobStatus.manual_review : JobStatus.succeeded,
          finalReason: qualityRejected ? "crowd_public_link_quality_rejected" : publicNow ? "crowd_public_verified" : "crowd_pending_moderation",
          finishedAt: now,
          ...CROWD_DISPATCH_WRITER,
        }
      });
      if (!claimed.count) throw new ConflictException("Crowd result callback is stale or duplicated");
      const placement = await tx.placement.upsert({
        where: { jobId },
        update: {
          placedUrl: input.placedUrl,
          anchor: input.anchor ?? outbox.plan.targetLink.anchor,
          status: qualityRejected ? "manual_review" : publicNow ? "succeeded" : "pending_moderation",
          publicLinkClass: publicNow ? verification.classification : null,
          publicLinkReason: verification.reason,
          publicLinkVerifiedAt: publicNow ? now : null,
          placedAt: now,
          ...CROWD_DISPATCH_WRITER,
        },
        create: {
          projectId: outbox.plan.projectId,
          siteId: outbox.plan.siteId,
          jobId,
          placedUrl: input.placedUrl,
          anchor: input.anchor ?? outbox.plan.targetLink.anchor,
          status: qualityRejected ? "manual_review" : publicNow ? "succeeded" : "pending_moderation",
          publicLinkClass: publicNow ? verification.classification : null,
          publicLinkReason: verification.reason,
          publicLinkVerifiedAt: publicNow ? now : null,
          placedAt: now,
          ...CROWD_DISPATCH_WRITER,
        }
      });
      await tx.crowdVerificationCheck.create({
        data: {
          planId: outbox.planId,
          jobId,
          attempt: 1,
          status: qualityRejected
            ? CrowdVerificationStatus.manual_review
            : publicNow ? CrowdVerificationStatus.public : CrowdVerificationStatus.pending_moderation,
          permalink: input.placedUrl,
          externalPostId: input.crowd.externalPostId,
          expectedTargetUrl: outbox.plan.targetLink.url,
          expectedLinkFound: publicNow,
          reason: verification.reason,
          evidence: { classification: verification.classification, cooldown: verification.cooldown ?? false },
          checkedAt: now
        }
      });
      await tx.crowdDispatchOutbox.update({
        where: { id: outbox.id },
        data: { state: CrowdDispatchState.dispatched, dispatchedAt: now, lastError: null }
      });
      await tx.crowdPlacementPlan.update({
        where: { id: outbox.planId },
        data: {
          status: qualityRejected
            ? CrowdPlacementPlanStatus.manual_review
            : publicNow ? CrowdPlacementPlanStatus.verified : CrowdPlacementPlanStatus.pending_moderation,
          statusReason: qualityRejected ? "public_link_quality_rejected" : publicNow ? "public_link_verified" : "pending_moderation",
          submittedAt: now,
          publicVerifiedAt: publicNow ? now : null,
          verificationAttempt: 1,
          nextVerificationAt,
          moderationDeadlineAt
        }
      });
      await tx.crowdPlanRun.update({
        where: { id: outbox.plan.planRunId },
        data: { status: qualityRejected ? "manual_review" : publicNow ? "running" : "pending_moderation" }
      });
      await this.resourceLeases.releaseJobLeasesTx(tx, jobId, "crowd_submission_completed");
      await tx.auditEvent.create({
        data: {
          action: qualityRejected
            ? "crowd.verification.quality_rejected"
            : publicNow ? "crowd.verification.public" : "crowd.verification.pending_moderation",
          entity: "crowd_placement_plan",
          entityId: outbox.planId,
          metadata: { jobId, placementId: placement.id, externalPostId: input.crowd.externalPostId, externalWriteCreated: true }
        }
      });
      if (publicNow) {
        await reconcileProjectStatusTx(tx, outbox.plan.projectId, outbox.plan.project.requiredLinks, outbox.plan.project.placementPolicy);
      } else if (qualityRejected) {
        await tx.project.updateMany({ where: { id: outbox.plan.projectId, status: { not: ProjectStatus.stopped } }, data: { status: ProjectStatus.manual_review } });
        await tx.projectRun.updateMany({ where: { id: outbox.plan.projectRunId, status: { not: ProjectRunStatus.stopped } }, data: { status: ProjectRunStatus.manual_review } });
      } else {
        await tx.project.updateMany({ where: { id: outbox.plan.projectId, status: { notIn: [ProjectStatus.paused, ProjectStatus.stopped] } }, data: { status: ProjectStatus.running } });
        await tx.projectRun.updateMany({ where: { id: outbox.plan.projectRunId, status: { notIn: [ProjectRunStatus.paused, ProjectRunStatus.stopped] } }, data: { status: ProjectRunStatus.running } });
      }
      return placement;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async recordWorkerError(jobId: string, input: CrowdWorkerError) {
    const outbox = await this.prisma.crowdDispatchOutbox.findUnique({ where: { jobId }, include: { job: true, plan: true } });
    if (!outbox?.job) throw new NotFoundException("Crowd dispatch job not found");
    if (outbox.job.status !== JobStatus.running || outbox.job.attempt !== input.attempt) {
      throw new ConflictException("Crowd error callback is stale or duplicated");
    }
    const now = new Date();
    const afterMutation = Boolean(outbox.mutationStartedAt);
    const reconciliationFinishedWithoutMatch = input.type === "crowd_reconcile_not_found";
    const adapterRepair = ["adapter_contract", "adapter_drift", "adapter_not_available"].includes(input.type ?? "");
    const reason = safeText(input.message, 500);
    return this.prisma.$transaction(async (tx) => {
      await lockPlan(tx, outbox.planId);
      const claimed = await tx.job.updateMany({
        where: { id: jobId, status: JobStatus.running, attempt: input.attempt },
        data: { status: JobStatus.manual_review, finalReason: afterMutation ? "crowd_submit_outcome_unknown" : reason, finishedAt: now, ...CROWD_DISPATCH_WRITER }
      });
      if (!claimed.count) throw new ConflictException("Crowd error callback is stale or duplicated");
      await tx.errorRecord.create({
        data: {
          projectId: outbox.plan.projectId,
          siteId: outbox.plan.siteId,
          jobId,
          stage: safeText(input.stage, 100),
          message: reason,
          type: safeText(input.type ?? "crowd_runtime", 100),
          screenshotPath: input.screenshotPath,
          tracePath: input.tracePath,
          logPath: input.logPath,
          context: (input.context ?? {}) as Prisma.InputJsonValue
        }
      });
      await tx.crowdDispatchOutbox.update({
        where: { id: outbox.id },
        data: afterMutation
          ? { state: CrowdDispatchState.dispatching, lastError: reason, reconcileRequiredAt: reconciliationFinishedWithoutMatch ? null : now }
          : { state: CrowdDispatchState.dead_letter, lastError: reason }
      });
      await tx.crowdPlacementPlan.update({
        where: { id: outbox.planId },
        data: {
          status: adapterRepair ? CrowdPlacementPlanStatus.adapter_repair : CrowdPlacementPlanStatus.manual_review,
          statusReason: afterMutation
            ? reconciliationFinishedWithoutMatch ? "reconcile_not_found_manual_review" : "submit_outcome_unknown_reconcile_required"
            : reason,
          nextVerificationAt: null
        }
      });
      await tx.crowdPlanRun.update({ where: { id: outbox.plan.planRunId }, data: { status: "manual_review" } });
      await tx.project.updateMany({ where: { id: outbox.plan.projectId, status: { not: ProjectStatus.stopped } }, data: { status: ProjectStatus.manual_review } });
      await tx.projectRun.updateMany({ where: { id: outbox.plan.projectRunId, status: { not: ProjectRunStatus.stopped } }, data: { status: ProjectRunStatus.manual_review } });
      await this.resourceLeases.releaseJobLeasesTx(tx, jobId, "crowd_manual_review");
      await tx.auditEvent.create({
        data: {
          action: reconciliationFinishedWithoutMatch
            ? "crowd.reconcile.not_found"
            : afterMutation ? "crowd.submit.outcome_unknown" : "crowd.submit.failed_before_mutation",
          entity: "crowd_dispatch_outbox",
          entityId: outbox.id,
          metadata: { jobId, stage: input.stage, reconcileRequired: afterMutation, externalWriteCreated: afterMutation }
        }
      });
      return { status: "manual_review", reconcileRequired: afterMutation && !reconciliationFinishedWithoutMatch };
    });
  }

  async processReconciliations(limit = 1) {
    if (!this.queue.legacyPlacementQueueEnabled()) return { processed: 0, queued: 0, disabled: true };
    const candidates = await this.prisma.crowdDispatchOutbox.findMany({
      where: {
        state: CrowdDispatchState.dispatching,
        mutationStartedAt: { not: null },
        reconcileRequiredAt: { lte: new Date() },
        job: { status: JobStatus.manual_review, attempt: { lt: 3 } }
      },
      orderBy: { reconcileRequiredAt: "asc" },
      take: Math.max(1, Math.min(limit, 5)),
      select: { id: true, jobId: true }
    });
    let queued = 0;
    for (const candidate of candidates) {
      if (!candidate.jobId) continue;
      const prepared = await this.prisma.$transaction(async (tx) => {
        const changed = await tx.job.updateMany({
          where: { id: candidate.jobId!, status: JobStatus.manual_review, attempt: { lt: 3 } },
          data: { status: JobStatus.queued, finalReason: "crowd_read_only_reconcile", finishedAt: null, queuedAt: new Date(), ...CROWD_DISPATCH_WRITER }
        });
        return changed.count > 0;
      });
      if (!prepared) continue;
      try {
        await this.queue.addPlacementJob(candidate.jobId, { removeOnComplete: true, removeOnFail: false });
        await this.prisma.crowdDispatchOutbox.update({
          where: { id: candidate.id },
          data: { reconcileRequiredAt: null, lastError: "crowd_read_only_reconcile_queued" }
        });
        queued += 1;
      } catch {
        await this.prisma.$transaction(async (tx) => {
          await tx.job.updateMany({
            where: { id: candidate.jobId!, status: JobStatus.queued },
            data: { status: JobStatus.manual_review, finalReason: "crowd_reconcile_queue_failed", finishedAt: new Date(), ...CROWD_DISPATCH_WRITER }
          });
          await tx.crowdDispatchOutbox.update({
            where: { id: candidate.id },
            data: { reconcileRequiredAt: new Date(Date.now() + 30_000), lastError: "crowd_reconcile_queue_failed" }
          });
        });
      }
    }
    return { processed: candidates.length, queued };
  }

  async processDueVerifications(limit = 2) {
    const plans = await this.prisma.crowdPlacementPlan.findMany({
      where: {
        status: { in: [CrowdPlacementPlanStatus.pending_moderation, CrowdPlacementPlanStatus.verified] },
        nextVerificationAt: { lte: new Date() },
        dispatchOutbox: { some: { jobId: { not: null } } }
      },
      orderBy: { nextVerificationAt: "asc" },
      take: Math.max(1, Math.min(limit, 10)),
      include: {
        targetLink: true,
        project: true,
        dispatchOutbox: { where: { jobId: { not: null } }, take: 1, include: { job: { include: { placement: true } } } }
      }
    });
    let publicCount = 0;
    let pending = 0;
    let removed = 0;
    let manualReview = 0;
    for (const plan of plans) {
      const outbox = plan.dispatchOutbox[0];
      const placement = outbox?.job?.placement;
      if (!outbox?.jobId || !placement) continue;
      const claimed = await this.prisma.crowdPlacementPlan.updateMany({
        where: {
          id: plan.id,
          status: plan.status,
          nextVerificationAt: { lte: new Date() }
        },
        data: { nextVerificationAt: new Date(Date.now() + 5 * 60_000) }
      });
      if (!claimed.count) continue;
      const result = await verifyPublicLink({
        placedUrl: placement.placedUrl,
        targetUrl: plan.targetLink.url,
        expectedAnchor: plan.targetLink.anchor
      });
      const now = new Date();
      const nextAttempt = plan.verificationAttempt + 1;
      const acceptedPublic = crowdVerificationAccepted(plan.project.placementPolicy, result);
      await this.prisma.$transaction(async (tx) => {
        await lockPlan(tx, plan.id);
        if (acceptedPublic) {
          publicCount += 1;
          await tx.crowdVerificationCheck.create({
            data: {
              planId: plan.id,
              jobId: outbox.jobId,
              attempt: nextAttempt,
              status: CrowdVerificationStatus.public,
              permalink: placement.placedUrl,
              expectedTargetUrl: plan.targetLink.url,
              expectedLinkFound: true,
              reason: result.reason,
              evidence: { classification: result.classification },
              checkedAt: now
            }
          });
          await tx.placement.update({
            where: { id: placement.id },
            data: { status: "succeeded", publicLinkClass: result.classification, publicLinkReason: result.reason, publicLinkVerifiedAt: now, ...CROWD_DISPATCH_WRITER }
          });
          await tx.crowdPlacementPlan.update({
            where: { id: plan.id },
            data: {
              status: CrowdPlacementPlanStatus.verified,
              statusReason: "public_link_verified",
              publicVerifiedAt: plan.publicVerifiedAt ?? now,
              verificationAttempt: nextAttempt,
              nextVerificationAt: nextAttempt < 3
                ? new Date(now.getTime() + (nextAttempt === 2 ? 6 * 24 : 24) * 60 * 60_000)
                : null
            }
          });
          await reconcileProjectStatusTx(tx, plan.projectId, plan.project.requiredLinks, plan.project.placementPolicy);
          return;
        }

        if (result.cooldown) {
          pending += 1;
          await tx.crowdVerificationCheck.create({
            data: {
              planId: plan.id,
              jobId: outbox.jobId,
              attempt: nextAttempt,
              status: CrowdVerificationStatus.pending_moderation,
              permalink: placement.placedUrl,
              expectedTargetUrl: plan.targetLink.url,
              reason: result.reason,
              evidence: { transient: true, classification: result.classification },
              checkedAt: now
            }
          });
          await tx.crowdPlacementPlan.update({
            where: { id: plan.id },
            data: { verificationAttempt: nextAttempt, nextVerificationAt: new Date(now.getTime() + verificationDelayMs(nextAttempt)) }
          });
          return;
        }

        if (result.classification !== "blocked"
          && plan.status !== CrowdPlacementPlanStatus.verified
          && !plan.publicVerifiedAt) {
          manualReview += 1;
          await tx.crowdVerificationCheck.create({
            data: {
              planId: plan.id,
              jobId: outbox.jobId,
              attempt: nextAttempt,
              status: CrowdVerificationStatus.manual_review,
              permalink: placement.placedUrl,
              expectedTargetUrl: plan.targetLink.url,
              expectedLinkFound: true,
              reason: "public_link_quality_rejected",
              evidence: { classification: result.classification, verifierReason: result.reason },
              checkedAt: now
            }
          });
          await tx.placement.update({
            where: { id: placement.id },
            data: { status: "manual_review", publicLinkClass: result.classification, publicLinkReason: result.reason, publicLinkVerifiedAt: now, ...CROWD_DISPATCH_WRITER }
          });
          await tx.crowdPlacementPlan.update({
            where: { id: plan.id },
            data: { status: CrowdPlacementPlanStatus.manual_review, statusReason: "public_link_quality_rejected", verificationAttempt: nextAttempt, nextVerificationAt: null }
          });
          await tx.project.updateMany({ where: { id: plan.projectId, status: { not: ProjectStatus.stopped } }, data: { status: ProjectStatus.manual_review } });
          return;
        }

        if (plan.status === CrowdPlacementPlanStatus.verified || plan.publicVerifiedAt) {
          removed += 1;
          await tx.crowdVerificationCheck.create({
            data: {
              planId: plan.id,
              jobId: outbox.jobId,
              attempt: nextAttempt,
              status: CrowdVerificationStatus.removed,
              permalink: placement.placedUrl,
              expectedTargetUrl: plan.targetLink.url,
              reason: result.reason,
              checkedAt: now
            }
          });
          await tx.placement.update({ where: { id: placement.id }, data: { status: "removed", publicLinkReason: result.reason, ...CROWD_DISPATCH_WRITER } });
          await tx.crowdPlacementPlan.update({
            where: { id: plan.id },
            data: { status: CrowdPlacementPlanStatus.removed, statusReason: "public_link_removed", verificationAttempt: nextAttempt, nextVerificationAt: null }
          });
          await reconcileProjectStatusTx(tx, plan.projectId, plan.project.requiredLinks, plan.project.placementPolicy);
          return;
        }

        const deadlineReached = Boolean(plan.moderationDeadlineAt && plan.moderationDeadlineAt <= now);
        if (deadlineReached) manualReview += 1;
        else pending += 1;
        await tx.crowdVerificationCheck.create({
          data: {
            planId: plan.id,
            jobId: outbox.jobId,
            attempt: nextAttempt,
            status: deadlineReached ? CrowdVerificationStatus.manual_review : CrowdVerificationStatus.pending_moderation,
            permalink: placement.placedUrl,
            expectedTargetUrl: plan.targetLink.url,
            reason: deadlineReached ? "moderation_timeout" : result.reason,
            evidence: { classification: result.classification },
            checkedAt: now
          }
        });
        await tx.crowdPlacementPlan.update({
          where: { id: plan.id },
          data: deadlineReached
            ? { status: CrowdPlacementPlanStatus.manual_review, statusReason: "moderation_timeout", verificationAttempt: nextAttempt, nextVerificationAt: null }
            : { status: CrowdPlacementPlanStatus.pending_moderation, verificationAttempt: nextAttempt, nextVerificationAt: new Date(now.getTime() + verificationDelayMs(nextAttempt)) }
        });
        if (deadlineReached) {
          await tx.placement.update({ where: { id: placement.id }, data: { status: "manual_review", publicLinkReason: "moderation_timeout", ...CROWD_DISPATCH_WRITER } });
          await tx.project.updateMany({ where: { id: plan.projectId, status: { not: ProjectStatus.stopped } }, data: { status: ProjectStatus.manual_review } });
        }
      });
    }
    return { processed: plans.length, public: publicCount, pending, removed, manualReview };
  }

  private async bindJob(outboxId: string) {
    return this.prisma.$transaction(async (tx) => {
      const binding = await tx.crowdDispatchOutbox.findUnique({ where: { id: outboxId }, select: { id: true, planId: true, jobId: true, state: true } });
      if (!binding) throw new NotFoundException("Crowd dispatch intent not found");
      await lockPlan(tx, binding.planId);
      const plan = await this.loadPlanTx(tx, binding.planId);
      const failure = await this.preflightFailureTx(tx, plan);
      if (failure) throw new ConflictException({ message: "Crowd dispatch preflight failed", code: failure });
      const outbox = plan.activeApproval?.dispatchOutbox;
      if (!outbox || outbox.id !== outboxId || outbox.state !== CrowdDispatchState.ready) {
        throw new ConflictException({ message: "Crowd dispatch intent is no longer ready", code: "crowd_dispatch_not_ready" });
      }
      if (outbox.jobId) return { outboxId, jobId: outbox.jobId };
      const accountId = parseAccountId(plan.activeApproval!.draftRevision.identityRef);
      const account = await tx.siteAccountCredential.findUnique({ where: { id: accountId }, include: { emailAccount: true } });
      if (!account || account.siteId !== plan.siteId) throw new ConflictException({ message: "Approved forum account is unavailable", code: "site_account_unavailable" });
      const job = await tx.job.create({
        data: {
          projectId: plan.projectId,
          projectRunId: plan.projectRunId,
          siteId: plan.siteId,
          targetLinkId: plan.targetLinkId,
          emailAccountId: account.emailAccountId,
          sitePermissionEvidenceId: plan.activeApproval!.permissionEvidenceId,
          purpose: JobPurpose.crowd_forum_placement,
          executorType: "playwright",
          priority: 50,
          maxAttempts: 1,
          timeoutSeconds: 180,
          fallbackAction: "manual_review",
          selectionReason: `active_scenario:${plan.activeApproval!.scenarioId};crowd_dispatch:${outboxId}`,
          ...CROWD_DISPATCH_WRITER,
        }
      });
      const linked = await tx.crowdDispatchOutbox.updateMany({
        where: { id: outboxId, state: CrowdDispatchState.ready, jobId: null },
        data: { jobId: job.id, lastError: null }
      });
      if (!linked.count) throw new ConflictException("Crowd dispatch Job binding raced with another dispatcher");
      await this.resourceLeases.acquireJobLeasesTx(tx, {
        projectId: plan.projectId,
        jobId: job.id,
        siteId: plan.siteId,
        emailAccountId: account.emailAccountId,
        reason: "crowd_dispatch",
        includeSite: true,
        includeEmail: true,
        includeProxy: false
      });
      return { outboxId, jobId: job.id };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  private loadPlanTx(tx: Prisma.TransactionClient, planId: string) {
    return tx.crowdPlacementPlan.findUnique({ where: { id: planId }, include: DISPATCH_PLAN_INCLUDE }).then((plan) => {
      if (!plan) throw new NotFoundException("Crowd placement plan not found");
      return plan;
    });
  }

  private async preflightFailureTx(tx: Prisma.TransactionClient, plan: DispatchPlan): Promise<string | null> {
    const approval = plan.activeApproval;
    const outbox = approval?.dispatchOutbox;
    const capabilities = this.capabilities(plan.siteId, outbox?.adapterKey);
    if (!capabilities.externalWriteEnabled) return "crowd_write_not_enabled_for_site";
    if (!ACTIVE_PROJECT_STATUSES.has(plan.project.status)) return `project_${plan.project.status}`;
    if (!ACTIVE_RUN_STATUSES.has(plan.projectRun.status)) return `project_run_${plan.projectRun.status}`;
    if (!new Set<CrowdPlacementPlanStatus>([
      CrowdPlacementPlanStatus.approved,
      CrowdPlacementPlanStatus.queue_pending,
      CrowdPlacementPlanStatus.queued,
      CrowdPlacementPlanStatus.running
    ]).has(plan.status)) return `crowd_plan_${plan.status}`;
    if (plan.site.status !== SiteStatus.active || !plan.site.automationAllowed) return "site_not_eligible";
    if (plan.site.disabledUntil && plan.site.disabledUntil > new Date()) return "site_cooldown_active";
    if (plan.site.errorStreak >= 3) return "site_circuit_open";
    if (!approval || approval.decision !== "approved" || approval.revokedAt) return "active_approval_missing";
    if (approval.expiresAt && approval.expiresAt <= new Date()) return "approval_expired";
    if (!outbox || outbox.snapshotHash !== approval.snapshotHash || outbox.adapterKey !== "discourse-posts-v1") return "dispatch_snapshot_invalid";
    if (plan.selectedOpportunityId !== approval.opportunityId
      || plan.selectedDraftRevisionId !== approval.draftRevisionId
      || plan.activeApprovalId !== approval.id
      || approval.opportunity.contextHash !== approval.draftRevision.contextHash
      || approval.opportunity.termsPolicyHash !== approval.termsPolicyHash
      || approval.draftRevision.policyVersion !== plan.policyVersion) return "crowd_snapshot_changed";
    if (approval.opportunity.recommendedAction !== CrowdOpportunityAction.reply_existing
      && approval.opportunity.recommendedAction !== CrowdOpportunityAction.create_topic) return "dispatch_action_not_supported";
    const scopes = requiredPermissionScopes(approval.opportunity.recommendedAction);
    if (!approval.permissionEvidence
      || approval.permissionEvidence.siteId !== plan.siteId
      || approval.permissionEvidence.revokedAt
      || (approval.permissionEvidence.validUntil && approval.permissionEvidence.validUntil <= new Date())
      || !scopes.every((scope) => approval.permissionEvidence!.scope.includes(scope))) return "exact_permission_missing";
    if (!approval.scenario
      || approval.scenario.siteId !== plan.siteId
      || approval.scenario.id !== approval.scenarioId
      || approval.scenario.version !== approval.scenarioVersion
      || approval.scenario.status !== SiteStatus.active
      || approval.scenario.lastSmokeStatus !== "succeeded"
      || !approval.scenario.lastSmokeJobId) return "active_scenario_no_longer_runnable";
    const accountId = parseAccountId(approval.draftRevision.identityRef);
    const account = await tx.siteAccountCredential.findUnique({ where: { id: accountId }, include: { emailAccount: true } });
    if (!account || !account.emailAccount || account.siteId !== plan.siteId || new Set<EmailStatus>([EmailStatus.failed, EmailStatus.disabled]).has(account.emailAccount.status)) return "site_account_unavailable";
    const snapshot = frozenSnapshot(plan, approval, accountId);
    if (stableHash(snapshot) !== approval.snapshotHash) return "crowd_snapshot_changed";
    if (approval.snapshotHash !== outbox.snapshotHash || approval.policyVersion !== plan.policyVersion) return "crowd_snapshot_changed";
    const [duplicateJob, duplicatePlacement] = await Promise.all([
      tx.job.findFirst({
        where: {
          projectId: plan.projectId,
          siteId: plan.siteId,
          id: outbox.jobId ? { not: outbox.jobId } : undefined,
          status: { not: JobStatus.cancelled },
          purpose: { in: [JobPurpose.production_placement, JobPurpose.crowd_forum_placement] }
        },
        select: { id: true }
      }),
      tx.placement.findFirst({
        where: {
          projectId: plan.projectId,
          siteId: plan.siteId,
          jobId: outbox.jobId ? { not: outbox.jobId } : undefined,
          status: { in: ["succeeded", "pending_moderation"] }
        },
        select: { id: true }
      })
    ]);
    if (duplicateJob || duplicatePlacement) return "project_site_duplicate";
    return null;
  }

  private async siteDomain(siteId: string) {
    const site = await this.prisma.site.findUnique({ where: { id: siteId }, select: { domain: true } });
    if (!site) throw new NotFoundException("Crowd site not found");
    return site.domain;
  }
}

function frozenSnapshot(plan: DispatchPlan, approval: NonNullable<DispatchPlan["activeApproval"]>, accountId: string) {
  return {
    version: 1,
    plan: {
      id: plan.id,
      projectId: plan.projectId,
      projectRunId: plan.projectRunId,
      siteId: plan.siteId,
      targetLinkId: plan.targetLinkId,
      policyVersion: plan.policyVersion
    },
    opportunity: {
      id: approval.opportunity.id,
      canonicalUrl: approval.opportunity.canonicalUrl,
      action: approval.opportunity.recommendedAction,
      contextHash: approval.opportunity.contextHash,
      termsPolicyHash: approval.opportunity.termsPolicyHash
    },
    draft: {
      id: approval.draftRevision.id,
      revision: approval.draftRevision.revision,
      contentHash: approval.draftRevision.contentHash,
      identityRef: approval.draftRevision.identityRef,
      targetUrl: approval.draftRevision.targetUrl
    },
    scenario: approval.scenario ? { id: approval.scenario.id, version: approval.scenario.version } : null,
    permission: approval.permissionEvidence ? {
      id: approval.permissionEvidence.id,
      registryDigest: approval.permissionEvidence.registryDigest,
      documentHash: approval.permissionEvidence.documentHash,
      scope: [...approval.permissionEvidence.scope].sort()
    } : null,
    account: accountId ? { id: accountId } : null,
    decision: approval.decision
  };
}

function parseWorkerEnvelope(outbox: {
  id: string;
  approvalId: string;
  adapterKey: string | null;
  action: CrowdOpportunityAction;
  payload: Prisma.JsonValue;
  snapshotHash: string;
  dedupeKey: string;
  approval: { opportunityId: string };
}, mode: "submit" | "reconcile_only") {
  if (!outbox.payload || typeof outbox.payload !== "object" || Array.isArray(outbox.payload)) {
    throw new ConflictException({ message: "Crowd frozen payload is invalid", code: "crowd_payload_invalid" });
  }
  const payload = outbox.payload as Record<string, unknown>;
  const body = payload.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ConflictException({ message: "Crowd adapter body is invalid", code: "crowd_payload_invalid" });
  const adapterBody = body as Record<string, unknown>;
  const operation = payload.operation;
  const endpointUrl = payload.endpointUrl;
  const targetUrl = payload.targetUrl;
  const identityRef = payload.identityRef;
  const termsPolicyHash = payload.termsPolicyHash;
  if (outbox.adapterKey !== "discourse-posts-v1"
    || (operation !== "reply_topic" && operation !== "create_topic")
    || typeof endpointUrl !== "string"
    || typeof adapterBody.raw !== "string"
    || typeof targetUrl !== "string"
    || typeof identityRef !== "string"
    || typeof termsPolicyHash !== "string") {
    throw new ConflictException({ message: "Crowd frozen payload is invalid", code: "crowd_payload_invalid" });
  }
  const parsedOperation = operation as "reply_topic" | "create_topic";
  const contextUrl = inferContextUrl(endpointUrl, parsedOperation, adapterBody);
  return {
    mode,
    outboxId: outbox.id,
    approvalId: outbox.approvalId,
    adapterKey: "discourse-posts-v1" as const,
    action: outbox.action as "reply_existing" | "create_topic",
    operation: parsedOperation,
    endpointUrl,
    contextUrl,
    ...(typeof adapterBody.title === "string" ? { title: adapterBody.title } : {}),
    body: adapterBody.raw,
    targetUrl,
    identityRef,
    snapshotHash: outbox.snapshotHash,
    dedupeKey: outbox.dedupeKey,
    termsPolicyHash
  };
}

function inferContextUrl(endpointUrl: string, operation: "reply_topic" | "create_topic", body: Record<string, unknown>) {
  const origin = new URL(endpointUrl).origin;
  if (operation === "reply_topic" && typeof body.topic_id === "number") return `${origin}/t/${body.topic_id}`;
  if (operation === "create_topic" && typeof body.category === "number") return `${origin}/c/${body.category}`;
  throw new ConflictException({ message: "Crowd adapter context is invalid", code: "crowd_payload_invalid" });
}

function parseAccountId(identityRef: string) {
  const match = /^site-account:([A-Za-z0-9._-]+)$/u.exec(identityRef.trim());
  if (!match) throw new ConflictException({ message: "Approved forum account binding is invalid", code: "site_account_binding_invalid" });
  return match[1]!;
}

function safeCode(error: unknown, fallback: string) {
  const code = error instanceof ConflictException
    ? (error.getResponse() as { code?: unknown }).code
    : error instanceof Error ? error.message : null;
  return typeof code === "string" && /^[a-z0-9_]{1,100}$/u.test(code) ? code : fallback;
}

function safeText(input: string, limit: number) {
  return input.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, limit) || "crowd_runtime_error";
}

function moderationTimeoutMs() {
  const hours = Number(process.env.CROWD_MODERATION_TIMEOUT_HOURS ?? 168);
  return (Number.isFinite(hours) && hours >= 1 ? hours : 168) * 60 * 60_000;
}

function verificationDelayMs(attempt: number) {
  if (attempt <= 1) return 15 * 60_000;
  if (attempt === 2) return 60 * 60_000;
  if (attempt === 3) return 6 * 60 * 60_000;
  return 24 * 60 * 60_000;
}

function crowdVerificationAccepted(
  placementPolicy: "strict_only" | "allow_placement_only",
  verification: { ok: boolean; classification: "strict_dofollow" | "public_nofollow" | "non_indexable" | "blocked" }
) {
  if (verification.classification === "strict_dofollow") return verification.ok;
  return placementPolicy === "allow_placement_only"
    && (verification.classification === "public_nofollow" || verification.classification === "non_indexable");
}

function assertSameSite(placedUrl: string, siteId: string, expectedDomain: string) {
  try {
    const url = new URL(placedUrl);
    const actual = url.hostname.toLowerCase().replace(/^www\./u, "");
    const expected = expectedDomain.toLowerCase().replace(/^www\./u, "");
    if (url.protocol !== "https:" || actual !== expected) throw new Error("mismatch");
  } catch {
    throw new BadRequestException({ message: "Crowd result URL is not an HTTPS permalink on the approved site", code: "crowd_result_url_invalid", siteId });
  }
}

async function lockPlan(tx: Prisma.TransactionClient, planId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`crowd-plan:${planId}`}))`;
}
