import { describe, expect, it, vi } from "vitest";
import { CrowdVnextDispatchService } from "./crowd-vnext-dispatch.service";

describe("CrowdVnextDispatchService", () => {
  it("prepares every approved snapshot before admitting one immutable VNext batch", async () => {
    const conveyors = {
      assertProjectLiveAdmissionReady: vi.fn(async () => ({})),
      submitProject: vi.fn()
        .mockResolvedValueOnce({ id: "conveyor-1" })
        .mockResolvedValueOnce({ id: "conveyor-2" }),
      admitPreparedProjectRun: vi.fn(async () => ({ replayed: false })),
      scheduleProjectRun: vi.fn(async () => 2),
    };
    const service = new CrowdVnextDispatchService({} as never, conveyors as never, {} as never, {} as never);
    const batch = { projectRun: { id: "run-1" } };
    const prepared = [preparedEntry("plan-1", "outbox-1", "one.example"), preparedEntry("plan-2", "outbox-2", "two.example")];
    const internals = service as unknown as {
      loadBatch: (id: string) => Promise<unknown>;
      admittedReplay: () => Promise<unknown>;
      prepareBatch: () => Promise<unknown>;
      claimVnextOwnership: () => Promise<void>;
      linkPreparedConveyor: () => Promise<void>;
      markBatchAdmitted: () => Promise<boolean>;
    };
    vi.spyOn(internals, "loadBatch").mockResolvedValue(batch);
    vi.spyOn(internals, "admittedReplay").mockResolvedValue(null);
    vi.spyOn(internals, "prepareBatch").mockResolvedValue(prepared);
    vi.spyOn(internals, "claimVnextOwnership").mockResolvedValue();
    vi.spyOn(internals, "linkPreparedConveyor").mockResolvedValue();
    vi.spyOn(internals, "markBatchAdmitted").mockResolvedValue(true);

    await expect(service.queuePlan("plan-1", "operator-1")).resolves.toMatchObject({
      projectRunId: "run-1",
      conveyorsCreated: 2,
      conveyorIds: ["conveyor-1", "conveyor-2"],
      delivery: { delivered: 2, owner: "vnext" },
    });
    expect(conveyors.submitProject).toHaveBeenNthCalledWith(1, expect.objectContaining({
      domains: ["one.example"],
      existingAccounts: [prepared[0]!.existingAccount],
      approvedPlacement: prepared[0]!.approvedPlacement,
      maxRegistrationSubmissions: 0,
      maxCaptchaSolves: 0,
    }), "crowd-vnext:outbox-1", "operator-1", { projectRunId: "run-1", slot: 0 }, prepared[0]!.costForecast);
    expect(conveyors.admitPreparedProjectRun).toHaveBeenCalledWith("run-1", ["conveyor-1", "conveyor-2"], "operator-1");
    expect(conveyors.scheduleProjectRun).toHaveBeenCalledWith("run-1");
  });

  it("does not admit a run while a sibling still needs an operator decision", async () => {
    const prisma = {
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({ id: "plan-1", projectRunId: "run-1" })),
        findMany: vi.fn(async () => [
          { id: "plan-1", projectRunId: "run-1", projectId: "project-1", status: "approved", site: { domain: "one.example" }, projectRun: { id: "run-1" } },
          { id: "plan-2", projectRunId: "run-1", projectId: "project-1", status: "awaiting_approval", site: { domain: "two.example" }, projectRun: { id: "run-1" } },
        ]),
      },
    };
    const conveyors = { assertProjectLiveAdmissionReady: vi.fn() };
    const service = new CrowdVnextDispatchService(prisma as never, conveyors as never, {} as never, {} as never);

    await expect(service.queuePlan("plan-1", "operator-1")).rejects.toMatchObject({
      response: expect.objectContaining({ code: "crowd_vnext_batch_decisions_incomplete", domains: ["two.example"] }),
    });
    expect(conveyors.assertProjectLiveAdmissionReady).not.toHaveBeenCalled();
  });

  it("records an admitted replay failure for durable preparation recovery", async () => {
    const service = new CrowdVnextDispatchService({} as never, {
      assertProjectLiveAdmissionReady: vi.fn(async () => ({})),
    } as never, {} as never, {} as never);
    const batch = { projectRun: { id: "run-1" } };
    const internals = service as unknown as {
      loadBatch: (id: string) => Promise<unknown>;
      admittedReplay: () => Promise<unknown>;
      recordPreparationFailure: (projectRunId: string, error: unknown) => Promise<void>;
    };
    vi.spyOn(internals, "loadBatch").mockResolvedValue(batch);
    const failure = new Error("schedule_interrupted");
    vi.spyOn(internals, "admittedReplay").mockRejectedValue(failure);
    const recordFailure = vi.spyOn(internals, "recordPreparationFailure").mockResolvedValue();

    await expect(service.queuePlan("plan-1", "operator-1")).rejects.toThrow("schedule_interrupted");
    expect(recordFailure).toHaveBeenCalledWith("run-1", failure);
  });

  it("projects canonical VERIFIED_PUBLIC evidence without a second site mutation or verifier", async () => {
    const tx = {
      crowdPlacementPlan: {
        findUnique: vi.fn(async () => ({ publicVerifiedAt: null, verificationAttempt: 0, planRunId: "plan-run-1" })),
        update: vi.fn(async () => ({})),
        findMany: vi.fn(async () => [{ status: "verified" }]),
      },
      crowdVerificationCheck: { create: vi.fn(async () => ({})) },
      crowdDispatchOutbox: { update: vi.fn(async () => ({})) },
      crowdPlanRun: { update: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async () => ({})) },
      $executeRaw: vi.fn(async () => 1),
    };
    const checkedAt = new Date("2026-08-24T12:00:00.000Z");
    const prisma = {
      crowdDispatchOutbox: { findMany: vi.fn(async () => [{
        id: "outbox-1",
        planId: "plan-1",
        state: "dispatching",
        plan: { targetLink: { url: "https://target.example/" } },
        placementConveyor: {
          projectRun: { executionAdmittedAt: new Date("2026-08-24T11:00:00.000Z") },
          attempts: [{
            id: "attempt-1",
            status: "TERMINAL",
            outcome: "VERIFIED_PUBLIC",
            verifiedPublic: true,
            placementEvidenceId: "evidence-1",
            placementEvidence: {
              id: "evidence-1",
              publicUrl: "https://forum.example/post/1",
              finalUrl: "https://forum.example/post/1",
              httpStatus: 200,
              publicLinkClass: "public_nofollow",
              checkedAt,
              verificationStatus: "verified",
              sourceLane: "VNEXT",
            },
          }],
        },
      }]) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    };
    const service = new CrowdVnextDispatchService(prisma as never, {} as never, {} as never, {} as never);

    await expect(service.processSettlements()).resolves.toEqual({ processed: 1, queued: 0, running: 0, verified: 1, terminal: 0, failed: 0 });
    expect(tx.crowdVerificationCheck.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      status: "public",
      permalink: "https://forum.example/post/1",
      reason: "canonical_vnext_verified_public",
      expectedLinkFound: true,
    }) });
    expect(tx.crowdDispatchOutbox.update).toHaveBeenCalledWith({ where: { id: "outbox-1" }, data: expect.objectContaining({ state: "dispatched" }) });
  });

  it("continues settling sibling domains after one projection fails", async () => {
    const candidates = ["one", "two"].map((suffix) => ({
      id: `outbox-${suffix}`,
      planId: `plan-${suffix}`,
      plan: { targetLink: { url: "https://target.example/" } },
      placementConveyor: {
        projectRun: { executionAdmittedAt: new Date() },
        attempts: [{
          id: `attempt-${suffix}`,
          status: "TERMINAL",
          outcome: "UNSUPPORTED",
          blockerCode: "site_blocked",
          verifiedPublic: false,
          placementEvidenceId: null,
          placementEvidence: null,
        }],
      },
    }));
    const service = new CrowdVnextDispatchService({
      crowdDispatchOutbox: { findMany: vi.fn(async () => candidates), updateMany: vi.fn(async () => ({ count: 1 })) }
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as { recordTerminalFailure: (...args: unknown[]) => Promise<void> };
    vi.spyOn(internals, "recordTerminalFailure").mockRejectedValueOnce(new Error("projection_failed")).mockResolvedValueOnce();

    await expect(service.processSettlements()).resolves.toEqual({
      processed: 2,
      queued: 0,
      running: 0,
      verified: 0,
      terminal: 1,
      failed: 1,
    });
    expect(internals.recordTerminalFailure).toHaveBeenCalledTimes(2);
  });

  it("retries an interrupted pre-admission batch with the original approving operator", async () => {
    const prisma = { crowdDispatchOutbox: { findMany: vi.fn(async () => [
      { planId: "plan-1", plan: { projectRunId: "run-1" }, approval: { operatorId: "operator-1" } },
      { planId: "plan-2", plan: { projectRunId: "run-1" }, approval: { operatorId: "operator-2" } },
    ]) } };
    const service = new CrowdVnextDispatchService(prisma as never, {} as never, {} as never, {} as never);
    const queuePlan = vi.spyOn(service, "queuePlan").mockResolvedValue({ projectRunId: "run-1" } as never);

    await expect(service.processPreparationRecoveries()).resolves.toEqual({ processed: 1, recovered: 1 });
    expect(queuePlan).toHaveBeenCalledWith("plan-1", "operator-1");
    expect(queuePlan).toHaveBeenCalledTimes(1);
    expect(prisma.crowdDispatchOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        vnextPreparationAttempts: { lt: 3 },
        plan: { projectRun: { executionOwner: "vnext", status: { in: ["queued", "running"] } } },
      }),
    }));
  });

  it("tracks preparation recovery separately from external mutation attempts", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({ status: "queued", executionOwner: "vnext", executionAdmittedAt: null })) },
      crowdDispatchOutbox: { updateMany, findMany: vi.fn(async () => [{ vnextPreparationAttempts: 1 }]) },
    };
    const service = new CrowdVnextDispatchService({
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as { recordPreparationFailure: (projectRunId: string, error: unknown) => Promise<void> };

    await internals.recordPreparationFailure("run-1", new Error("temporary_failure"));

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        vnextPreparationAttempts: { increment: 1 },
        blockedReasons: ["vnext_preparation_retryable"],
      }),
    }));
  });

  it("moves an unadmitted batch to manual review after bounded preparation recovery is exhausted", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({ status: "queued", executionOwner: "vnext", executionAdmittedAt: null })),
        update: vi.fn(async () => ({})),
      },
      crowdDispatchOutbox: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [{ vnextPreparationAttempts: 3 }]),
      },
      placementConveyor: { updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdPlacementPlan: { updateMany: vi.fn(async () => ({ count: 1 })) },
      crowdPlanRun: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { updateMany: vi.fn(async () => ({ count: 1 })) },
      auditEvent: { create: vi.fn(async () => ({})) },
    };
    const service = new CrowdVnextDispatchService({
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as { recordPreparationFailure: (projectRunId: string, error: unknown) => Promise<void> };

    await internals.recordPreparationFailure("run-1", new Error("temporary_failure"));

    expect(tx.placementConveyor.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectRunId: "run-1", status: "ADMISSION_PENDING" },
      data: expect.objectContaining({ status: "STOPPED" }),
    }));
    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "manual_review", executionReconciledAt: expect.any(Date) },
    });
    expect(tx.crowdPlacementPlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "manual_review", statusReason: "vnext_preparation_exhausted" },
    }));
  });

  it("waits for runtime recovery without terminalizing an admitted batch after bounded checks", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({ status: "queued", executionOwner: "vnext", executionAdmittedAt: new Date() })),
        update: vi.fn(),
      },
      crowdDispatchOutbox: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [{ vnextPreparationAttempts: 3 }]),
      },
      placementConveyor: { updateMany: vi.fn() },
      crowdPlacementPlan: { updateMany: vi.fn() },
      crowdPlanRun: { updateMany: vi.fn() },
      project: { updateMany: vi.fn() },
      auditEvent: { create: vi.fn(async () => ({})) },
    };
    const service = new CrowdVnextDispatchService({
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as { recordPreparationFailure: (projectRunId: string, error: unknown) => Promise<void> };

    await internals.recordPreparationFailure("run-1", new Error("CANONICAL_BROWSER_RUNTIME_NOT_READY:WORKER_DISABLED"));

    expect(tx.crowdDispatchOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { blockedReasons: ["vnext_runtime_not_ready"], availableAt: null },
    }));
    expect(tx.placementConveyor.updateMany).not.toHaveBeenCalled();
    expect(tx.projectRun.update).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "crowd.vnext.runtime_waiting" }) });
  });

  it("delegates an exhausted admitted batch to canonical delivery recovery without stopping it", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({ status: "queued", executionOwner: "vnext", executionAdmittedAt: new Date() })),
        update: vi.fn(),
      },
      crowdDispatchOutbox: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [{ vnextPreparationAttempts: 3 }]),
      },
      placementConveyor: { updateMany: vi.fn() },
      crowdPlacementPlan: { updateMany: vi.fn() },
      crowdPlanRun: { updateMany: vi.fn() },
      project: { updateMany: vi.fn() },
      auditEvent: { create: vi.fn(async () => ({})) },
    };
    const service = new CrowdVnextDispatchService({
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as { recordPreparationFailure: (projectRunId: string, error: unknown) => Promise<void> };

    await internals.recordPreparationFailure("run-1", new Error("queue_delivery_interrupted"));

    expect(tx.crowdDispatchOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { blockedReasons: ["vnext_canonical_recovery_pending"], availableAt: null },
    }));
    expect(tx.placementConveyor.updateMany).not.toHaveBeenCalled();
    expect(tx.projectRun.update).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "crowd.vnext.canonical_recovery_pending" }) });
  });

  it("does not revive projection or schedule work after the project was stopped", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({
        status: "stopped",
        executionOwner: "vnext",
        executionAdmittedAt: new Date(),
        project: { status: "stopped" },
      })) },
      crowdDispatchOutbox: { updateMany: vi.fn() },
      crowdPlacementPlan: { updateMany: vi.fn() },
      crowdPlanRun: { update: vi.fn() },
      auditEvent: { create: vi.fn() },
    };
    const service = new CrowdVnextDispatchService({
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as {
      markBatchAdmitted: (prepared: unknown[], conveyorIds: string[], actorId: string) => Promise<boolean>;
    };

    await expect(internals.markBatchAdmitted([preparedEntry("plan-1", "outbox-1", "one.example")], ["conveyor-1"], "operator-1"))
      .resolves.toBe(false);
    expect(tx.crowdDispatchOutbox.updateMany).not.toHaveBeenCalled();
    expect(tx.auditEvent.create).not.toHaveBeenCalled();
  });

  it("does not bind a prepared conveyor after the project was stopped", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({
        status: "stopped",
        executionOwner: "vnext",
        executionAdmittedAt: null,
        project: { status: "stopped" },
      })) },
      placementConveyor: { findUnique: vi.fn(async () => ({ projectRunId: "run-1", status: "STOPPED" })) },
      crowdDispatchOutbox: { findUnique: vi.fn(), update: vi.fn() },
    };
    const service = new CrowdVnextDispatchService({
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)),
    } as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as {
      linkPreparedConveyor: (prepared: unknown, conveyorId: string) => Promise<void>;
    };

    await expect(internals.linkPreparedConveyor(preparedEntry("plan-1", "outbox-1", "one.example"), "conveyor-1"))
      .rejects.toMatchObject({ response: expect.objectContaining({ code: "crowd_vnext_binding_not_executable" }) });
    expect(tx.crowdDispatchOutbox.update).not.toHaveBeenCalled();
  });
});

function preparedEntry(planId: string, outboxId: string, domain: string) {
  return {
    plan: { id: planId, projectId: "project-1", projectRunId: "run-1", planRunId: "plan-run-1", targetLinkId: `target-${planId}`, site: { domain } },
    outboxId,
    approvedPlacement: { approvalRef: `approval-${planId}` },
    routeFence: { requiredRoute: "KNOWN" },
    existingAccount: { domain, credentialId: `credential-${planId}` },
    costForecast: { status: "READY", minimumUsd: 0, expectedUsd: 0, safeMaximumUsd: 0, blockers: [], quotes: [] },
    budgetMaxUsd: .01,
  };
}
