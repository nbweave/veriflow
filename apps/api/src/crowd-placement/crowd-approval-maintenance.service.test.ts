import { describe, expect, it, vi } from "vitest";
import { CrowdApprovalMaintenanceService } from "./crowd-approval-maintenance.service";

describe("CrowdApprovalMaintenanceService", () => {
  it("keeps reconciliation active while the retired legacy dispatch queue is disabled", async () => {
    const crowdPlacement = {
      refreshApprovalValidity: vi.fn(async () => ({ revoked: 0 })),
      processQueuedCollections: vi.fn(async () => ({ processed: 0 })),
    };
    const crowdDispatch = {
      processVnextPreparationRecoveries: vi.fn(async () => ({ processed: 0, recovered: 0 })),
      processVnextSettlements: vi.fn(async () => ({ processed: 0 })),
      legacyDispatchRuntimeEnabled: vi.fn(() => false),
      processDispatchOutbox: vi.fn(),
      processReconciliations: vi.fn(async () => ({ processed: 1, queued: 1 })),
      processDueVerifications: vi.fn(async () => ({ processed: 0 })),
    };
    const service = new CrowdApprovalMaintenanceService(crowdPlacement as never, crowdDispatch as never);

    await expect(service.tick()).resolves.toMatchObject({
      dispatch: { processed: 0, delivered: 0, skipped: "legacy_queue_retired" },
      reconciliation: { processed: 1, queued: 1 },
    });
    expect(crowdDispatch.processDispatchOutbox).not.toHaveBeenCalled();
    expect(crowdDispatch.processReconciliations).toHaveBeenCalledWith(1);
  });

  it("continues VNext settlement and recovery when another maintenance stage fails", async () => {
    const crowdPlacement = {
      refreshApprovalValidity: vi.fn(async () => { throw new Error("approval_database_timeout"); }),
      processQueuedCollections: vi.fn(async () => ({ processed: 0 })),
    };
    const crowdDispatch = {
      processVnextPreparationRecoveries: vi.fn(async () => ({ processed: 1, recovered: 1 })),
      processVnextSettlements: vi.fn(async () => ({ processed: 2, verified: 1 })),
      legacyDispatchRuntimeEnabled: vi.fn(() => false),
      processDispatchOutbox: vi.fn(),
      processReconciliations: vi.fn(async () => ({ processed: 0 })),
      processDueVerifications: vi.fn(async () => ({ processed: 0 })),
    };
    const service = new CrowdApprovalMaintenanceService(crowdPlacement as never, crowdDispatch as never);

    await expect(service.tick()).resolves.toMatchObject({
      approval: { failed: true, stage: "approval" },
      vnextPreparation: { processed: 1, recovered: 1 },
      vnextSettlement: { processed: 2, verified: 1 },
      failures: ["approval"],
    });
    expect(crowdDispatch.processVnextPreparationRecoveries).toHaveBeenCalled();
    expect(crowdDispatch.processVnextSettlements).toHaveBeenCalled();
  });
});
