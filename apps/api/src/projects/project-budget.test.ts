import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { normalizeProjectMaxBudgetUsd, readProjectBudget, readProjectRunBudget } from "./project-budget";

describe("project budget", () => {
  it.each(["running", "stopped", "completed"])("retains uncertain research ceilings for a %s run without double counting actual costs", async (status) => {
    const prisma = researchBudgetFixture(status, false);
    const budget = await readProjectBudget(prisma as never, { projectId: "p", maximumUsd: 1 });
    expect(budget.spentUsd).toBe(.1);
    expect(budget.reservedUsd).toBe(status === "running" ? .7 : .428);
    expect(budget.breakdown.aiUsd).toBe(.1);
    const run = await readProjectRunBudget(prisma as never, { projectId: "p", projectRunId: "r", maximumUsd: 1 });
    expect(run).toEqual({ spentUsd: .1, reservedResearchUsd: .428, remainingUsd: .272 });
  });

  it("releases only proven settled research headroom while retaining actual spend after completion", async () => {
    const prisma = researchBudgetFixture("completed", true);
    expect(await readProjectBudget(prisma as never, { projectId: "p", maximumUsd: 1 })).toMatchObject({ spentUsd: .1, reservedUsd: 0, remainingUsd: .9 });
    expect(await readProjectRunBudget(prisma as never, { projectId: "p", projectRunId: "r", maximumUsd: 1 })).toEqual({ spentUsd: .1, reservedResearchUsd: 0, remainingUsd: .7 });
  });

  it("does not release research ceiling after a terminal preparation failure", async () => {
    const prisma = researchBudgetFixture("completed", true);
    prisma.run.adapterFactoryBatches[0]!.events.push({ eventType: "candidate_preparation_site_failed" });
    expect(await readProjectBudget(prisma as never, { projectId: "p", maximumUsd: 1 })).toMatchObject({ spentUsd: .1, reservedUsd: .428 });
  });
  it("derives a safe default from requested placements and validates the operator maximum", () => {
    expect(normalizeProjectMaxBudgetUsd(undefined, 2)).toBe(.52);
    expect(normalizeProjectMaxBudgetUsd(.26, 20)).toBe(.26);
    expect(normalizeProjectMaxBudgetUsd(.25, 1)).toBeNull();
    expect(normalizeProjectMaxBudgetUsd(101, 1)).toBeNull();
  });

  it("combines canonical spend and active run headroom", async () => {
    const prisma = {
      projectRun: { findMany: vi.fn(async () => [
        { id: "project-run-active", status: "running", budgetMaxUsd: new Prisma.Decimal(.2) },
        { id: "project-run-finished", status: "completed", budgetMaxUsd: new Prisma.Decimal(.2) },
      ]) },
      placementConveyorAttempt: { findMany: vi.fn(async () => [
        { status: "RUNNING", costUsd: new Prisma.Decimal(0), platformRunId: "platform-run-active", conveyor: { projectRunId: "project-run-active", policy: {} } },
        { status: "TERMINAL", costUsd: new Prisma.Decimal(.03), platformRunId: "platform-run-finished", conveyor: { projectRunId: "project-run-finished", policy: {} } },
      ]) },
      budgetLedgerEntry: { findMany: vi.fn(async () => [
        { runId: "platform-run-active", status: "COMMITTED", provider: "openai.responses", operation: "AI_PLAN", reservedUsd: new Prisma.Decimal(.02), committedUsd: new Prisma.Decimal(.02) },
        { runId: "platform-run-finished", status: "COMMITTED", provider: "browser-worker", operation: "PLACEMENT_WRITE", reservedUsd: new Prisma.Decimal(.03), committedUsd: new Prisma.Decimal(.03), usageReceipt: { costCategory: "proxy" } },
      ]) },
    };

    await expect(readProjectBudget(prisma as never, { projectId: "project-1", maximumUsd: 1 })).resolves.toEqual({
      maximumUsd: 1,
      spentUsd: .05,
      reservedUsd: .18,
      remainingUsd: .77,
      nextCanaryMaxUsd: .26,
      breakdown: { aiUsd: .02, browserUsd: 0, proxyUsd: .03, captchaUsd: 0, mailboxUsd: 0, otherUsd: 0 },
    });
    await expect(readProjectBudget(prisma as never, {
      projectId: "project-1",
      maximumUsd: 1,
      excludeProjectRunId: "project-run-active",
    })).resolves.toMatchObject({ spentUsd: .05, reservedUsd: 0, remainingUsd: .95 });
  });
});

function researchBudgetFixture(status: string, settled: boolean) {
  const run = { id: "r", status, budgetMaxUsd: .8, adapterFactoryBatches: [{
    maxBatchUsd: .528, status: settled ? "completed" : "running",
    costEvents: [{ amountUsd: .1, provider: "openai", stage: "ai_draft" }],
    events: settled ? [{ eventType: "candidate_preparation_completed" }] : [],
    sites: [{ status: "enrichment_useful" }],
  }] };
  return { run, projectRun: { findMany: vi.fn(async () => [run]) }, placementConveyorAttempt: { findMany: vi.fn(async () => []) }, budgetLedgerEntry: { findMany: vi.fn(async () => []) } };
}
