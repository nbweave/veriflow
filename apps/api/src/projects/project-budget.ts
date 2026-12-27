import type { Prisma } from "@prisma/client";

export const PROJECT_CANARY_MAX_BUDGET_USD = 0.26;
export const PROJECT_MAX_BUDGET_USD = 100;

const ACTIVE_RUN_STATUSES = new Set(["planning", "awaiting_approval", "queued", "running", "paused"]);

export type ProjectBudgetBreakdown = Readonly<{
  aiUsd: number;
  browserUsd: number;
  proxyUsd: number;
  captchaUsd: number;
  mailboxUsd: number;
  otherUsd: number;
}>;

export type ProjectBudgetSnapshot = Readonly<{
  maximumUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
  nextCanaryMaxUsd: number;
  breakdown: ProjectBudgetBreakdown;
}>;

type ProjectBudgetClient = Pick<
  Prisma.TransactionClient,
  "projectRun" | "placementConveyorAttempt" | "budgetLedgerEntry"
>;

export function normalizeProjectMaxBudgetUsd(value: unknown, requiredLinks: number) {
  const fallback = money(Math.min(PROJECT_MAX_BUDGET_USD, Math.max(PROJECT_CANARY_MAX_BUDGET_USD, requiredLinks * PROJECT_CANARY_MAX_BUDGET_USD)));
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(parsed) || parsed < PROJECT_CANARY_MAX_BUDGET_USD || parsed > PROJECT_MAX_BUDGET_USD) return null;
  return money(parsed);
}

export async function readProjectBudget(
  prisma: ProjectBudgetClient,
  input: { projectId: string; maximumUsd: unknown; excludeProjectRunId?: string },
): Promise<ProjectBudgetSnapshot> {
  return (await readProjectBudgetState(prisma, input)).snapshot;
}

export async function readProjectRunBudget(
  prisma: ProjectBudgetClient,
  input: { projectId: string; projectRunId: string; maximumUsd: unknown },
) {
  const state = await readProjectBudgetState(prisma, { ...input, excludeProjectRunId: input.projectRunId });
  const run = state.runBudgets.get(input.projectRunId);
  return Object.freeze({
    spentUsd: run?.spentUsd ?? 0,
    reservedResearchUsd: run?.researchReservedUsd ?? 0,
    remainingUsd: money(Math.max(0, Math.min(state.snapshot.remainingUsd, run ? run.maximumUsd - run.spentUsd - run.researchReservedUsd - run.executionReservedUsd : 0))),
  });
}

async function readProjectBudgetState(
  prisma: ProjectBudgetClient,
  input: { projectId: string; maximumUsd: unknown; excludeProjectRunId?: string },
) {
  const maximumUsd = normalizeProjectMaxBudgetUsd(input.maximumUsd, 1) ?? PROJECT_CANARY_MAX_BUDGET_USD;
  const [runs, attempts] = await Promise.all([
    prisma.projectRun.findMany({
      where: { projectId: input.projectId },
      select: { id: true, status: true, budgetMaxUsd: true, adapterFactoryBatches: { select: {
        maxBatchUsd: true, status: true,
        costEvents: { where: { kind: "actual" }, select: { amountUsd: true, provider: true, stage: true } },
        events: { where: { eventType: { in: ["candidate_preparation_completed", "candidate_preparation_site_failed"] } }, select: { eventType: true } },
        sites: { select: { status: true } },
      } } },
    }),
    prisma.placementConveyorAttempt.findMany({
      where: { conveyor: { projectRun: { projectId: input.projectId } } },
      select: {
        status: true,
        costUsd: true,
        platformRunId: true,
        conveyor: { select: { projectRunId: true, policy: true } },
      },
    }),
  ]);

  const runIds = attempts.flatMap((attempt) => attempt.platformRunId ? [attempt.platformRunId] : []);
  const ledger = runIds.length ? await prisma.budgetLedgerEntry.findMany({
    where: { runId: { in: runIds }, sourceLane: "VNEXT", writerId: "platform-budget-ledger" },
    select: { runId: true, status: true, provider: true, operation: true, reservedUsd: true, committedUsd: true, usageReceipt: true },
  }) : [];

  const committedByRun = new Map<string, number>();
  const reservedByRun = new Map<string, number>();
  const breakdown = mutableBreakdown();
  for (const entry of ledger) {
    if (!entry.runId) continue;
    if (entry.status === "COMMITTED") {
      const amount = Number(entry.committedUsd);
      committedByRun.set(entry.runId, money((committedByRun.get(entry.runId) ?? 0) + amount));
      breakdown[budgetCategory(entry.provider, entry.operation, entry.usageReceipt)] += amount;
    } else if (entry.status === "RESERVED") {
      reservedByRun.set(entry.runId, money((reservedByRun.get(entry.runId) ?? 0) + Number(entry.reservedUsd)));
    }
  }

  const attemptCostByRun = new Map<string, number>();
  for (const attempt of attempts) {
    if (!attempt.platformRunId || attempt.status !== "TERMINAL") continue;
    attemptCostByRun.set(attempt.platformRunId, money((attemptCostByRun.get(attempt.platformRunId) ?? 0) + Number(attempt.costUsd)));
  }
  const allRunIds = new Set([...committedByRun.keys(), ...attemptCostByRun.keys()]);
  let spentUsd = 0;
  for (const runId of allRunIds) spentUsd += Math.max(committedByRun.get(runId) ?? 0, attemptCostByRun.get(runId) ?? 0);
  const researchByRun = new Map<string, { spent: number; reserved: number }>();
  for (const run of runs) {
    let spent = 0;
    let reserved = 0;
    for (const batch of run.adapterFactoryBatches ?? []) {
      const actual = batch.costEvents.reduce((sum, event) => sum + Number(event.amountUsd), 0);
      spent += actual;
      for (const event of batch.costEvents) breakdown[budgetCategory(event.provider ?? "", event.stage)] += Number(event.amountUsd);
      // A stop, failed preparation or interrupted provider call is not proof
      // that the unused ceiling can be spent again by another run.
      const settled = batch.status === "completed"
        && batch.events.some((event) => event.eventType === "candidate_preparation_completed")
        && !batch.events.some((event) => event.eventType === "candidate_preparation_site_failed")
        && !batch.sites.some((site) => ["approved", "running", "transient_failure"].includes(site.status));
      if (!settled) reserved += Math.max(0, Number(batch.maxBatchUsd) - actual);
    }
    spentUsd += spent;
    researchByRun.set(run.id, { spent: money(spent), reserved: money(reserved) });
  }
  spentUsd = money(spentUsd);
  const categorizedSpent = money(Object.values(breakdown).reduce((sum, amount) => sum + amount, 0));
  if (spentUsd > categorizedSpent) breakdown.otherUsd += spentUsd - categorizedSpent;

  const activeRunIds = new Set(runs.filter((run) => ACTIVE_RUN_STATUSES.has(run.status)).map((run) => run.id));
  const activeAttemptRunIds = new Set(attempts.flatMap((attempt) =>
    ["PENDING", "RUNNING"].includes(attempt.status) && attempt.conveyor.projectRunId ? [attempt.conveyor.projectRunId] : [],
  ));
  let reservedUsd = 0;
  const runBudgets = new Map<string, { maximumUsd: number; spentUsd: number; researchReservedUsd: number; executionReservedUsd: number }>();
  for (const run of runs) {
    const active = activeRunIds.has(run.id) || activeAttemptRunIds.has(run.id);
    const runPlatformIds = [...new Set(attempts.flatMap((attempt) => attempt.conveyor.projectRunId === run.id && attempt.platformRunId ? [attempt.platformRunId] : []))];
    const research = researchByRun.get(run.id)!;
    const actual = research.spent + runPlatformIds.reduce((sum, runId) => sum + Math.max(committedByRun.get(runId) ?? 0, attemptCostByRun.get(runId) ?? 0), 0);
    const ledgerReservation = runPlatformIds.reduce((sum, runId) => sum + (reservedByRun.get(runId) ?? 0), 0);
    const envelope = Number(run.budgetMaxUsd) || PROJECT_CANARY_MAX_BUDGET_USD;
    runBudgets.set(run.id, { maximumUsd: envelope, spentUsd: money(actual), researchReservedUsd: research.reserved, executionReservedUsd: money(ledgerReservation) });
    reservedUsd += active && run.id !== input.excludeProjectRunId
      ? Math.max(ledgerReservation + research.reserved, envelope - actual, 0)
      : ledgerReservation + research.reserved;
  }
  // Every ledger reservation is already assigned to its owning ProjectRun above.
  reservedUsd = money(reservedUsd);

  const remainingUsd = money(Math.max(0, maximumUsd - spentUsd - reservedUsd));
  const snapshot: ProjectBudgetSnapshot = Object.freeze({
    maximumUsd,
    spentUsd,
    reservedUsd,
    remainingUsd,
    nextCanaryMaxUsd: money(Math.min(PROJECT_CANARY_MAX_BUDGET_USD, remainingUsd)),
    breakdown: Object.freeze(Object.fromEntries(Object.entries(breakdown).map(([key, amount]) => [key, money(amount)])) as unknown as ProjectBudgetBreakdown),
  });
  return { snapshot, runBudgets };
}

function budgetCategory(provider: string, operation: string, usageReceipt?: unknown): keyof ProjectBudgetBreakdown {
  if (usageReceipt && typeof usageReceipt === "object" && !Array.isArray(usageReceipt)) {
    const category = (usageReceipt as { costCategory?: unknown }).costCategory;
    if (category === "ai") return "aiUsd";
    if (category === "browser") return "browserUsd";
    if (category === "proxy") return "proxyUsd";
    if (category === "captcha") return "captchaUsd";
    if (category === "mailbox") return "mailboxUsd";
    if (category === "other") return "otherUsd";
  }
  const value = `${provider}:${operation}`.toLowerCase();
  if (value.includes("openai") || value.includes("ai_plan")) return "aiUsd";
  if (value.includes("browser")) return "browserUsd";
  if (value.includes("proxy")) return "proxyUsd";
  if (value.includes("captcha") || value.includes("capmonster") || value.includes("cap.guru")) return "captchaUsd";
  if (value.includes("mail") || value.includes("email")) return "mailboxUsd";
  return "otherUsd";
}

function mutableBreakdown(): Record<keyof ProjectBudgetBreakdown, number> {
  return { aiUsd: 0, browserUsd: 0, proxyUsd: 0, captchaUsd: 0, mailboxUsd: 0, otherUsd: 0 };
}

function money(value: number) {
  return Number(value.toFixed(6));
}
