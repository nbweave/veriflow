import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { CrowdPlacementService } from "./crowd-placement.service";
import { CrowdDispatchService } from "./crowd-dispatch.service";

const DEFAULT_INTERVAL_MS = 10_000;

@Injectable()
export class CrowdApprovalMaintenanceService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly crowdPlacement: CrowdPlacementService,
    private readonly crowdDispatch: CrowdDispatchService
  ) {}

  onModuleInit() {
    const configured = Number(process.env.CROWD_APPROVAL_MAINTENANCE_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
    const intervalMs = Number.isFinite(configured) && configured >= 10_000 ? configured : DEFAULT_INTERVAL_MS;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const failures: string[] = [];
      const runStage = async <T>(stage: string, task: () => Promise<T>) => {
        try {
          return await task();
        } catch {
          failures.push(stage);
          return { failed: true, stage } as const;
        }
      };
      const approval = await runStage("approval", () => this.crowdPlacement.refreshApprovalValidity());
      const collection = await runStage("collection", () => this.crowdPlacement.processQueuedCollections(2));
      const vnextPreparation = await runStage("vnext_preparation", () => this.crowdDispatch.processVnextPreparationRecoveries(1));
      const vnextSettlement = await runStage("vnext_settlement", () => this.crowdDispatch.processVnextSettlements(10));
      const dispatch = await runStage("legacy_dispatch", async () => this.crowdDispatch.legacyDispatchRuntimeEnabled()
        ? this.crowdDispatch.processDispatchOutbox(1)
        : { processed: 0, delivered: 0, skipped: "legacy_queue_retired" });
      const reconciliation = await runStage("reconciliation", () => this.crowdDispatch.processReconciliations(1));
      const verification = await runStage("verification", () => this.crowdDispatch.processDueVerifications(2));
      return { approval, collection, vnextPreparation, vnextSettlement, dispatch, reconciliation, verification, failures };
    } finally {
      this.running = false;
    }
  }
}
