import { BrowserPool } from "./browser-pool";
import { loadConfig } from "./config";
import { createSprint500BatchQueueWorker } from "./scenarios/sprint500-batch-queue-worker";
import { canonicalQueueWorkersReady, WorkerFulfillmentProgress, WorkerHeartbeat } from "./worker-health";
import { createPlacementFulfillmentQueueWorker } from "./placement-fulfillment-queue-worker";
import { createPlacementConveyorQueueWorker } from "./placement-conveyor-queue-worker";
import { createAdapterFactoryQueueWorker } from "./adapter-factory-queue-worker";

async function main() {
  const config = loadConfig();
  const browserPool = config.browserExecutionEnabled === true
    ? new BrowserPool(config.browserPool)
    : undefined;
  const sprint500BatchWorker = createSprint500BatchQueueWorker(config);
  const placementConveyorWorker = createPlacementConveyorQueueWorker(config);
  const adapterFactoryWorker = createAdapterFactoryQueueWorker(config);
  const fulfillmentProgress = new WorkerFulfillmentProgress();
  const placementFulfillmentWorker = createPlacementFulfillmentQueueWorker(config, browserPool, fulfillmentProgress);

  sprint500BatchWorker.on("completed", (job) => {
    console.log(`Sprint500 batch job ${job.id} completed`);
  });

  sprint500BatchWorker.on("failed", (job, error) => {
    console.error(`Sprint500 batch job ${job?.id ?? "unknown"} failed`, error);
  });

  sprint500BatchWorker.on("error", (error) => {
    console.error("Sprint500 batch queue error", error);
  });

  placementConveyorWorker.on("completed", (job) => console.log(`Placement conveyor ${job.id} completed`));
  placementConveyorWorker.on("failed", (job, error) => console.error(`Placement conveyor ${job?.id ?? "unknown"} failed`, error));
  placementConveyorWorker.on("error", (error) => console.error("Placement conveyor queue error", error));

  adapterFactoryWorker.on("completed", (job) => console.log(`Adapter factory batch ${job.id} completed`));
  adapterFactoryWorker.on("failed", (job, error) => console.error(`Adapter factory batch ${job?.id ?? "unknown"} failed`, error));
  adapterFactoryWorker.on("error", (error) => console.error("Adapter factory queue error", error));

  placementFulfillmentWorker.on("completed", (job) => console.log(`Placement fulfillment ${job.id} completed`));
  placementFulfillmentWorker.on("failed", (job, error) => console.error(`Placement fulfillment ${job?.id ?? "unknown"} failed`, error));
  placementFulfillmentWorker.on("error", (error) => console.error("Placement fulfillment queue error", error));

  await Promise.all([
    sprint500BatchWorker.waitUntilReady(),
    placementConveyorWorker.waitUntilReady(),
    adapterFactoryWorker.waitUntilReady(),
    ...(config.browserExecutionEnabled ? [placementFulfillmentWorker.waitUntilReady()] : []),
  ]);
  const heartbeat = new WorkerHeartbeat({
    file: config.heartbeatFile,
    intervalMs: config.heartbeatIntervalMs,
    isReady: () => canonicalQueueWorkersReady({
      sprint500: sprint500BatchWorker,
      conveyor: placementConveyorWorker,
      adapterFactory: adapterFactoryWorker,
      fulfillment: placementFulfillmentWorker,
      browserExecutionEnabled: config.browserExecutionEnabled === true,
      processing: fulfillmentProgress.snapshot(),
    }),
    runtime: () => ({
      browserExecutionEnabled: config.browserExecutionEnabled === true,
      registrationMutationEnabled: config.registrationMutationEnabled === true,
      placementMutationEnabled: config.placementMutationEnabled === true,
      fulfillmentConsumerRunning: config.browserExecutionEnabled === true && placementFulfillmentWorker.isRunning(),
    }),
    processing: () => fulfillmentProgress.snapshot(),
  });
  heartbeat.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`VeriFlow worker draining after ${signal}`);
    await heartbeat.stop();
    try {
      await Promise.all([sprint500BatchWorker.close(), placementConveyorWorker.close(), adapterFactoryWorker.close(), placementFulfillmentWorker.close()]);
    } finally {
      await browserPool?.close();
    }
    process.exit(0);
  };

  const requestShutdown = (signal: string) => {
    void shutdown(signal).catch((error) => {
      console.error("Worker graceful shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", () => requestShutdown("SIGINT"));
  process.once("SIGTERM", () => requestShutdown("SIGTERM"));

  console.log(
    `VeriFlow worker started with concurrency=${config.concurrency} browser_pool=${browserPool ? `${browserPool.options.maxBrowsers}x${browserPool.options.maxContextsPerBrowser}` : "disabled"} build=${process.env.VERIFLOW_BUILD_SHA?.trim() || "unknown"}`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
