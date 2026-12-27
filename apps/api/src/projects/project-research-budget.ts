import { BadRequestException, ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { lockProjectLifecycle } from "./project-lifecycle-lock";
import { PROJECT_CANARY_MAX_BUDGET_USD, readProjectRunBudget } from "./project-budget";
import { parseDomainBatchPlan } from "./project-domain-batch";

/** Internal server-owned binding; never accepted from a laboratory HTTP DTO. */
export type ProjectResearchOwnership = Readonly<{ projectId: string; projectRunId: string }>;

export async function admitProjectResearch(tx: Prisma.TransactionClient, owner: ProjectResearchOwnership, ceiling: number) {
  await lockProjectLifecycle(tx, owner.projectId);
  const run = await tx.projectRun.findUnique({ where: { id: owner.projectRunId }, select: {
    projectId: true, status: true, domainPlan: true, project: { select: { status: true, maxBudgetUsd: true } },
  } });
  if (!run || run.projectId !== owner.projectId) throw new BadRequestException("PROJECT_RESEARCH_OWNER_INVALID");
  if (!["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) throw new ConflictException("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
  const budget = await readProjectRunBudget(tx, { ...owner, maximumUsd: run.project.maxBudgetUsd });
  const plan = parseDomainBatchPlan(run.domainPlan);
  if (run.domainPlan && !plan) throw new BadRequestException("DOMAIN_BATCH_PLAN_INVALID");
  const executionReserve = plan ? plan.rows.reduce((sum, row) => sum + row.executionMaxUsd, 0) : PROJECT_CANARY_MAX_BUDGET_USD;
  if (!Number.isFinite(ceiling) || ceiling <= 0 || Number((ceiling + executionReserve).toFixed(6)) > budget.remainingUsd) {
    throw new BadRequestException("PROJECT_RESEARCH_BUDGET_EXHAUSTED");
  }
}

/** Recheck immediately before each paid stage; in-flight work keeps its reserve. */
export async function assertProjectResearchStage(prisma: PrismaService, projectRunId: string | null | undefined) {
  if (!projectRunId) return;
  await prisma.$transaction(async (tx) => {
    const owner = await tx.projectRun.findUnique({ where: { id: projectRunId }, select: { projectId: true } });
    if (!owner) throw new BadRequestException("PROJECT_RESEARCH_OWNER_INVALID");
    await lockProjectLifecycle(tx, owner.projectId);
    const run = await tx.projectRun.findUnique({ where: { id: projectRunId }, select: { status: true, project: { select: { status: true } } } });
    if (!run || !["queued", "running"].includes(run.status) || !["queued", "running"].includes(run.project.status)) throw new ConflictException("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
  });
}
