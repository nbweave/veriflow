import { Worker } from "bullmq";
import {
  PLACEMENT_CONVEYOR_WORK_QUEUE_NAME,
  parsePlacementConveyorWorkQueueData,
  type PlacementConveyorWorkQueueData,
} from "@veriflow/shared";
import { parseRedisUrl, type WorkerConfig } from "./config";
import { PlatformConveyorApiRepository } from "./scenarios/platform-conveyor-api-repository";

export function createPlacementConveyorQueueWorker(config: WorkerConfig) {
  const repository = new PlatformConveyorApiRepository(config);
  return new Worker<PlacementConveyorWorkQueueData>(
    PLACEMENT_CONVEYOR_WORK_QUEUE_NAME,
    async (job) => {
      const data = parsePlacementConveyorWorkQueueData(job.data);
      const result = await repository.processNext(data.conveyorId, data.attemptId);
      console.log(JSON.stringify({
        placementConveyorId: data.conveyorId,
        attemptId: data.attemptId,
        state: result.state,
        outcome: result.outcome ?? null,
        blockerCode: result.blockerCode ?? null,
      }));
      return result;
    },
    { connection: parseRedisUrl(config.redisUrl), concurrency: Math.max(1, Math.min(config.concurrency || 1, 10)) },
  );
}
