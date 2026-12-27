export const PLACEMENT_CONVEYOR_WORK_QUEUE_NAME = "placement-conveyors";
export const PLACEMENT_CONVEYOR_WORK_QUEUE_JOB_NAME = "placement-conveyor";

export type PlacementConveyorWorkQueueData = Readonly<{
  conveyorId: string;
  attemptId: string;
}>;

export function parsePlacementConveyorWorkQueueData(input: unknown): PlacementConveyorWorkQueueData {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("placement conveyor queue data must be an object");
  }
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "attemptId" || keys[1] !== "conveyorId") {
    throw new Error("placement conveyor queue payload must contain only attemptId and conveyorId");
  }
  for (const key of ["conveyorId", "attemptId"] as const) {
    if (typeof value[key] !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value[key])) {
      throw new Error(`${key} must be opaque`);
    }
  }
  return input as PlacementConveyorWorkQueueData;
}
