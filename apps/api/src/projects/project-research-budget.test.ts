import { describe, it, expect, vi } from "vitest";
import { admitProjectResearch, assertProjectResearchStage } from "./project-research-budget";

function fixture(maximum = .788, status = "running") {
  const run = { id: "r", projectId: "p", status, budgetMaxUsd: maximum, project: { status, maxBudgetUsd: maximum }, adapterFactoryBatches: [] };
  const tx = { $executeRaw: vi.fn(async () => 1), projectRun: { findUnique: vi.fn(async () => run), findMany: vi.fn(async () => [run]) }, placementConveyorAttempt: { findMany: vi.fn(async () => []) }, budgetLedgerEntry: { findMany: vi.fn(async () => []) } };
  return { tx, prisma: { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) } };
}

describe("project research budget admission", () => {
  it("admits two AI attempts plus execution only within the run envelope", async () => {
    const { tx } = fixture();
    await expect(admitProjectResearch(tx as never, { projectId: "p", projectRunId: "r" }, .528)).resolves.toBeUndefined();
    expect(tx.$executeRaw).toHaveBeenCalled();
    const insufficient = fixture(.787999);
    await expect(admitProjectResearch(insufficient.tx as never, { projectId: "p", projectRunId: "r" }, .528)).rejects.toThrow("PROJECT_RESEARCH_BUDGET_EXHAUSTED");
  });
  it("rejects mismatched ownership", async () => {
    const { tx } = fixture();
    await expect(admitProjectResearch(tx as never, { projectId: "another", projectRunId: "r" }, .528)).rejects.toThrow("PROJECT_RESEARCH_OWNER_INVALID");
  });
  it.each(["paused", "stopped", "completed"])("prevents new paid stages after %s", async (status) => {
    const { prisma } = fixture(1, status);
    await expect(assertProjectResearchStage(prisma as never, "r")).rejects.toThrow("PROJECT_RESEARCH_PAUSED_OR_STOPPED");
  });
  it("keeps unowned legacy research unchanged", async () => {
    const { prisma } = fixture();
    await assertProjectResearchStage(prisma as never, null);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
