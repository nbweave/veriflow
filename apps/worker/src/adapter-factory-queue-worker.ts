import { Worker } from "bullmq";
import { ADAPTER_FACTORY_WORK_QUEUE_NAME, parseAdapterFactoryWorkQueueData, type AdapterFactoryWorkQueueData } from "@veriflow/shared";
import { parseRedisUrl, type WorkerConfig } from "./config";
import { AdapterFactoryApiRepository } from "./scenarios/adapter-factory-api-repository";

export function createAdapterFactoryQueueWorker(config: WorkerConfig) {
  const repository = new AdapterFactoryApiRepository(config);
  return new Worker<AdapterFactoryWorkQueueData>(
    ADAPTER_FACTORY_WORK_QUEUE_NAME,
    async (job) => repository.processHttpBatch(parseAdapterFactoryWorkQueueData(job.data).batchId),
    { connection: parseRedisUrl(config.redisUrl), concurrency: Math.max(1, Math.min(config.concurrency || 1, 10)) },
  );
}
