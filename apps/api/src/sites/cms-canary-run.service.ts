import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { JobPurpose, Prisma } from "@prisma/client";
import { AuditService } from "../common/audit.service";
import { QueueService } from "../common/queue.service";
import { PrismaService } from "../prisma/prisma.service";
import { getRealExternalUsableSiteCount } from "../readiness/mvp5-readiness";
import { activeCmsPermissionWhere } from "./cms-permission-gate";
import { isInternalHarnessSite } from "./internal-sites";
import {
  ManagedCmsRuntimeService,
  publicationCanaryReadinessFailure
} from "./managed-cms-runtime.service";

const MUTATING_RUN_STATUSES = ["running", "observing"];
const IN_FLIGHT_ITEM_STATES = ["queue_pending", "queued", "running"];
const TERMINAL_ITEM_STATES = ["succeeded", "failed", "blocked", "cancelled"];
const USABLE_PUBLIC_LINK_CLASSES = ["strict_dofollow", "public_nofollow", "non_indexable"];

export interface CmsCanaryRunCreateDto {
  targetUrl?: unknown;
  anchor?: unknown;
  description?: unknown;
  timeoutSeconds?: unknown;
  requestedLimit?: unknown;
  targetUsableCount?: unknown;
  maxInFlight?: unknown;
  waveSizes?: unknown;
  stopLoss?: unknown;
  autoAdvance?: unknown;
}

export interface CmsCanaryRunWriteConfirmationDto {
  confirmExternalWrite?: unknown;
  overrideStopLoss?: unknown;
}

export interface CmsCanaryStopLoss {
  minCompletedBeforeEvaluate: number;
  maxFailureRate: number;
  maxConsecutiveFailures: number;
  maxAuthFailures: number;
  maxPublicVerificationFailures: number;
  maxIndeterminateWrites: number;
}

interface StoredCmsCanaryStopLoss extends CmsCanaryStopLoss {
  evaluationStartOrdinal: number;
}

interface StopLossItem {
  state: string;
  diagnosticClass: string | null;
}

@Injectable()
export class CmsCanaryRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly managedCms: ManagedCmsRuntimeService,
    private readonly queue: QueueService,
    private readonly audit: AuditService
  ) {}

  async create(input: CmsCanaryRunCreateDto, idempotencyKey: string | undefined, userId: string) {
    const parsed = parseCreateInput(input, idempotencyKey);
    const idempotencyKeyHash = sha256(parsed.idempotencyKey);
    const requestDigest = sha256(JSON.stringify({
      targetUrl: parsed.targetUrl,
      anchor: parsed.anchor ?? null,
      description: parsed.description ?? null,
      timeoutSeconds: parsed.timeoutSeconds,
      requestedLimit: parsed.requestedLimit,
      targetUsableCount: parsed.targetUsableCount,
      maxInFlight: parsed.maxInFlight,
      waveSizes: parsed.waveSizes,
      stopLoss: parsed.stopLoss,
      autoAdvance: parsed.autoAdvance
    }));
    const replay = await this.prisma.cmsCanaryRun.findUnique({
      where: { createdByUserId_idempotencyKeyHash: { createdByUserId: userId, idempotencyKeyHash } }
    });
    if (replay) {
      if (replay.requestDigest !== requestDigest) throw new ConflictException("Idempotency-Key was already used with different CMS canary settings");
      return this.get(replay.id, 100, true);
    }

    const now = new Date();
    const baselineUsableCount = await getRealExternalUsableSiteCount(this.prisma, now);
    const credentials = await this.prisma.sitePublishingCredential.findMany({
      where: {
        status: { in: ["verified", "active"] },
        cmsFamily: "wordpress",
        authMethod: "application_password"
      },
      orderBy: [{ lastProbedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: 5_000,
      include: {
        site: {
          include: {
            permissionEvidence: {
              where: activeCmsPermissionWhere(now),
              orderBy: { createdAt: "desc" },
              take: 1
            },
            scenarios: {
              orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
              take: 1
            },
            jobs: {
              where: { purpose: JobPurpose.cms_publication_canary, status: { in: ["queued", "retrying", "running"] } },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { id: true, status: true }
            }
          }
        }
      }
    });
    const blockedSummary: Record<string, number> = {};
    const ready = [] as Array<typeof credentials[number]>;
    const readySiteIds = new Set<string>();
    for (const credential of credentials) {
      const reason = isInternalHarnessSite(credential.site)
        ? "internal_harness_excluded"
        : publicationCanaryReadinessFailure(credential, now);
      if (reason) blockedSummary[reason] = (blockedSummary[reason] ?? 0) + 1;
      else if (readySiteIds.has(credential.siteId)) blockedSummary.duplicate_credential_version = (blockedSummary.duplicate_credential_version ?? 0) + 1;
      else if (ready.length < parsed.requestedLimit) {
        ready.push(credential);
        readySiteIds.add(credential.siteId);
      }
      else blockedSummary.ready_beyond_requested_limit = (blockedSummary.ready_beyond_requested_limit ?? 0) + 1;
    }
    if (!ready.length) {
      throw new BadRequestException({ message: "No permission-backed CMS credentials are currently ready", blockedSummary });
    }
    const selectionDigest = sha256(JSON.stringify(ready.map((credential) => ({
      credentialId: credential.id,
      siteId: credential.siteId,
      permissionEvidenceId: credential.site.permissionEvidence[0].id
    }))));

    try {
      const run = await this.prisma.$transaction(async (tx) => {
        const created = await tx.cmsCanaryRun.create({
          data: {
            status: "planned",
            idempotencyKeyHash,
            requestDigest,
            selectionDigest,
            targetUrl: parsed.targetUrl,
            anchor: parsed.anchor,
            description: parsed.description,
            timeoutSeconds: parsed.timeoutSeconds,
            requestedLimit: parsed.requestedLimit,
            targetUsableCount: parsed.targetUsableCount,
            baselineUsableCount,
            selectedCount: ready.length,
            maxInFlight: parsed.maxInFlight,
            waveSizes: parsed.waveSizes,
            stopLoss: parsed.stopLoss as unknown as Prisma.InputJsonValue,
            blockedSummary: blockedSummary as Prisma.InputJsonValue,
            autoAdvance: parsed.autoAdvance,
            createdByUserId: userId
          }
        });
        await tx.cmsCanaryRunItem.createMany({
          data: ready.map((credential, index) => ({
            runId: created.id,
            ordinal: index + 1,
            siteId: credential.siteId,
            sitePublishingCredentialId: credential.id,
            sitePermissionEvidenceId: credential.site.permissionEvidence[0].id
          }))
        });
        await tx.auditEvent.create({
          data: {
            userId,
            action: "site.cms_canary_run.created",
            entity: "cms_canary_run",
            entityId: created.id,
            metadata: {
              requestDigest,
              selectionDigest,
              requestedLimit: parsed.requestedLimit,
              targetUsableCount: parsed.targetUsableCount,
              baselineUsableCount,
              selectedCount: ready.length,
              blockedSummary,
              externalMutation: false
            } as Prisma.InputJsonValue
          }
        });
        return created;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 120_000 });
      return this.get(run.id, 100, false);
    } catch (error) {
      if (isUniqueConstraint(error)) {
        const existing = await this.prisma.cmsCanaryRun.findUnique({
          where: { createdByUserId_idempotencyKeyHash: { createdByUserId: userId, idempotencyKeyHash } }
        });
        if (existing?.requestDigest === requestDigest) return this.get(existing.id, 100, true);
        if (existing) throw new ConflictException("Idempotency-Key was already used with different CMS canary settings");
      }
      throw error;
    }
  }

  async list(limitInput?: string) {
    const limit = parseInteger(limitInput, "limit", 1, 100, 25);
    const runs = await this.prisma.cmsCanaryRun.findMany({ orderBy: { createdAt: "desc" }, take: limit });
    const counts = await this.countStates(runs.map((run) => run.id));
    const currentUsableCount = await getRealExternalUsableSiteCount(this.prisma);
    return runs.map((run) => renderRun(run, counts.get(run.id) ?? emptyCounts(), currentUsableCount));
  }

  async get(id: string, itemLimitInput: number | string = 100, replayed = false) {
    const itemLimit = parseInteger(itemLimitInput, "itemLimit", 1, 500, 100);
    const run = await this.prisma.cmsCanaryRun.findUnique({
      where: { id },
      include: {
        items: {
          orderBy: { ordinal: "asc" },
          take: itemLimit,
          include: {
            site: { select: { domain: true, status: true, automationAllowed: true, publicLinkClass: true } },
            sitePublishingCredential: { select: { id: true, version: true, status: true, lastProbeStatus: true, lastProbedAt: true } },
            job: { select: { id: true, status: true, finalReason: true, finishedAt: true, placement: true } }
          }
        }
      }
    });
    if (!run) throw new NotFoundException("CMS canary run not found");
    const counts = (await this.countStates([id])).get(id) ?? emptyCounts();
    const currentUsableCount = await getRealExternalUsableSiteCount(this.prisma);
    return { ...renderRun(run, counts, currentUsableCount), replayed, items: run.items };
  }

  async start(id: string, input: CmsCanaryRunWriteConfirmationDto, userId: string) {
    requireWriteConfirmation(input);
    await this.queue.assertCanAcceptPlacementJobs(1);
    const now = new Date();
    const transition = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('veriflow:cms-canary-run'))`);
      const run = await tx.cmsCanaryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("CMS canary run not found");
      if (run.externalWriteConfirmedAt && MUTATING_RUN_STATUSES.includes(run.status)) return { started: false };
      if (run.status !== "planned" || run.externalWriteConfirmedAt) {
        throw new BadRequestException(`CMS canary run cannot start from status ${run.status}`);
      }
      const competing = await tx.cmsCanaryRun.findFirst({
        where: {
          id: { not: id },
          OR: [
            { status: { in: MUTATING_RUN_STATUSES } },
            { items: { some: { state: { in: IN_FLIGHT_ITEM_STATES } } } }
          ]
        },
        select: { id: true }
      });
      if (competing) throw new ConflictException(`CMS canary run ${competing.id} is already active`);
      const changed = await tx.cmsCanaryRun.updateMany({
        where: { id, status: "planned", externalWriteConfirmedAt: null, version: run.version },
        data: { status: "running", externalWriteConfirmedAt: now, startedAt: now, version: { increment: 1 } }
      });
      if (changed.count !== 1) throw new ConflictException("CMS canary run start raced with another transition");
      await tx.auditEvent.create({
        data: {
          userId,
          action: "site.cms_canary_run.started",
          entity: "cms_canary_run",
          entityId: id,
          metadata: { confirmExternalWrite: true, selectedCount: run.selectedCount }
        }
      });
      return { started: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 });
    if (!transition.started) return this.get(id);
    return this.advance(id, userId);
  }

  async advance(id: string, userId?: string) {
    await this.queue.assertCanAcceptPlacementJobs(1);
    const reconciled = await this.reconcile(id, userId, false);
    const capacityRun = await this.requireRun(id);
    if (["running", "observing"].includes(capacityRun.status)) {
      const remainingToTarget = Math.max(0, capacityRun.targetUsableCount - reconciled.currentUsableCount);
      if (remainingToTarget === 0) return this.get(id);
      const nextWaveSize = capacityRun.waveSizes[
        Math.min(capacityRun.currentWaveNo, capacityRun.waveSizes.length - 1)
      ] ?? capacityRun.maxInFlight;
      await this.queue.assertCanAcceptPlacementJobs(Math.min(capacityRun.maxInFlight, nextWaveSize, remainingToTarget));
    }
    const claimed = await this.claimNextWave(id, reconciled.currentUsableCount);
    if (!claimed.items.length) return this.get(id);

    const queued = await runLimited(claimed.items, Math.min(10, claimed.maxInFlight), async (item) => {
      try {
        const result = await this.managedCms.queuePublicationCanary(item.siteId, item.sitePublishingCredentialId, {
          confirmExternalWrite: true,
          targetUrl: claimed.targetUrl,
          anchor: claimed.anchor ?? undefined,
          description: claimed.description ?? undefined,
          timeoutSeconds: claimed.timeoutSeconds
        }, userId ?? claimed.createdByUserId, item.id);
        await this.prisma.cmsCanaryRunItem.updateMany({
          where: { id: item.id, jobId: result.job.id, state: { in: ["queue_pending", "queued"] } },
          data: { state: "queued", reason: null, diagnosticClass: null }
        });
        return { id: item.id, state: "queued", jobId: result.job.id };
      } catch (error) {
        const recovered = await this.findBoundCanaryJob(item.id);
        if (recovered) {
          try {
            await this.queue.addPlacementJob(recovered.id, { priority: Math.max(1, 100 - recovered.priority) });
            await this.prisma.cmsCanaryRunItem.updateMany({
              where: { id: item.id, state: { in: ["queue_pending", "queued"] }, jobId: recovered.id },
              data: { state: "queued", reason: "queue_delivery_reconciled" }
            });
            return { id: item.id, state: "queued", jobId: recovered.id };
          } catch (deliveryError) {
            await this.prisma.cmsCanaryRunItem.updateMany({
              where: { id: item.id, state: "queue_pending", jobId: recovered.id },
              data: { reason: readExceptionMessage(deliveryError).slice(0, 500) }
            });
            return { id: item.id, state: "queue_pending", jobId: recovered.id };
          }
        }
        const parent = await this.prisma.cmsCanaryRun.findUnique({
          where: { id },
          select: { status: true, stopReason: true }
        });
        if (parent && (["paused", "stopped", "cancelled"].includes(parent.status) || parent.stopReason === "target_reached_draining")) {
          const cancelled = parent.status === "cancelled";
          const targetReached = parent.stopReason === "target_reached_draining";
          const nextState = cancelled ? "cancelled" : targetReached ? "unused" : "planned";
          await this.prisma.cmsCanaryRunItem.updateMany({
            where: { id: item.id, state: "queue_pending", jobId: null },
            data: {
              state: nextState,
              reason: cancelled ? "run_cancelled" : targetReached ? "target_reached" : `run_${parent.status}_before_job_binding`,
              queuedAt: null,
              ...(cancelled || targetReached ? { finishedAt: new Date() } : {})
            }
          });
          return { id: item.id, state: nextState, reason: `run_${parent.status}_before_job_binding`, diagnosticClass: null };
        }
        const reason = readExceptionMessage(error).slice(0, 500);
        const diagnosticClass = classifyFailure(reason);
        await this.prisma.cmsCanaryRunItem.updateMany({
          where: { id: item.id, state: "queue_pending", jobId: null },
          data: { state: diagnosticClass === "permission_or_capability" ? "blocked" : "failed", reason, diagnosticClass, finishedAt: new Date() }
        });
        return { id: item.id, state: "failed", reason, diagnosticClass };
      }
    });
    await this.prisma.cmsCanaryRun.updateMany({
      where: { id, status: "running" },
      data: { status: "observing", version: { increment: 1 } }
    });
    await this.audit.write({
      userId: userId ?? claimed.createdByUserId,
      action: "site.cms_canary_run.wave_queued",
      entity: "cms_canary_run",
      entityId: id,
      metadata: {
        waveNo: claimed.waveNo,
        claimed: claimed.items.length,
        queued: queued.filter((item) => item.state === "queued").length,
        queueRecovered: queued.filter((item) => item.state === "running").length
      }
    });
    await this.reconcile(id, userId, false);
    return this.get(id);
  }

  async reconcile(id: string, userId?: string, writeAudit = true) {
    const run = await this.requireRun(id);
    const pending = await this.prisma.cmsCanaryRunItem.findMany({
      where: { runId: id, state: "queue_pending", jobId: null },
      orderBy: { ordinal: "asc" }
    });
    for (const item of pending) {
      if (Date.now() - (item.queuedAt ?? item.updatedAt).getTime() > 120_000) {
        await this.prisma.cmsCanaryRunItem.updateMany({
          where: { id: item.id, state: "queue_pending", jobId: null },
          data: { state: "planned", queuedAt: null, reason: "orphan_queue_claim_recovered" }
        });
      }
    }

    if (this.queue.legacyPlacementQueueEnabled()
      && MUTATING_RUN_STATUSES.includes(run.status)
      && run.stopReason !== "target_reached_draining") {
      const deliveryPending = await this.prisma.cmsCanaryRunItem.findMany({
        where: { runId: id, state: "queue_pending", jobId: { not: null } },
        include: { job: { select: { id: true, priority: true } } }
      });
      for (const item of deliveryPending) {
        if (!item.job) continue;
        try {
          await this.queue.addPlacementJob(item.job.id, { priority: Math.max(1, 100 - item.job.priority) });
          await this.prisma.cmsCanaryRunItem.updateMany({
            where: { id: item.id, state: "queue_pending", jobId: item.job.id },
            data: { state: "queued", reason: "queue_delivery_reconciled" }
          });
        } catch {
          // Keep queue_pending: the next scheduler cycle retries the exact bound job id.
        }
      }
    }

    const inFlight = await this.prisma.cmsCanaryRunItem.findMany({
      where: { runId: id, state: { in: IN_FLIGHT_ITEM_STATES }, jobId: { not: null } },
      include: {
        job: {
          include: {
            placement: true,
            errors: { orderBy: { createdAt: "desc" }, take: 3 },
            site: {
              select: {
                status: true,
                automationAllowed: true,
                publicLinkClass: true,
                publicLinkSourceJobId: true,
                scenarios: {
                  where: { status: "active", lastSmokeStatus: "succeeded" },
                  select: { lastSmokeJobId: true }
                }
              }
            }
          }
        }
      }
    });
    for (const item of inFlight) {
      if (!item.job) continue;
      if (item.state === "queue_pending" && ["queued", "retrying"].includes(item.job.status)) continue;
      const resolved = resolveItemOutcome(item.job, item);
      if (!resolved) continue;
      await this.prisma.cmsCanaryRunItem.updateMany({
        where: { id: item.id, state: { in: IN_FLIGHT_ITEM_STATES } },
        data: { ...resolved, finishedAt: resolved.state === "succeeded" || resolved.state === "failed" ? item.job.finishedAt ?? new Date() : null }
      });
    }

    const items = await this.prisma.cmsCanaryRunItem.findMany({
      where: { runId: id },
      orderBy: { ordinal: "asc" },
      select: { ordinal: true, state: true, diagnosticClass: true }
    });
    const currentUsableCount = await getRealExternalUsableSiteCount(this.prisma);
    if (currentUsableCount >= run.targetUsableCount) {
      await this.prisma.cmsCanaryRunItem.updateMany({
        where: { runId: id, state: "planned" },
        data: { state: "unused", reason: "target_reached", finishedAt: new Date() }
      });
      for (const item of items) {
        if (item.state === "planned") item.state = "unused";
      }
    }
    const counts = countItemStates(items);
    const active = ["running", "observing"].includes(run.status);
    let nextStatus = run.status;
    let stopReason: string | null = run.stopReason;
    if (active) {
      const storedStopLoss = parseStoredStopLoss(run.stopLoss);
      const decision = evaluateCmsCanaryStopLoss(
        items.filter((item) => item.ordinal >= storedStopLoss.evaluationStartOrdinal),
        storedStopLoss
      );
      const transition = decideCmsCanaryRunStatus(currentUsableCount, run.targetUsableCount, counts, decision);
      nextStatus = transition.status;
      stopReason = transition.stopReason;
      if (nextStatus !== run.status || stopReason !== run.stopReason) {
        const changed = await this.prisma.cmsCanaryRun.updateMany({
          where: { id, status: run.status, version: run.version },
          data: {
            status: nextStatus,
            stopReason,
            ...(nextStatus === "stopped" ? { stoppedAt: new Date() } : {}),
            ...(nextStatus === "completed" ? { completedAt: new Date() } : {}),
            version: { increment: 1 }
          }
        });
        if (changed.count !== 1) {
          const current = await this.requireRun(id);
          nextStatus = current.status;
          stopReason = current.stopReason;
        }
      }
    }
    if (writeAudit) {
      await this.audit.write({
        userId: userId ?? run.createdByUserId,
        action: "site.cms_canary_run.reconciled",
        entity: "cms_canary_run",
        entityId: id,
        metadata: { counts, status: nextStatus, stopReason, currentUsableCount, targetUsableCount: run.targetUsableCount }
      });
    }
    return { id, status: nextStatus, stopReason, counts, currentUsableCount, targetUsableCount: run.targetUsableCount };
  }

  async pause(id: string, userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CmsCanaryRun" WHERE "id" = ${id} FOR UPDATE`);
      const run = await tx.cmsCanaryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("CMS canary run not found");
      if (!MUTATING_RUN_STATUSES.includes(run.status)) {
        throw new BadRequestException(`CMS canary run cannot pause from status ${run.status}`);
      }
      const changed = await tx.cmsCanaryRun.updateMany({
        where: { id, status: run.status, version: run.version },
        data: { status: "paused", pausedAt: new Date(), version: { increment: 1 } }
      });
      if (changed.count !== 1) throw new ConflictException("CMS canary run pause raced with another transition");
      await tx.auditEvent.create({
        data: { userId, action: "site.cms_canary_run.paused", entity: "cms_canary_run", entityId: id }
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 });
    return this.get(id);
  }

  async resume(id: string, input: CmsCanaryRunWriteConfirmationDto, userId: string) {
    requireWriteConfirmation(input);
    await this.queue.assertCanAcceptPlacementJobs(1);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('veriflow:cms-canary-run'))`);
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CmsCanaryRun" WHERE "id" = ${id} FOR UPDATE`);
      const run = await tx.cmsCanaryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("CMS canary run not found");
      if (!["paused", "stopped"].includes(run.status)) throw new BadRequestException(`CMS canary run cannot resume from status ${run.status}`);
      if (run.status === "stopped") {
        if (!run.stopReason?.startsWith("stop_loss_")) {
          throw new BadRequestException(`CMS canary run cannot resume after ${run.stopReason ?? "terminal stop"}`);
        }
        if (input.overrideStopLoss !== true) {
          throw new BadRequestException("overrideStopLoss=true is required to resume a stop-loss halted run");
        }
        const inFlight = await tx.cmsCanaryRunItem.count({ where: { runId: id, state: { in: IN_FLIGHT_ITEM_STATES } } });
        if (inFlight > 0) throw new ConflictException("CMS canary run must finish draining in-flight jobs before stop-loss override");
      }
      const competing = await tx.cmsCanaryRun.findFirst({
        where: {
          id: { not: id },
          OR: [
            { status: { in: MUTATING_RUN_STATUSES } },
            { items: { some: { state: { in: IN_FLIGHT_ITEM_STATES } } } }
          ]
        },
        select: { id: true }
      });
      if (competing) throw new ConflictException(`CMS canary run ${competing.id} is already active`);
      let stopLoss = run.stopLoss as Prisma.InputJsonValue;
      if (run.status === "stopped" && input.overrideStopLoss === true) {
        const checkpoint = await tx.cmsCanaryRunItem.aggregate({
          where: { runId: id, state: { in: TERMINAL_ITEM_STATES } },
          _max: { ordinal: true }
        });
        stopLoss = {
          ...parseStoredStopLoss(run.stopLoss),
          evaluationStartOrdinal: (checkpoint._max.ordinal ?? 0) + 1
        } as unknown as Prisma.InputJsonValue;
      }
      const changed = await tx.cmsCanaryRun.updateMany({
        where: { id, status: run.status, version: run.version },
        data: {
          status: "running",
          pausedAt: null,
          stoppedAt: null,
          stopReason: null,
          stopLoss,
          externalWriteConfirmedAt: new Date(),
          version: { increment: 1 }
        }
      });
      if (changed.count !== 1) throw new ConflictException("CMS canary run resume raced with another transition");
      await tx.auditEvent.create({
        data: {
          userId,
          action: "site.cms_canary_run.resumed",
          entity: "cms_canary_run",
          entityId: id,
          metadata: { confirmExternalWrite: true, overrideStopLoss: input.overrideStopLoss === true }
        }
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 });
    return this.advance(id, userId);
  }

  async cancel(id: string, userId: string) {
    const transition = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CmsCanaryRun" WHERE "id" = ${id} FOR UPDATE`);
      const run = await tx.cmsCanaryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("CMS canary run not found");
      if (["completed", "cancelled"].includes(run.status)) return false;
      await tx.cmsCanaryRunItem.updateMany({
        where: { runId: id, jobId: null, state: { in: ["planned", "queue_pending"] } },
        data: { state: "cancelled", reason: "run_cancelled", finishedAt: new Date() }
      });
      const changed = await tx.cmsCanaryRun.updateMany({
        where: { id, status: run.status, version: run.version },
        data: { status: "cancelled", cancelledAt: new Date(), version: { increment: 1 } }
      });
      if (changed.count !== 1) throw new ConflictException("CMS canary run cancellation raced with another transition");
      await tx.auditEvent.create({
        data: {
          userId,
          action: "site.cms_canary_run.cancelled",
          entity: "cms_canary_run",
          entityId: id,
          metadata: { queuedOrRunningJobsCancelled: false }
        }
      });
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 });
    if (!transition) return this.get(id);
    return this.get(id);
  }

  async runAutomationCycle(limit = 5) {
    const runs = await this.prisma.cmsCanaryRun.findMany({
      where: {
        status: { in: ["running", "observing", "paused", "stopped", "cancelled"] },
        externalWriteConfirmedAt: { not: null },
        OR: [
          { status: { in: ["running", "observing"] } },
          { items: { some: { state: { in: IN_FLIGHT_ITEM_STATES } } } }
        ]
      },
      orderBy: { updatedAt: "asc" },
      take: Math.min(20, Math.max(1, limit)),
      select: { id: true, createdByUserId: true, autoAdvance: true }
    });
    const results = [];
    for (const run of runs) {
      try {
        const state = await this.reconcile(run.id, run.createdByUserId, false);
        if (this.queue.legacyPlacementQueueEnabled()
          && run.autoAdvance
          && state.status === "running"
          && state.counts.inFlight === 0) {
          await this.advance(run.id, run.createdByUserId);
        }
        results.push({ id: run.id, status: state.status });
      } catch (error) {
        results.push({ id: run.id, status: "scheduler_error", reason: readExceptionMessage(error).slice(0, 500) });
      }
    }
    return results;
  }

  private async claimNextWave(id: string, currentUsableCount: number) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CmsCanaryRun" WHERE "id" = ${id} FOR UPDATE`);
      const run = await tx.cmsCanaryRun.findUnique({ where: { id } });
      if (!run) throw new NotFoundException("CMS canary run not found");
      if (!["running", "observing"].includes(run.status) || !run.externalWriteConfirmedAt) {
        return { ...run, waveNo: run.currentWaveNo, items: [] as Array<{ id: string; siteId: string; sitePublishingCredentialId: string; queuedAt: Date }> };
      }
      const inFlight = await tx.cmsCanaryRunItem.count({ where: { runId: id, state: { in: IN_FLIGHT_ITEM_STATES } } });
      if (inFlight > 0) {
        await tx.cmsCanaryRun.updateMany({ where: { id, status: "running" }, data: { status: "observing" } });
        return { ...run, waveNo: run.currentWaveNo, items: [] as Array<{ id: string; siteId: string; sitePublishingCredentialId: string; queuedAt: Date }> };
      }
      const retryingOrphanWave = await tx.cmsCanaryRunItem.findFirst({
        where: { runId: id, state: "planned", waveNo: run.currentWaveNo, reason: "orphan_queue_claim_recovered" },
        select: { id: true }
      });
      const waveNo = retryingOrphanWave ? run.currentWaveNo : run.currentWaveNo + 1;
      const configured = run.waveSizes[Math.min(waveNo - 1, run.waveSizes.length - 1)] ?? run.maxInFlight;
      const remainingToTarget = Math.max(0, run.targetUsableCount - currentUsableCount);
      const waveSize = calculateCmsCanaryWaveSize(configured, run.maxInFlight, remainingToTarget);
      if (waveSize === 0) {
        return { ...run, waveNo, items: [] as Array<{ id: string; siteId: string; sitePublishingCredentialId: string; queuedAt: Date }> };
      }
      const planned = await tx.cmsCanaryRunItem.findMany({
        where: {
          runId: id,
          state: "planned",
          ...(retryingOrphanWave ? { waveNo: run.currentWaveNo, reason: "orphan_queue_claim_recovered" } : { waveNo: null })
        },
        orderBy: { ordinal: "asc" },
        take: waveSize,
        select: { id: true, siteId: true, sitePublishingCredentialId: true }
      });
      if (!planned.length) {
        await tx.cmsCanaryRun.update({
          where: { id },
          data: { status: "stopped", stopReason: "reserve_exhausted_before_target", stoppedAt: new Date(), version: { increment: 1 } }
        });
        return { ...run, waveNo, items: [] as Array<{ id: string; siteId: string; sitePublishingCredentialId: string; queuedAt: Date }> };
      }
      const queuedAt = new Date();
      const claimed = await tx.cmsCanaryRunItem.updateMany({
        where: { id: { in: planned.map((item) => item.id) }, state: "planned" },
        data: { state: "queue_pending", waveNo, queuedAt, reason: null, diagnosticClass: null }
      });
      if (claimed.count !== planned.length) throw new ConflictException("CMS canary wave claim raced with another transition");
      await tx.cmsCanaryRun.update({
        where: { id },
        data: { status: "running", currentWaveNo: waveNo, version: { increment: 1 } }
      });
      return { ...run, waveNo, items: planned.map((item) => ({ ...item, queuedAt })) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 30_000 });
  }

  private requireRun(id: string) {
    return this.prisma.cmsCanaryRun.findUnique({ where: { id } }).then((run) => {
      if (!run) throw new NotFoundException("CMS canary run not found");
      return run;
    });
  }

  private findBoundCanaryJob(itemId: string) {
    return this.prisma.cmsCanaryRunItem.findUnique({
      where: { id: itemId },
      select: { job: { select: { id: true, status: true, priority: true } } }
    }).then((item) => item?.job ?? null);
  }

  private async countStates(runIds: string[]) {
    if (!runIds.length) return new Map<string, ReturnType<typeof emptyCounts>>();
    const rows = await this.prisma.cmsCanaryRunItem.groupBy({
      by: ["runId", "state"],
      where: { runId: { in: runIds } },
      _count: { _all: true }
    });
    const result = new Map<string, ReturnType<typeof emptyCounts>>();
    for (const runId of runIds) result.set(runId, emptyCounts());
    for (const row of rows) addStateCount(result.get(row.runId)!, row.state, row._count._all);
    return result;
  }
}

export function evaluateCmsCanaryStopLoss(items: StopLossItem[], stopLoss: CmsCanaryStopLoss): string | null {
  const terminal = items.filter((item) => TERMINAL_ITEM_STATES.includes(item.state));
  const failures = terminal.filter((item) => item.state !== "succeeded");
  const countClass = (value: string) => failures.filter((item) => item.diagnosticClass === value).length;
  if (countClass("indeterminate_write") >= stopLoss.maxIndeterminateWrites) return "stop_loss_indeterminate_write";
  if (countClass("auth_or_credential") >= stopLoss.maxAuthFailures) return "stop_loss_auth_failures";
  if (countClass("public_verification") >= stopLoss.maxPublicVerificationFailures) return "stop_loss_public_verification_failures";
  const terminalPrefix: StopLossItem[] = [];
  for (const item of items) {
    if (!TERMINAL_ITEM_STATES.includes(item.state)) break;
    terminalPrefix.push(item);
  }
  const tail = terminalPrefix.slice(-stopLoss.maxConsecutiveFailures);
  if (tail.length >= stopLoss.maxConsecutiveFailures && tail.every((item) => item.state !== "succeeded")) {
    return "stop_loss_consecutive_failures";
  }
  if (failures.length > 0 && terminal.length >= stopLoss.minCompletedBeforeEvaluate && failures.length / terminal.length >= stopLoss.maxFailureRate) {
    return "stop_loss_failure_rate";
  }
  return null;
}

export function calculateCmsCanaryWaveSize(configured: number, maxInFlight: number, remainingToTarget: number) {
  return Math.max(0, Math.min(configured, maxInFlight, remainingToTarget));
}

export function decideCmsCanaryRunStatus(
  currentUsableCount: number,
  targetUsableCount: number,
  counts: Pick<ReturnType<typeof emptyCounts>, "inFlight" | "planned">,
  stopLossDecision: string | null
) {
  if (currentUsableCount >= targetUsableCount) {
    return counts.inFlight === 0
      ? { status: "completed", stopReason: null }
      : { status: "observing", stopReason: "target_reached_draining" };
  }
  if (stopLossDecision) return { status: "stopped", stopReason: stopLossDecision };
  if (counts.inFlight === 0 && counts.planned === 0) {
    return { status: "stopped", stopReason: "reserve_exhausted_before_target" };
  }
  return counts.inFlight === 0
    ? { status: "running", stopReason: null }
    : { status: "observing", stopReason: null };
}

function parseCreateInput(input: CmsCanaryRunCreateDto, idempotencyKey: string | undefined) {
  const targetUrl = readSafeTargetUrl(input?.targetUrl);
  const anchor = readOptionalString(input?.anchor, "anchor", 500);
  const description = readOptionalString(input?.description, "description", 5_000);
  const timeoutSeconds = parseInteger(input?.timeoutSeconds, "timeoutSeconds", 30, 300, 120);
  const requestedLimit = parseInteger(input?.requestedLimit, "requestedLimit", 1, 5_000, 800);
  const targetUsableCount = parseInteger(input?.targetUsableCount, "targetUsableCount", 1, 5_000, 500);
  const maxInFlight = parseInteger(input?.maxInFlight, "maxInFlight", 1, 50, 50);
  const waveSizes = parseWaveSizes(input?.waveSizes);
  const stopLoss = parseStopLoss(input?.stopLoss);
  const autoAdvance = input?.autoAdvance === undefined ? true : input.autoAdvance;
  if (typeof autoAdvance !== "boolean") throw new BadRequestException("autoAdvance must be a boolean");
  if (!idempotencyKey || idempotencyKey.trim().length < 8 || idempotencyKey.trim().length > 200) {
    throw new BadRequestException("Idempotency-Key header must contain 8-200 characters");
  }
  return { targetUrl, anchor, description, timeoutSeconds, requestedLimit, targetUsableCount, maxInFlight, waveSizes, stopLoss, autoAdvance, idempotencyKey: idempotencyKey.trim() };
}

function parseWaveSizes(value: unknown) {
  if (value === undefined) return [10, 25, 50];
  if (!Array.isArray(value) || !value.length || value.length > 10 || value.some((item) => !Number.isInteger(item) || item < 1 || item > 100)) {
    throw new BadRequestException("waveSizes must contain 1-10 integers from 1 to 100");
  }
  return value as number[];
}

function parseStopLoss(value: unknown): CmsCanaryStopLoss {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const allowed = new Set(["minCompletedBeforeEvaluate", "maxFailureRate", "maxConsecutiveFailures", "maxAuthFailures", "maxPublicVerificationFailures", "maxIndeterminateWrites"]);
  const unknown = Object.keys(record).filter((field) => !allowed.has(field));
  if (unknown.length) throw new BadRequestException(`Unknown stopLoss fields: ${unknown.join(", ")}`);
  const maxFailureRate = record.maxFailureRate === undefined ? 0.2 : record.maxFailureRate;
  if (typeof maxFailureRate !== "number" || maxFailureRate < 0 || maxFailureRate > 1) throw new BadRequestException("maxFailureRate must be from 0 to 1");
  return {
    minCompletedBeforeEvaluate: parseInteger(record.minCompletedBeforeEvaluate, "minCompletedBeforeEvaluate", 1, 100, 5),
    maxFailureRate,
    maxConsecutiveFailures: parseInteger(record.maxConsecutiveFailures, "maxConsecutiveFailures", 1, 20, 3),
    maxAuthFailures: parseInteger(record.maxAuthFailures, "maxAuthFailures", 1, 20, 2),
    maxPublicVerificationFailures: parseInteger(record.maxPublicVerificationFailures, "maxPublicVerificationFailures", 1, 20, 2),
    maxIndeterminateWrites: parseInteger(record.maxIndeterminateWrites, "maxIndeterminateWrites", 1, 5, 1)
  };
}

function parseStoredStopLoss(value: Prisma.JsonValue): StoredCmsCanaryStopLoss {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const { evaluationStartOrdinal, ...policy } = record;
  return {
    ...parseStopLoss(policy),
    evaluationStartOrdinal: parseInteger(evaluationStartOrdinal, "evaluationStartOrdinal", 1, 5_001, 1)
  };
}

function requireWriteConfirmation(input: CmsCanaryRunWriteConfirmationDto) {
  if (input?.confirmExternalWrite !== true) throw new BadRequestException("confirmExternalWrite=true is required because the run creates real public CMS posts");
}

function readSafeTargetUrl(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new BadRequestException("A valid HTTPS targetUrl is required");
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("unsafe");
    return url.toString();
  } catch {
    throw new BadRequestException("A valid credential-free standard-port HTTPS targetUrl is required");
  }
}

function readOptionalString(value: unknown, field: string, maxLength: number) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) throw new BadRequestException(`${field} is invalid`);
  return value.trim();
}

function parseInteger(value: unknown, field: string, min: number, max: number, fallback: number) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(parsed) || (parsed as number) < min || (parsed as number) > max) {
    throw new BadRequestException(`${field} must be an integer between ${min} and ${max}`);
  }
  return parsed as number;
}

function resolveItemOutcome(job: {
  id: string;
  purpose: string;
  siteId: string;
  sitePublishingCredentialId: string | null;
  sitePermissionEvidenceId: string | null;
  status: string;
  finalReason: string | null;
  finishedAt: Date | null;
  placement: { status: string; publicLinkClass: string | null; publicLinkVerifiedAt: Date | null } | null;
  errors: Array<{ type: string; message: string; diagnosticClass: string | null }>;
  site: {
    status: string;
    automationAllowed: boolean;
    publicLinkClass: string | null;
    publicLinkSourceJobId: string | null;
    scenarios: Array<{ lastSmokeJobId: string | null }>;
  };
}, item: {
  siteId: string;
  sitePublishingCredentialId: string;
  sitePermissionEvidenceId: string;
}) {
  if (
    job.purpose !== "cms_publication_canary" ||
    job.siteId !== item.siteId ||
    job.sitePublishingCredentialId !== item.sitePublishingCredentialId ||
    job.sitePermissionEvidenceId !== item.sitePermissionEvidenceId
  ) {
    return { state: "failed", reason: "receipt_job_binding_mismatch", diagnosticClass: "indeterminate_write" };
  }
  if (["queued", "retrying"].includes(job.status)) return { state: "queued", reason: null, diagnosticClass: null };
  if (job.status === "running") return { state: "running", reason: null, diagnosticClass: null };
  if (job.status === "succeeded") {
    const usable = job.placement?.status === "succeeded" && Boolean(job.placement.publicLinkVerifiedAt)
      && USABLE_PUBLIC_LINK_CLASSES.includes(job.placement.publicLinkClass ?? "")
      && ["active", "placement_only"].includes(job.site.status)
      && job.site.automationAllowed
      && job.site.publicLinkClass === job.placement.publicLinkClass
      && job.site.publicLinkSourceJobId === job.id
      && job.site.scenarios.some((scenario) => scenario.lastSmokeJobId === job.id);
    return usable
      ? { state: "succeeded", reason: null, diagnosticClass: null }
      : { state: "failed", reason: "cms_canary_succeeded_without_usable_public_activation", diagnosticClass: "public_verification" };
  }
  if (["failed", "manual_review", "dead_letter", "cancelled"].includes(job.status)) {
    const detail = [job.finalReason, ...job.errors.flatMap((error) => [error.type, error.message, error.diagnosticClass])].filter(Boolean).join("; ").slice(0, 500) || `job_${job.status}`;
    return { state: "failed", reason: detail, diagnosticClass: classifyFailure(detail) };
  }
  return null;
}

function classifyFailure(reason: string) {
  if (/indeterminate|unknown_write|write_sent/i.test(reason)) return "indeterminate_write";
  if (/auth|credential|application_password|401|403|unauthorized|forbidden/i.test(reason)) return "auth_or_credential";
  if (/public.link|exact_public|verification|nofollow|non_indexable/i.test(reason)) return "public_verification";
  if (/permission|evidence|revoked|expired|capability|publish_allowed/i.test(reason)) return "permission_or_capability";
  return "worker_or_runtime";
}

function jobState(status: string) {
  if (status === "running") return "running";
  if (["queued", "retrying"].includes(status)) return "queued";
  return "queue_pending";
}

function countItemStates(items: StopLossItem[]) {
  const counts = emptyCounts();
  for (const item of items) addStateCount(counts, item.state, 1);
  return counts;
}

function emptyCounts() {
  return { total: 0, planned: 0, inFlight: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0, unused: 0 };
}

function addStateCount(counts: ReturnType<typeof emptyCounts>, state: string, count: number) {
  counts.total += count;
  if (state === "planned") counts.planned += count;
  else if (IN_FLIGHT_ITEM_STATES.includes(state)) counts.inFlight += count;
  else if (state === "succeeded") counts.succeeded += count;
  else if (state === "failed") counts.failed += count;
  else if (state === "blocked") counts.blocked += count;
  else if (state === "cancelled") counts.cancelled += count;
  else if (state === "unused") counts.unused += count;
}

function renderRun(run: {
  id: string; status: string; targetUrl: string; anchor: string | null; description: string | null;
  timeoutSeconds: number; requestedLimit: number; selectedCount: number; maxInFlight: number;
  targetUsableCount: number; baselineUsableCount: number;
  waveSizes: number[]; currentWaveNo: number; stopLoss: Prisma.JsonValue; blockedSummary: Prisma.JsonValue;
  autoAdvance: boolean; version: number; stopReason: string | null; externalWriteConfirmedAt: Date | null;
  startedAt: Date | null; pausedAt: Date | null; stoppedAt: Date | null; completedAt: Date | null;
  cancelledAt: Date | null; createdAt: Date; updatedAt: Date;
}, counts: ReturnType<typeof emptyCounts>, currentUsableCount: number) {
  return {
    ...run,
    counts,
    usableExternal: currentUsableCount,
    target: run.targetUsableCount,
    remainingToTarget: Math.max(0, run.targetUsableCount - currentUsableCount)
  };
}

async function runLimited<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) { const index = cursor++; if (index >= items.length) return; results[index] = await worker(items[index]); }
  }));
  return results;
}

function readExceptionMessage(error: unknown) {
  if (error && typeof error === "object" && "response" in error) {
    const response = (error as { response?: unknown }).response;
    if (typeof response === "string") return response;
    if (response && typeof response === "object" && typeof (response as { message?: unknown }).message === "string") return (response as { message: string }).message;
  }
  return error instanceof Error ? error.message : "cms_canary_queue_failed";
}

function isUniqueConstraint(error: unknown) { return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"; }
function sha256(value: string) { return createHash("sha256").update(value).digest("hex"); }
