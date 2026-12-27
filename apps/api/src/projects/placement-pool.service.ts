import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma, type PlacementPool } from "@prisma/client";
import type { DomainBatchPlan } from "@veriflow/shared";
import { PrismaService } from "../prisma/prisma.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { isExactPlacementAcceptedForPolicy } from "../sites/site-public-evidence";
import { isInternalHarnessSite } from "../sites/internal-sites";
import { ProjectsService } from "./projects.service";
import { readProjectBudget } from "./project-budget";
import { lockProjectLifecycle } from "./project-lifecycle-lock";
import { parseDomainBatchPlan } from "./project-domain-batch";
import { OPEN_POOL_STATUSES, normalizePlacementPoolInput, placementDefinitionHash, poolHash, poolRemainingSlots,
  type PlacementPoolConfig, type PoolCandidate, type ExaminedDomain } from "./placement-pool-policy";

/** Selects work; never executes a browser action or creates a second executor.
 * A persisted pending plan closes the crash gap before ProjectRun creation. */
@Injectable()
export class PlacementPoolService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly logger = new Logger(PlacementPoolService.name);
  constructor(private readonly prisma: PrismaService, private readonly projects: ProjectsService, private readonly placements: PlacementReadService) {}

  onModuleInit() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 15_000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async start(projectId: string, raw: { input?: unknown; idempotencyKey?: unknown }, userId?: string) {
    if (!raw || typeof raw !== "object" || Object.keys(raw).some((key) => !["input", "idempotencyKey"].includes(key))
      || typeof raw.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,100}$/u.test(raw.idempotencyKey)) throw new BadRequestException("POOL_IDEMPOTENCY_KEY_REQUIRED");
    const idempotencyKey = raw.idempotencyKey;
    const input = normalizePlacementPoolInput(raw.input);
    const requestHash = poolHash({ projectId, input });
    // Catalog access is read-only. Eligibility is rechecked for each exact plan.
    const catalog = await this.projects.domainBatchCatalog(projectId);
    const preferred = new Map(input.preferredDomains.map((domain, index) => [domain, index]));
    const candidates: PoolCandidate[] = catalog.sites.filter((site) => site.automationAllowed && ["candidate", "active"].includes(site.status))
      .sort((a, b) => (preferred.get(a.domain) ?? 1000) - (preferred.get(b.domain) ?? 1000) || b.historyCount - a.historyCount || a.domain.localeCompare(b.domain))
      .slice(0, input.maxDomains).map(({ siteId, domain }) => ({ siteId, domain }));
    const pool = await this.prisma.$transaction(async (tx) => {
      await lockProjectLifecycle(tx, projectId);
      const prior = await tx.placementPool.findUnique({ where: { idempotencyKey } });
      if (prior) {
        if (prior.projectId !== projectId || prior.requestHash !== requestHash) throw new ConflictException("POOL_IDEMPOTENCY_CONFLICT");
        return prior;
      }
      const project = await tx.project.findUnique({ where: { id: projectId }, include: { targetLinks: { orderBy: { id: "asc" } }, stopLists: { orderBy: { id: "asc" } } } });
      if (!project) throw new NotFoundException("Project not found");
      if (project.placementWorkflow !== "direct" || !["draft", "stopped", "completed", "manual_review", "insufficient_sites"].includes(project.status)) throw new BadRequestException("POOL_PROJECT_NOT_STARTABLE");
      if (!project.targetLinks.some((target) => target.id === input.targetLinkId)) throw new BadRequestException("POOL_TARGET_NOT_OWNED");
      if (input.successGoal > project.requiredLinks) throw new BadRequestException("POOL_GOAL_EXCEEDS_PROJECT_QUOTA");
      if (!candidates.length) throw new BadRequestException("POOL_NO_CANDIDATES");
      if (await tx.placementPool.findFirst({ where: { projectId, status: { in: OPEN_POOL_STATUSES } } })) throw new ConflictException("POOL_ALREADY_ACTIVE");
      const budget = await readProjectBudget(tx, { projectId, maximumUsd: project.maxBudgetUsd });
      if (input.maximumUsd > budget.remainingUsd) throw new BadRequestException("PROJECT_BUDGET_EXHAUSTED");
      return tx.placementPool.create({ data: { projectId, idempotencyKey, requestHash, startedById: userId,
        config: { ...input, definitionHash: placementDefinitionHash(project) }, candidates, examined: [],
        deadlineAt: new Date(Date.now() + input.deadlineHours * 3_600_000) } });
    });
    return this.view(pool);
  }

  async list(projectId: string) {
    return Promise.all((await this.prisma.placementPool.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 10 })).map((pool) => this.view(pool)));
  }

  async control(projectId: string, id: string, action: "pause" | "resume" | "stop") {
    await this.projects.controlPlacementPool(projectId, id, action);
    const pool = await this.prisma.placementPool.findFirst({ where: { id, projectId } });
    if (!pool) throw new NotFoundException("POOL_NOT_FOUND");
    return this.view(pool);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const pools = await this.prisma.placementPool.findMany({ where: { status: "RUNNING", nextRunAt: { lte: new Date() } }, orderBy: { nextRunAt: "asc" }, take: 10 });
      for (const pool of pools) {
        try { await this.advance(pool.id); }
        catch { this.logger.warn("Placement pool continuation deferred; persisted plan retained"); }
      }
    } catch { this.logger.warn("Placement pool scheduler unavailable; will retry"); }
    finally { this.running = false; }
  }

  async advance(id: string) {
    const token = randomUUID();
    const claim = await this.prisma.placementPool.updateMany({
      where: { id, status: "RUNNING", nextRunAt: { lte: new Date() }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }] },
      data: { leaseToken: token, leaseUntil: new Date(Date.now() + 120_000) },
    });
    if (!claim.count) return;
    try {
      const pool = await this.prisma.placementPool.findUniqueOrThrow({ where: { id }, include: { runs: { orderBy: { sequence: "asc" } },
        project: { include: { targetLinks: { orderBy: { id: "asc" } }, stopLists: { orderBy: { id: "asc" } } } } } });
      const config = pool.config as unknown as PlacementPoolConfig;
      if (pool.deadlineAt <= new Date()) {
        await this.projects.controlPlacementPool(pool.projectId, pool.id, "stop");
        await this.prisma.placementPool.updateMany({ where: { id: pool.id, status: "STOPPED", lastReason: "OPERATOR_STOP" }, data: { status: "EXHAUSTED", lastReason: "POOL_DEADLINE_REACHED" } });
        return;
      }
      if (pool.project.status === "paused" || pool.runs.some((run) => run.status === "paused")) return await this.save(pool, token, { status: "PAUSED", lastReason: "PROJECT_PAUSED" });
      if (pool.runs.some((run) => run.status === "stopped")) return await this.save(pool, token, { status: "STOPPED", lastReason: "PROJECT_STOPPED" });
      const runIds = pool.runs.map((run) => run.id);
      const rows = await this.placements.list(pool.projectId);
      const accepted = rows.filter((row) => row.projectRunId && runIds.includes(row.projectRunId) && row.canonicalEvidenceId
        && row.targetLink?.id === config.targetLinkId && new Date(row.createdAt) >= pool.createdAt
        && !isInternalHarnessSite(row.site) && isExactPlacementAcceptedForPolicy(pool.project.placementPolicy, row));
      // Re-verification creates evidence, not another publication. Keep query
      // strings (some sites identify posts there), but discard URL fragments.
      const successCount = new Set(accepted.flatMap((row) => {
        try { const url = new URL(row.placedUrl); url.hash = ""; return [url.href]; } catch { return []; }
      })).size;
      if (!await this.save(pool, token, { successCount })) return;
      // Do not refill while a child can still publish or needs reconciliation.
      if (pool.runs.some((run) => ["queued", "running", "planning", "awaiting_approval"].includes(run.status))) return;
      if (runIds.length && await this.prisma.placementMutationIntent.count({ where: { status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] }, conveyorAttempt: { conveyor: { projectRunId: { in: runIds } } } } })) {
        return await this.save(pool, token, { lastReason: "WAITING_MUTATION_RECONCILIATION" });
      }
      if (successCount >= config.successGoal) return await this.save(pool, token, { successCount, status: "COMPLETED", lastReason: "SUCCESS_GOAL_REACHED" });
      if (placementDefinitionHash(pool.project) !== config.definitionHash) return await this.save(pool, token, { successCount, status: "NEEDS_INPUT", lastReason: "PROJECT_DEFINITION_CHANGED" });
      let pending = parseDomainBatchPlan(pool.pendingPlan);
      if (pool.pendingPlan && !pending) return await this.save(pool, token, { status: "NEEDS_INPUT", lastReason: "POOL_PLAN_CORRUPT" });
      if (!pending) {
        const slots = poolRemainingSlots(config, successCount, Number(pool.allocatedUsd));
        if (!slots) return await this.save(pool, token, { successCount, status: "EXHAUSTED", lastReason: "POOL_BUDGET_EXHAUSTED" });
        const examined = [...pool.examined as unknown as ExaminedDomain[]];
        const seen = new Set(examined.map((entry) => entry.siteId));
        const available = (pool.candidates as unknown as PoolCandidate[]).filter((entry) => !seen.has(entry.siteId));
        const entries: Array<{ domain: string; targetLinkId: string }> = [];
        let globalBlocker: string | null = null;
        // Bounded read-only scan per tick. Rejected domains retain their reason.
        for (const candidate of available.slice(0, 20)) {
          if (entries.length >= slots) break;
          let preview;
          try {
            preview = await this.projects.previewDomainBatch(pool.projectId, { entries: [...entries, { domain: candidate.domain, targetLinkId: config.targetLinkId }],
              researchBudgetUsd: config.researchBudgetUsd, executionBudgetUsd: config.executionBudgetUsd, maxCaptchaSolves: config.maxCaptchaSolves });
          } catch (error) {
            if (error instanceof BadRequestException && error.message === `DOMAIN_BATCH_SITE_NOT_AVAILABLE:${candidate.domain}`) {
              examined.push({ ...candidate, reason: "DOMAIN_BATCH_SITE_NOT_AVAILABLE" });
              continue;
            }
            throw error;
          }
          if (preview.admitted) {
            if (Number(pool.allocatedUsd) + preview.plan.maximumUsd > config.maximumUsd + 1e-7) {
              if (entries.length) break;
              examined.push({ ...candidate, reason: "POOL_DOMAIN_BUDGET_TOO_SMALL" });
              continue;
            }
            entries.push({ domain: candidate.domain, targetLinkId: config.targetLinkId }); pending = preview.plan;
          }
          else if (preview.blockers.includes("PROJECT_BUDGET_EXHAUSTED") && !entries.length && preview.remainingUsd >= config.executionBudgetUsd) {
            examined.push({ ...candidate, reason: "PROJECT_DOMAIN_BUDGET_TOO_SMALL" });
          }
          else if (preview.blockers.some((reason) => ["PROJECT_BUDGET_EXHAUSTED", "DOMAIN_BATCH_PROJECT_QUOTA_EXCEEDED", "DOMAIN_BATCH_PROJECT_NOT_STARTABLE"].includes(reason))) {
            globalBlocker = preview.blockers.find((reason) => ["PROJECT_BUDGET_EXHAUSTED", "DOMAIN_BATCH_PROJECT_QUOTA_EXCEEDED", "DOMAIN_BATCH_PROJECT_NOT_STARTABLE"].includes(reason))!;
            break;
          }
          else examined.push({ ...candidate, reason: preview.plan.rows.at(-1)?.blockers.join(",") || preview.blockers.join(",") });
        }
        if (!pending) {
          const exhausted = examined.length >= (pool.candidates as unknown as PoolCandidate[]).length;
          await this.save(pool, token, { examined: json(examined), successCount, status: globalBlocker ? "NEEDS_INPUT" : exhausted ? "EXHAUSTED" : "RUNNING", lastReason: globalBlocker ?? (exhausted ? "POOL_CANDIDATES_EXHAUSTED" : "POOL_SCAN_CONTINUES") });
          return;
        }
        if (!await this.save(pool, token, { pendingPlan: json(pending), examined: json(examined), successCount, lastReason: null })) return;
      }
      try {
        const result = await this.projects.startDomainBatch(pool.projectId, { input: pending.input, previewHash: pending.previewHash }, pool.startedById ?? undefined, { poolId: pool.id, leaseToken: token });
        // ProjectRun creation atomically consumes pendingPlan and accounts its
        // ceiling. A lost response is recovered through that same transaction.
        return result;
      } catch (error) {
        if (error instanceof ConflictException && error.message === "DOMAIN_BATCH_PREVIEW_CHANGED") {
          await this.save(pool, token, { pendingPlan: Prisma.DbNull, lastReason: "PLAN_CHANGED_REOBSERVE" });
        } else {
          await this.save(pool, token, { lastReason: "WAITING_ADMISSION" });
          throw error;
        }
      }
    } finally {
      await this.prisma.placementPool.updateMany({ where: { id, leaseToken: token }, data: { leaseToken: null, leaseUntil: null, nextRunAt: new Date(Date.now() + 15_000) } });
    }
  }

  private async save(pool: PlacementPool, token: string, data: Prisma.PlacementPoolUpdateManyMutationInput) {
    return (await this.prisma.placementPool.updateMany({ where: { id: pool.id, status: "RUNNING", leaseToken: token, leaseUntil: { gt: new Date() } }, data })).count > 0;
  }
  private async view(pool: PlacementPool) {
    const config = pool.config as unknown as PlacementPoolConfig;
    const runs = await this.prisma.projectRun.findMany({ where: { placementPoolId: pool.id }, select: { id: true, status: true, sequence: true }, orderBy: { sequence: "asc" } });
    return { id: pool.id, projectId: pool.projectId, status: pool.status, successCount: pool.successCount, successGoal: config.successGoal,
      maximumUsd: config.maximumUsd, allocatedUsd: Number(pool.allocatedUsd), examined: pool.examined, candidateCount: (pool.candidates as unknown[]).length,
      lastReason: pool.lastReason, deadlineAt: pool.deadlineAt, runs };
  }
}

function json(value: unknown): Prisma.InputJsonValue { return value as Prisma.InputJsonValue; }
