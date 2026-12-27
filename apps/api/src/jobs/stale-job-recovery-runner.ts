import { EmailStatus, ResourceLeaseStatus, type PrismaClient } from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { resolveOrphanedQueuedJobRecovery, resolveOrphanedRetryingJobRecovery, resolveStaleJobRecovery } from "./stale-job-recovery";
import { parseLearningAttemptId, parseSmokeScenarioId, shouldUpdateScenarioSmokeFromJob } from "../worker/scenario-selection";

const STALE_JOB_WRITER = buildWriterStamp("stale-job-recovery-runner");

export interface RecoverStaleJobsOptions {
  dryRun?: boolean;
  /** False after cutover: terminal cleanup continues, but no legacy queue work may be created. */
  allowRequeue?: boolean;
  retryDelayMs?: number;
  retryingStaleAfterMs?: number;
  queuedStaleAfterMs?: number;
  /** Maximum queue-missing requeues for one DB job inside the recovery window. */
  queuedRecoveryMaxAttempts?: number;
  /** Window used to bound repeated queue-missing recovery attempts. */
  queuedRecoveryWindowMs?: number;
  /** Maximum retry-queue recovery attempts before a job is moved to dead letter. */
  retryingRecoveryMaxAttempts?: number;
  now?: Date;
  /**
   * Return true only when the queue entry can still be picked up by a worker.
   * Terminal BullMQ entries must not block DB-level retry recovery.
   */
  hasQueueJob?: (jobId: string) => Promise<boolean>;
}

export interface PlacementQueueJobState {
  getState: () => Promise<string>;
  remove: () => Promise<unknown>;
  timestamp?: number;
  delay?: number;
}

export interface PlacementQueueJobHealthOptions {
  now?: Date;
  maxFutureDelayMs?: number;
}

export interface RecoveredStaleJob {
  jobId: string;
  projectNumber: string;
  nextStatus: "queued" | "retrying" | "dead_letter" | "cancelled" | "manual_review";
  dryRun: boolean;
  reason: string | null;
}

export interface RecoverStaleJobsResult {
  dryRun: boolean;
  runningJobs: number;
  retryingJobs: number;
  queuedJobs: number;
  orphanedEmailsReleased: number;
  recovered: RecoveredStaleJob[];
}

export function isRunnablePlacementQueueState(state: string) {
  return state === "waiting" || state === "delayed" || state === "prioritized" || state === "active";
}

export async function hasRunnablePlacementQueueJob(
  queueJob: PlacementQueueJobState | null | undefined,
  options: PlacementQueueJobHealthOptions = {}
) {
  if (!queueJob) return false;
  const state = await queueJob.getState();
  if (state === "delayed" && hasExcessiveFutureDelay(queueJob, options)) {
    await queueJob.remove().catch(() => undefined);
    return false;
  }
  if (isRunnablePlacementQueueState(state)) return true;
  await queueJob.remove().catch(() => undefined);
  return false;
}

function hasExcessiveFutureDelay(queueJob: PlacementQueueJobState, options: PlacementQueueJobHealthOptions) {
  const timestamp = Number(queueJob.timestamp);
  const delay = Number(queueJob.delay);
  if (!Number.isFinite(timestamp) || !Number.isFinite(delay) || delay <= 0) return false;
  const now = options.now ?? new Date();
  const maxFutureDelayMs = options.maxFutureDelayMs ?? 60 * 60 * 1000;
  return timestamp + delay - now.getTime() > maxFutureDelayMs;
}

export async function recoverStaleJobs(
  prisma: PrismaClient,
  requeue: (jobId: string, delayMs: number) => Promise<unknown>,
  options: RecoverStaleJobsOptions = {}
): Promise<RecoverStaleJobsResult> {
  const dryRun = options.dryRun ?? false;
  const allowRequeue = options.allowRequeue ?? true;
  const retryDelayMs = options.retryDelayMs ?? 10_000;
  const retryingStaleAfterMs = options.retryingStaleAfterMs ?? retryDelayMs * 3;
  const queuedStaleAfterMs = options.queuedStaleAfterMs ?? retryDelayMs * 3;
  const queuedRecoveryMaxAttempts = Math.max(1, options.queuedRecoveryMaxAttempts ?? 10);
  const queuedRecoveryWindowMs = Math.max(queuedStaleAfterMs, options.queuedRecoveryWindowMs ?? 24 * 60 * 60 * 1_000);
  const retryingRecoveryMaxAttempts = Math.max(1, options.retryingRecoveryMaxAttempts ?? queuedRecoveryMaxAttempts);
  const now = options.now ?? new Date();

  const runningJobs = await prisma.job.findMany({
    where: { status: "running" },
    include: { project: true }
  });
  const crowdStale = runningJobs
    .filter((job) => job.purpose === "crowd_forum_placement")
    .map((job) => ({ job, decision: resolveStaleJobRecovery(job, now) }))
    .filter((entry) => entry.decision.stale);
  const stale = runningJobs
    .filter((job) => job.purpose !== "crowd_forum_placement")
    .map((job) => ({ job, decision: resolveStaleJobRecovery(job, now) }))
    .filter((entry) => entry.decision.stale && entry.decision.nextStatus);

  const recovered: RecoveredStaleJob[] = [];

  for (const { job, decision } of crowdStale) {
    if (!dryRun) {
      const finalized = await prisma.$transaction(async (tx) => {
        const claimed = await tx.job.updateMany({
          where: { id: job.id, status: "running", attempt: job.attempt, updatedAt: job.updatedAt },
          data: { status: "manual_review", finalReason: "crowd_stale_reconcile_required", finishedAt: now, ...STALE_JOB_WRITER }
        });
        if (!claimed.count) return false;
        const outbox = await tx.crowdDispatchOutbox.findUnique({ where: { jobId: job.id }, select: { id: true, planId: true, mutationStartedAt: true } });
        await tx.errorRecord.create({
          data: {
            projectId: job.projectId,
            siteId: job.siteId,
            jobId: job.id,
            stage: "crowd_worker_stale_timeout",
            message: "Crowd worker became stale; blind submit retry is prohibited",
            type: "crowd_submit_outcome_unknown",
            context: { recoveredAt: now.toISOString(), reconcileRequired: Boolean(outbox?.mutationStartedAt) }
          }
        });
        if (outbox) {
          await tx.crowdDispatchOutbox.update({
            where: { id: outbox.id },
            data: outbox.mutationStartedAt
              ? {
                  state: "dispatching",
                  lastError: job.attempt < 3 ? "crowd_stale_reconcile_required" : "crowd_reconcile_attempts_exhausted",
                  reconcileRequiredAt: job.attempt < 3 ? now : null
                }
              : { state: "dead_letter", lastError: "crowd_stale_before_mutation" }
          });
          await tx.crowdPlacementPlan.update({
            where: { id: outbox.planId },
            data: {
              status: "manual_review",
              statusReason: outbox.mutationStartedAt
                ? job.attempt < 3 ? "submit_outcome_unknown_reconcile_required" : "reconcile_attempts_exhausted"
                : "worker_stale_before_mutation",
              nextVerificationAt: null
            }
          });
        }
        await tx.project.update({ where: { id: job.projectId }, data: { status: "manual_review" } });
        await tx.resourceLease.updateMany({
          where: { jobId: job.id, status: ResourceLeaseStatus.active },
          data: { status: ResourceLeaseStatus.released, releasedAt: now, reason: "crowd_stale_manual_review", ...STALE_JOB_WRITER }
        });
        return true;
      });
      if (!finalized) continue;
    }
    recovered.push({
      jobId: job.id,
      projectNumber: job.project.number,
      nextStatus: "manual_review",
      dryRun,
      reason: decision.reason ?? "crowd_stale_reconcile_required"
    });
  }

  for (const { job, decision } of stale) {
    const nextStatus = !allowRequeue && decision.nextStatus === "retrying"
      ? "manual_review"
      : decision.nextStatus!;
    const recoveryReason = !allowRequeue && decision.nextStatus === "retrying"
      ? "Legacy placement execution is retired; stale work requires manual review"
      : decision.reason;
    if (!dryRun) {
      const finalized = await prisma.$transaction(async (tx) => {
        const claimed = await tx.job.updateMany({
          where: { id: job.id, status: "running", attempt: job.attempt, updatedAt: job.updatedAt },
          data: {
            status: nextStatus,
            finalReason: recoveryReason,
            finishedAt: nextStatus === "retrying" ? null : now,
            ...STALE_JOB_WRITER,
          }
        });
        if (!claimed.count) return false;
        await tx.errorRecord.create({
          data: {
            projectId: job.projectId,
            siteId: job.siteId,
            jobId: job.id,
            stage: "worker_stale_timeout",
            message: recoveryReason ?? "Running job exceeded timeout",
            type: "worker_stale_timeout",
            context: {
              attempt: job.attempt,
              maxAttempts: job.maxAttempts,
              timeoutSeconds: job.timeoutSeconds,
              startedAt: job.startedAt?.toISOString(),
              recoveredAt: now.toISOString(),
              nextStatus
            }
          }
        });

        await tx.project.update({
          where: { id: job.projectId },
          data: { status: nextStatus === "retrying" ? "running" : "manual_review" }
        });

        if (job.emailAccountId && nextStatus !== "retrying") {
          await tx.emailAccount.update({
            where: { id: job.emailAccountId },
            data: { status: EmailStatus.failed, projectId: job.projectId }
          });
        }
        if (nextStatus !== "retrying") {
          await tx.resourceLease.updateMany({
            where: { jobId: job.id, status: ResourceLeaseStatus.active },
            data: {
              status: ResourceLeaseStatus.released,
              releasedAt: now,
              reason: nextStatus === "dead_letter" ? "stale_job_dead_letter" : "legacy_placement_execution_retired",
              ...STALE_JOB_WRITER,
            }
          });
          const learningAttemptId = parseLearningAttemptId(job.selectionReason);
          if (learningAttemptId) {
            await tx.learningAttempt.updateMany({
              where: { id: learningAttemptId, status: { in: ["preparing", "queued_job", "running"] } },
              data: {
                status: "terminal_blocked",
                reason: recoveryReason,
                diagnosticClass: "stale_job_terminal_recovery"
              }
            });
          }
        }

        const smokeScenarioId = shouldUpdateScenarioSmokeFromJob(job.selectionReason) ? parseSmokeScenarioId(job.selectionReason) : null;
        if (smokeScenarioId) {
          await tx.siteScenario.updateMany({
            where: { id: smokeScenarioId },
            data: {
              lastSmokeStatus: nextStatus === "retrying" ? "retrying" : "failed",
              lastSmokeAt: now,
              lastSmokeMessage: recoveryReason
            }
          });
        }
        return true;
      });
      if (!finalized) continue;

      if (nextStatus === "retrying" && allowRequeue) {
        await requeue(job.id, retryDelayMs);
      }
    }

    recovered.push({
      jobId: job.id,
      projectNumber: job.project.number,
      nextStatus,
      dryRun,
      reason: recoveryReason
    });
  }

  const retryingJobs = await prisma.job.findMany({
    where: { status: "retrying" },
    include: { project: true }
  });

  for (const job of retryingJobs) {
    const decision = resolveOrphanedRetryingJobRecovery(job, now, retryingStaleAfterMs);
    if (!decision.stale || !decision.nextStatus) continue;
    if (allowRequeue && options.hasQueueJob && (await options.hasQueueJob(job.id))) continue;

    let nextStatus = !allowRequeue && decision.nextStatus === "retrying"
      ? "manual_review" as const
      : decision.nextStatus;
    let recoveryReason = !allowRequeue && decision.nextStatus === "retrying"
      ? "Legacy placement execution is retired; retrying work requires manual review"
      : decision.reason;
    if (nextStatus === "retrying") {
      const recentRecoveryAttempts = await countRecentQueueRecoveryEvents(
        prisma,
        job.id,
        "worker_retry_queue_requeued",
        new Date(now.getTime() - queuedRecoveryWindowMs)
      );
      if (recentRecoveryAttempts >= retryingRecoveryMaxAttempts) {
        nextStatus = "dead_letter";
        recoveryReason = `Retry queue recovery exhausted after ${recentRecoveryAttempts} requeues inside ${Math.round(queuedRecoveryWindowMs / 1000)}s`;
      }
    }
    if (!dryRun) {
      if (nextStatus === "retrying") {
        const refreshed = await prisma.$transaction(async (tx) => {
          const claimed = await tx.job.updateMany({
            where: { id: job.id, status: "retrying", attempt: job.attempt, updatedAt: job.updatedAt },
            data: { queuedAt: now, finalReason: recoveryReason, ...STALE_JOB_WRITER }
          });
          if (!claimed.count) return false;
          await tx.errorRecord.create({
            data: {
              projectId: job.projectId,
              siteId: job.siteId,
              jobId: job.id,
              stage: "worker_retry_queue_requeued",
              message: recoveryReason ?? "Retrying job was requeued after its queue entry went missing",
              type: "worker_retry_queue_requeued",
              context: { updatedAt: job.updatedAt.toISOString(), recoveredAt: now.toISOString(), retryDelayMs }
            }
          });
          await tx.project.update({ where: { id: job.projectId }, data: { status: "running" } });
          return true;
        });
        if (!refreshed) continue;
        await requeue(job.id, retryDelayMs);
      } else {
        const finalized = await prisma.$transaction(async (tx) => {
          const claimed = await tx.job.updateMany({
            where: { id: job.id, status: "retrying", attempt: job.attempt, updatedAt: job.updatedAt },
            data: {
              status: nextStatus,
              finalReason: recoveryReason,
              finishedAt: now,
              ...STALE_JOB_WRITER,
            }
          });
          if (!claimed.count) return false;
          await tx.errorRecord.create({
            data: {
              projectId: job.projectId,
              siteId: job.siteId,
              jobId: job.id,
              stage: "worker_retry_queue_missing",
              message: recoveryReason ?? "Retrying job was missing from queue",
              type: "worker_retry_queue_missing",
              context: {
                attempt: job.attempt,
                maxAttempts: job.maxAttempts,
                timeoutSeconds: job.timeoutSeconds,
                updatedAt: job.updatedAt.toISOString(),
                recoveredAt: now.toISOString(),
                nextStatus
              }
            }
          });

          await tx.project.update({
            where: { id: job.projectId },
            data: { status: "manual_review" }
          });

          if (job.emailAccountId) {
            await tx.emailAccount.update({
              where: { id: job.emailAccountId },
              data: { status: EmailStatus.failed, projectId: job.projectId }
            });
          }
          await tx.resourceLease.updateMany({
            where: { jobId: job.id, status: ResourceLeaseStatus.active },
            data: {
              status: ResourceLeaseStatus.released,
              releasedAt: now,
              reason: nextStatus === "dead_letter"
                ? "retrying_job_missing_dead_letter"
                : "legacy_placement_execution_retired",
              ...STALE_JOB_WRITER,
            }
          });
          const learningAttemptId = parseLearningAttemptId(job.selectionReason);
          if (learningAttemptId) {
            await tx.learningAttempt.updateMany({
              where: { id: learningAttemptId, status: { in: ["preparing", "queued_job", "running"] } },
              data: {
                status: "terminal_blocked",
                reason: recoveryReason,
                diagnosticClass: "stale_job_terminal_recovery"
              }
            });
          }
          return true;
        });
        if (!finalized) continue;
      }
    }

    recovered.push({
      jobId: job.id,
      projectNumber: job.project.number,
      nextStatus,
      dryRun,
      reason: recoveryReason
    });
  }

  const queuedJobs = options.hasQueueJob || !allowRequeue
    ? await prisma.job.findMany({
        where: {
          status: "queued",
          updatedAt: { lte: new Date(now.getTime() - queuedStaleAfterMs) }
        },
        include: { project: true }
      })
    : [];

  for (const job of queuedJobs) {
    const decision = resolveOrphanedQueuedJobRecovery(job, now, queuedStaleAfterMs);
    if (!decision.stale) continue;
    if (allowRequeue && options.hasQueueJob && (await options.hasQueueJob(job.id))) continue;

    const learningAttemptId = parseLearningAttemptId(job.selectionReason);
    if (learningAttemptId) {
      const nextStatus = (job.attempt ?? 0) === 0 ? "cancelled" as const : "manual_review" as const;
      const reason = nextStatus === "cancelled"
        ? "Stale deterministic learning job was cancelled instead of replaying an unchanged scenario"
        : "Previously dispatched learning work requires manual review and will not be replayed";
      if (!dryRun) {
        const finalized = await prisma.$transaction(async (tx) => {
          const updated = await tx.job.updateMany({
            where: { id: job.id, status: "queued", attempt: job.attempt, updatedAt: job.updatedAt },
            data: { status: nextStatus, finalReason: reason, finishedAt: now, ...STALE_JOB_WRITER }
          });
          if (!updated.count) return false;
          await tx.errorRecord.create({
            data: {
              projectId: job.projectId,
              siteId: job.siteId,
              jobId: job.id,
              stage: "worker_stale_learning_job",
              message: reason,
              type: "worker_stale_learning_job",
              context: { updatedAt: job.updatedAt.toISOString(), recoveredAt: now.toISOString(), learningAttemptId }
            }
          });
          await tx.project.update({ where: { id: job.projectId }, data: { status: "manual_review" } });
          await tx.learningAttempt.updateMany({
            where: { id: learningAttemptId, status: { in: ["queued", "preparing", "queued_job", "running"] } },
            data: { status: "terminal_blocked", reason, diagnosticClass: "stale_learning_job" }
          });
          const smokeScenarioId = parseSmokeScenarioId(job.selectionReason);
          if (smokeScenarioId) {
            await tx.siteScenario.updateMany({
              where: { id: smokeScenarioId },
              data: { status: "manual_review", lastSmokeStatus: "failed", lastSmokeAt: now, lastSmokeMessage: reason }
            });
          }
          if (job.emailAccountId && nextStatus === "cancelled") {
            await tx.emailAccount.updateMany({
              where: { id: job.emailAccountId, projectId: job.projectId },
              data: { status: EmailStatus.available, projectId: null }
            });
          }
          await tx.resourceLease.updateMany({
            where: { jobId: job.id, status: ResourceLeaseStatus.active },
            data: {
              status: ResourceLeaseStatus.released,
              releasedAt: now,
              reason: nextStatus === "cancelled" ? "stale_learning_job_cancelled" : "stale_learning_job_manual_review",
              ...STALE_JOB_WRITER
            }
          });
          return true;
        });
        if (!finalized) continue;
      }
      recovered.push({ jobId: job.id, projectNumber: job.project.number, nextStatus, dryRun, reason });
      continue;
    }

    if (!allowRequeue) {
      const requiresManualReview = job.purpose === "crowd_forum_placement" || (job.attempt ?? 0) > 0;
      const nextStatus = requiresManualReview ? "manual_review" as const : "cancelled" as const;
      const reason = requiresManualReview
        ? "Legacy placement execution is retired; previously dispatched work requires manual reconciliation"
        : "Legacy placement execution is retired; queued work was cancelled before dispatch";
      if (!dryRun) {
        const finalized = await prisma.$transaction(async (tx) => {
          const updated = await tx.job.updateMany({
            where: { id: job.id, status: "queued", attempt: job.attempt, updatedAt: job.updatedAt },
            data: { status: nextStatus, finalReason: reason, finishedAt: now, ...STALE_JOB_WRITER }
          });
          if (!updated.count) return false;
          await tx.errorRecord.create({
            data: {
              projectId: job.projectId,
              siteId: job.siteId,
              jobId: job.id,
              stage: "legacy_placement_execution_retired",
              message: reason,
              type: "legacy_placement_execution_retired",
              context: { updatedAt: job.updatedAt.toISOString(), recoveredAt: now.toISOString() }
            }
          });
          await tx.project.update({ where: { id: job.projectId }, data: { status: "manual_review" } });
          if (job.emailAccountId && nextStatus === "cancelled") {
            await tx.emailAccount.updateMany({
              where: { id: job.emailAccountId, projectId: job.projectId, status: EmailStatus.reserved },
              data: { status: EmailStatus.available, projectId: null }
            });
          }
          await tx.resourceLease.updateMany({
            where: { jobId: job.id, status: ResourceLeaseStatus.active },
            data: { status: ResourceLeaseStatus.released, releasedAt: now, reason: "legacy_placement_execution_retired", ...STALE_JOB_WRITER }
          });
          const smokeScenarioId = shouldUpdateScenarioSmokeFromJob(job.selectionReason) ? parseSmokeScenarioId(job.selectionReason) : null;
          if (smokeScenarioId) {
            await tx.siteScenario.updateMany({
              where: { id: smokeScenarioId },
              data: { lastSmokeStatus: "failed", lastSmokeAt: now, lastSmokeMessage: reason }
            });
          }
          return true;
        });
        if (!finalized) continue;
      }
      recovered.push({ jobId: job.id, projectNumber: job.project.number, nextStatus, dryRun, reason });
      continue;
    }

    const recentRecoveryAttempts = await countRecentQueueRecoveryEvents(
      prisma,
      job.id,
      "worker_queued_job_missing",
      new Date(now.getTime() - queuedRecoveryWindowMs)
    );
    if (recentRecoveryAttempts >= queuedRecoveryMaxAttempts) {
      const reason = `Queued job recovery exhausted after ${recentRecoveryAttempts} queue-missing requeues inside ${Math.round(queuedRecoveryWindowMs / 1000)}s`;
      if (!dryRun) {
        const finalized = await prisma.$transaction(async (tx) => {
          const updated = await tx.job.updateMany({
            where: { id: job.id, status: "queued", attempt: job.attempt, updatedAt: job.updatedAt },
            data: { status: "dead_letter", finalReason: reason, finishedAt: now, ...STALE_JOB_WRITER }
          });
          if (!updated.count) return false;
          await tx.errorRecord.create({
            data: {
              projectId: job.projectId,
              siteId: job.siteId,
              jobId: job.id,
              stage: "worker_queued_job_missing_exhausted",
              message: reason,
              type: "worker_queued_job_missing_exhausted",
              context: {
                recoveredAt: now.toISOString(),
                recentRecoveryAttempts,
                queuedRecoveryMaxAttempts,
                queuedRecoveryWindowMs
              }
            }
          });
          await tx.project.update({ where: { id: job.projectId }, data: { status: "manual_review" } });
          if (job.emailAccountId && job.attempt === 0) {
            await tx.emailAccount.updateMany({
              where: { id: job.emailAccountId, projectId: job.projectId, status: EmailStatus.reserved },
              data: { status: EmailStatus.available, projectId: null }
            });
          }
          await tx.resourceLease.updateMany({
            where: { jobId: job.id, status: ResourceLeaseStatus.active },
            data: { status: ResourceLeaseStatus.released, releasedAt: now, reason: "queued_job_recovery_exhausted", ...STALE_JOB_WRITER }
          });
          const smokeScenarioId = shouldUpdateScenarioSmokeFromJob(job.selectionReason) ? parseSmokeScenarioId(job.selectionReason) : null;
          if (smokeScenarioId) {
            await tx.siteScenario.updateMany({
              where: { id: smokeScenarioId },
              data: { lastSmokeStatus: "failed", lastSmokeAt: now, lastSmokeMessage: reason }
            });
          }
          return true;
        });
        if (!finalized) continue;
      }
      recovered.push({ jobId: job.id, projectNumber: job.project.number, nextStatus: "dead_letter", dryRun, reason });
      continue;
    }

    if (!dryRun) {
      const refreshed = await prisma.$transaction(async (tx) => {
        const claimed = await tx.job.updateMany({
          where: { id: job.id, status: "queued", attempt: job.attempt, updatedAt: job.updatedAt },
          data: { queuedAt: now, finalReason: null, ...STALE_JOB_WRITER }
        });
        if (!claimed.count) return false;
        await tx.errorRecord.create({
          data: {
            projectId: job.projectId,
            siteId: job.siteId,
            jobId: job.id,
            stage: "worker_queued_job_missing",
            message: decision.reason ?? "Queued job was missing from placement queue",
            type: "worker_queued_job_missing",
            context: {
              updatedAt: job.updatedAt.toISOString(),
              recoveredAt: now.toISOString(),
              retryDelayMs
            }
          }
        });
        await tx.project.update({
          where: { id: job.projectId },
          data: { status: "running" }
        });
        return true;
      });
      if (!refreshed) continue;
      await requeue(job.id, retryDelayMs);
    }

    recovered.push({
      jobId: job.id,
      projectNumber: job.project.number,
      nextStatus: "queued",
      dryRun,
      reason: decision.reason
    });
  }

  const orphanedEmailsReleased = await releaseOrphanedReservedEmails(prisma, { dryRun, now });

  return {
    dryRun,
    runningJobs: runningJobs.length,
    retryingJobs: retryingJobs.length,
    queuedJobs: queuedJobs.length,
    orphanedEmailsReleased,
    recovered
  };
}

async function countRecentQueueRecoveryEvents(
  prisma: PrismaClient,
  jobId: string,
  type: string,
  since: Date
) {
  const errorRecord = (prisma as PrismaClient & {
    errorRecord?: { count?: (input: unknown) => Promise<number> };
  }).errorRecord;
  if (!errorRecord || typeof errorRecord.count !== "function") return 0;
  return errorRecord.count({ where: { jobId, type, createdAt: { gte: since } } });
}

/**
 * Releases only mailboxes that have never been attached to a job and have no
 * active lease. This repairs interrupted planning transactions without
 * recycling an account that may already have been used on an external site.
 */
export async function releaseOrphanedReservedEmails(
  prisma: PrismaClient,
  options: { dryRun?: boolean; now?: Date; staleAfterMs?: number } = {}
) {
  if (!("emailAccount" in prisma)) return 0;
  const now = options.now ?? new Date();
  const staleBefore = new Date(now.getTime() - (options.staleAfterMs ?? 60 * 60 * 1000));
  const rows = await prisma.emailAccount.findMany({
    where: {
      status: EmailStatus.reserved,
      updatedAt: { lte: staleBefore },
      jobs: { none: {} },
      resourceLeases: {
        none: { status: ResourceLeaseStatus.active, expiresAt: { gt: now } }
      }
    },
    select: { id: true }
  });
  if (options.dryRun || rows.length === 0) return rows.length;
  const result = await prisma.emailAccount.updateMany({
    where: {
      id: { in: rows.map((row) => row.id) },
      status: EmailStatus.reserved,
      updatedAt: { lte: staleBefore },
      jobs: { none: {} },
      resourceLeases: {
        none: { status: ResourceLeaseStatus.active, expiresAt: { gt: now } }
      }
    },
    data: { status: EmailStatus.available, projectId: null }
  });
  return result.count;
}
