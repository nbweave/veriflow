import { Worker } from "bullmq";
import { SPRINT500_BATCH_QUEUE_NAME, type Sprint500BatchQueueData } from "@veriflow/shared";
import { parseRedisUrl, type WorkerConfig } from "../config";
import { Sprint500PlacementApiRepository } from "./sprint500-placement-api-repository";
import { runSprint500PlacementOpportunityScan } from "./sprint500-placement-opportunity-scan";
import { Sprint500RegistrationApiRepository } from "./sprint500-registration-api-repository";
import { runSprint500RegistrationMapBackfill } from "./sprint500-registration-map-backfill";
import { PlatformConveyorApiRepository } from "./platform-conveyor-api-repository";

export function createSprint500BatchQueueWorker(config: WorkerConfig) {
  const registrationRepository = new Sprint500RegistrationApiRepository(config);
  const placementRepository = new Sprint500PlacementApiRepository(config);
  const conveyorRepository = new PlatformConveyorApiRepository(config);

  return new Worker<Sprint500BatchQueueData>(
    SPRINT500_BATCH_QUEUE_NAME,
    async (queueJob) => {
      const data = queueJob.data;
      assertSprint500BatchKindSupported(data.kind);
      if (data.kind === "placement_conveyor") {
        const result = await conveyorRepository.processNext(data.conveyorId, data.attemptId);
        console.log(JSON.stringify({ placementConveyorId: data.conveyorId, attemptId: data.attemptId, state: result.state, outcome: result.outcome ?? null, blockerCode: result.blockerCode ?? null }));
        return result;
      }
      if (data.kind === "scan") {
        const result = await runSprint500RegistrationMapBackfill(registrationRepository, {
          batchId: String(queueJob.id ?? ""),
          batchSize: data.batchSize,
          concurrency: data.concurrency,
          proxyLimit: data.proxyLimit,
          includeTesting: true,
          domains: data.domains,
          forceSelected: data.forceSelected,
          retryTechnicalOnly: data.retryTechnicalOnly,
          headless: envBool("SPRINT500_HEADLESS", true),
          navigationTimeoutMs: envInt("SPRINT500_SCAN_NAVIGATION_TIMEOUT_MS", envInt("SPRINT500_NAVIGATION_TIMEOUT_MS", 25_000)),
          settleMs: envInt("SPRINT500_SCAN_SETTLE_MS", 750),
          maxRoutes: envInt("SPRINT500_SCAN_MAX_ROUTES", 12),
          proxyMaxRoutes: envInt("SPRINT500_SCAN_PROXY_MAX_ROUTES", 2),
          proxyFallbackLimit: envInt("SPRINT500_SCAN_PROXY_FALLBACK_LIMIT", 20),
          onProgress: (progress) => queueJob.updateProgress(progress)
        });
        console.log(JSON.stringify({ sprint500BatchId: queueJob.id, kind: data.kind, stats: result.stats }));
        return {
          candidateCount: result.candidateCount,
          proxyCount: result.proxyCount,
          stats: result.stats,
          totalDurationMs: result.stats.totalDurationMs
        };
      }

      if (data.kind === "placement_scan") {
        const result = await runSprint500PlacementOpportunityScan(placementRepository, {
          batchId: String(queueJob.id ?? ""),
          batchSize: data.batchSize,
          concurrency: data.concurrency,
          proxyLimit: data.proxyLimit,
          domains: data.domains,
          forceSelected: data.forceSelected,
          headless: envBool("SPRINT500_HEADLESS", true),
          navigationTimeoutMs: envInt(
            "SPRINT500_PLACEMENT_SCAN_NAVIGATION_TIMEOUT_MS",
            envInt("SPRINT500_NAVIGATION_TIMEOUT_MS", 25_000)
          ),
          settleMs: envInt("SPRINT500_PLACEMENT_SCAN_SETTLE_MS", 500),
          maxRoutes: envInt("SPRINT500_PLACEMENT_SCAN_MAX_ROUTES", 12),
          proxyMaxRoutes: envInt("SPRINT500_PLACEMENT_SCAN_PROXY_MAX_ROUTES", 2),
          proxyFallbackLimit: envInt("SPRINT500_PLACEMENT_SCAN_PROXY_FALLBACK_LIMIT", 20),
          onProgress: (progress) => queueJob.updateProgress(progress)
        });
        console.log(JSON.stringify({ sprint500BatchId: queueJob.id, kind: data.kind, stats: result.stats }));
        return {
          candidateCount: result.candidateCount,
          proxyCount: result.proxyCount,
          stats: result.stats,
          totalDurationMs: result.stats.totalDurationMs
        };
      }

      throw new Error(`SPRINT500_BATCH_KIND_UNSUPPORTED:${data.kind}`);
    },
    {
      connection: parseRedisUrl(config.redisUrl),
      concurrency: envInt("SPRINT500_BATCH_QUEUE_CONCURRENCY", 1)
    }
  );
}

export function assertSprint500BatchKindSupported(kind: Sprint500BatchQueueData["kind"]) {
  if (kind === "registration" || kind === "placement") {
    throw new Error(`SPRINT500_MUTATION_KIND_RETIRED:${kind}`);
  }
}

function envInt(name: string, fallback: number) {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function envBool(name: string, fallback: boolean) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}
