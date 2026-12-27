import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { QueueService } from "./common/queue.service";
import { WorkerRuntimeReadinessService } from "./common/worker-runtime-readiness.service";
import { PlatformPlacementFulfillmentRecoveryService } from "./platform/platform-placement-fulfillment-recovery.service";
import { PrismaService } from "./prisma/prisma.service";

@Controller("health")
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly recovery: PlatformPlacementFulfillmentRecoveryService,
    private readonly workerRuntime: WorkerRuntimeReadinessService,
  ) {}

  @Get()
  get() {
    return {
      status: "ok",
      service: "veriflow-api",
      timestamp: new Date().toISOString(),
      build: deploymentMetadata()
    };
  }

  @Get("ready")
  async ready() {
    try {
      const [, queues, preparedMutationIntents, workerRuntime, workerHeartbeat] = await Promise.all([
        this.prisma.$queryRaw(Prisma.sql`SELECT 1`),
        this.queues.getCanonicalQueueSnapshot(),
        this.prisma.placementMutationIntent.count({ where: { sourceLane: "VNEXT", status: "PREPARED" } }),
        this.workerRuntime.inspect(),
        this.workerRuntime.diagnostics(),
      ]);
      const recovery = this.recovery.snapshot();
      const recoveryStatus = recovery.lastSuccessAt === null ? "initializing" : recovery.consecutiveFailures >= 3 ? "degraded" : "ok";
      const workerStatus = !workerRuntime.apiBrowserExecutionEnabled ? "disabled" : workerRuntime.ready ? "ok" : "degraded";
      const status = recoveryStatus !== "ok" ? recoveryStatus : workerStatus === "degraded" ? "degraded" : "ok";
      return {
        status,
        service: "veriflow-api",
        timestamp: new Date().toISOString(),
        build: deploymentMetadata(),
        dependencies: { postgres: "ok", redis: "ok", recovery: recoveryStatus, fulfillmentWorker: workerStatus },
        queues,
        recovery: { status: recoveryStatus, ...recovery },
        worker: { status: workerStatus, livePlacementReady: workerRuntime.ready, runtime: workerRuntime, heartbeat: workerHeartbeat },
        mutationAuthority: { prepared: preparedMutationIntents },
      };
    } catch {
      throw new ServiceUnavailableException({ status: "unavailable", service: "veriflow-api", dependencies: { postgres: "unknown", redis: "unknown", recovery: "unknown" } });
    }
  }
}

export function deploymentMetadata(env: NodeJS.ProcessEnv = process.env) {
  return {
    commit: env.VERIFLOW_BUILD_SHA?.trim() || "unknown",
    builtAt: env.VERIFLOW_BUILD_TIME?.trim() || "unknown"
  };
}
