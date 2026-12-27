import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { reconcileVnextProjectRunTx } from "./project-placement-status";

const PROJECT_ADMISSION_STALE_MS = 15 * 60_000;

/** Project-owned projector for canonical engine outcomes. The placement engine
 * persists attempts/evidence and never reaches back into project lifecycle. */
@Injectable()
export class ProjectExecutionReconciliationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProjectExecutionReconciliationService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    void this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), 15_000);
    this.timer.unref();
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async reconcile(limit = 100) {
    if (this.running) return 0;
    this.running = true;
    try {
      const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
      const staleBefore = new Date(Date.now() - PROJECT_ADMISSION_STALE_MS);
      const staleRuns = await this.prisma.projectRun.findMany({
        where: {
          executionOwner: "vnext",
          executionAdmittedAt: null,
          status: { in: ["queued", "running"] },
          createdAt: { lte: staleBefore },
        },
        orderBy: { createdAt: "asc" },
        take: boundedLimit,
        select: { id: true, projectId: true },
      });
      let processed = 0;
      for (const run of staleRuns) {
        try {
          processed += await this.prisma.$transaction(
            (tx) => recoverIncompleteProjectAdmissionTx(tx, run.id, run.projectId, staleBefore),
            { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
          );
        } catch (error) {
          this.logRunFailure(run.id, error);
        }
      }

      const activeRuns = await this.prisma.projectRun.findMany({
        where: {
          executionOwner: "vnext",
          executionAdmittedAt: { not: null },
          status: { in: ["queued", "running"] },
        },
        orderBy: { updatedAt: "asc" },
        take: boundedLimit,
        select: { id: true },
      });
      const lateTerminalRuns = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT run."id"
        FROM "ProjectRun" AS run
        JOIN "PlacementConveyor" AS conveyor ON conveyor."projectRunId" = run."id"
        JOIN "PlacementConveyorAttempt" AS attempt ON attempt."conveyorId" = conveyor."id"
        WHERE run."executionOwner" = 'vnext'::"ProjectRunExecutionOwner"
          AND run."executionAdmittedAt" IS NOT NULL
          AND run."status" IN ('manual_review', 'insufficient_sites')
          AND (
            run."executionReconciledAt" IS NULL
            OR attempt."updatedAt" > run."executionReconciledAt"
          )
        GROUP BY run."id"
        ORDER BY MAX(attempt."updatedAt") ASC
        LIMIT ${boundedLimit}
      `);
      const runs = [...new Map(
        [...activeRuns, ...lateTerminalRuns].map((run) => [run.id, run]),
      ).values()];
      for (const run of runs) {
        try {
          await this.prisma.$transaction((tx) => reconcileVnextProjectRunTx(tx, run.id));
          processed += 1;
        } catch (error) {
          this.logRunFailure(run.id, error);
        }
      }
      return processed;
    } catch (error) {
      this.logger.error(`Project execution reconciliation failed (${safeCode(error)})`);
      return 0;
    } finally {
      this.running = false;
    }
  }

  private logRunFailure(runId: string, error: unknown) {
    this.logger.error(`Project execution reconciliation failed (${safeRunId(runId)}; ${safeCode(error)})`);
  }
}

async function recoverIncompleteProjectAdmissionTx(
  tx: Prisma.TransactionClient,
  projectRunId: string,
  projectId: string,
  staleBefore: Date,
) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${projectId}`}))`);
  const run = await tx.projectRun.findUnique({ where: { id: projectRunId }, include: { project: { select: { status: true } } } });
  if (
    !run
    || run.projectId !== projectId
    || run.executionAdmittedAt
    || run.executionOwner !== "vnext"
    || !["queued", "running"].includes(run.status)
    || !["queued", "running"].includes(run.project.status)
    || run.createdAt > staleBefore
  ) return 0;
  const researchJourneys = await tx.domainJourney.findMany({
    where: { projectId, runId: projectRunId, status: "RESEARCH_QUEUED" },
    select: { siteId: true, failureCode: true },
  });
  const researchBindings = researchJourneys.flatMap((journey) => {
    const batchId = journey.failureCode?.match(/^research_batch:([A-Za-z0-9_-]+)$/)?.[1];
    return batchId ? [{ id: batchId, sites: { some: { siteId: journey.siteId } } }] : [];
  });
  // A research receipt must prove recent work in the exact bound batch.
  // Polling the journey itself never extends this grace period.
  if (researchBindings.length && await tx.adapterFactoryBatch.findFirst({
    where: {
      status: { in: ["approved", "running"] },
      stopRequestedAt: null,
      finishedAt: null,
      AND: [
        { OR: researchBindings },
        { OR: [{ updatedAt: { gt: staleBefore } }, { events: { some: { createdAt: { gt: staleBefore } } } }] },
      ],
    },
    select: { id: true },
  })) return 0;
  const now = new Date();
  await tx.placementConveyor.updateMany({
    where: { projectRunId: run.id, status: "ADMISSION_PENDING" },
    data: { status: "STOPPED", stopRequestedAt: now },
  });
  await tx.projectRun.update({ where: { id: run.id }, data: { status: "manual_review", executionReconciledAt: now } });
  const latest = await tx.projectRun.findFirst({
    where: { projectId: run.projectId },
    orderBy: { sequence: "desc" },
    select: { id: true },
  });
  if (latest?.id === run.id) {
    await tx.project.updateMany({
      where: { id: run.projectId, status: { in: ["queued", "running"] } },
      data: { status: "manual_review" },
    });
  }
  return 1;
}

function safeCode(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "RECONCILIATION_FAILED";
}

function safeRunId(runId: string) {
  return /^[A-Za-z0-9_-]{1,100}$/u.test(runId) ? runId : "unknown-run";
}
