import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { PlatformConveyorService } from "./platform-conveyor.service";
import { PlatformRegistrationMailboxLeaseRecoveryService } from "./platform-registration-mailbox-lease-recovery.service";

export type PlacementFulfillmentRecoverySnapshot = Readonly<{
  running: boolean;
  lastStartedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  consecutiveFailures: number;
  lastRecoveredCount: number;
  lastFailureCode: string | null;
}>;

@Injectable()
export class PlatformPlacementFulfillmentRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformPlacementFulfillmentRecoveryService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastStartedAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastFailureAt: string | null = null;
  private consecutiveFailures = 0;
  private lastRecoveredCount = 0;
  private lastFailureCode: string | null = null;

  constructor(
    private readonly fulfillments: PrismaPlacementFulfillmentRepository,
    private readonly conveyors: PlatformConveyorService,
    private readonly mailboxLeases: PlatformRegistrationMailboxLeaseRecoveryService,
  ) {}

  onModuleInit() {
    void this.recover();
    this.timer = setInterval(() => void this.recover(), 15_000);
    this.timer.unref();
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  snapshot(): PlacementFulfillmentRecoverySnapshot {
    return Object.freeze({
      running: this.running,
      lastStartedAt: this.lastStartedAt,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      consecutiveFailures: this.consecutiveFailures,
      lastRecoveredCount: this.lastRecoveredCount,
      lastFailureCode: this.lastFailureCode,
    });
  }

  private async recover() {
    if (this.running) return;
    this.running = true;
    this.lastStartedAt = new Date().toISOString();
    try {
      const [fulfillments, terminalizedAttempts, conveyors, mailboxLeases] = await Promise.all([
        this.fulfillments.recover(),
        this.conveyors.recoverStoppedNeverStartedAttempts(),
        this.conveyors.recoverDeliveries(),
        this.mailboxLeases.expireStale(),
      ]);
      const recovered = fulfillments + terminalizedAttempts + conveyors + mailboxLeases;
      this.lastRecoveredCount = recovered;
      this.lastSuccessAt = new Date().toISOString();
      this.consecutiveFailures = 0;
      if (recovered > 0) this.logger.log(`Recovered ${recovered} canonical execution work item(s)`);
    } catch (error) {
      this.lastFailureAt = new Date().toISOString();
      this.lastFailureCode = safeRecoveryFailureCode(error);
      this.consecutiveFailures += 1;
      this.logger.error(`Placement fulfillment recovery failed (${this.lastFailureCode})`);
    } finally {
      this.running = false;
    }
  }
}

function safeRecoveryFailureCode(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "RECOVERY_FAILED";
}
