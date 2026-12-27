import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerConfig } from "./config";
import { createPlacementConveyorQueueWorker } from "./placement-conveyor-queue-worker";

const harness = vi.hoisted(() => ({
  queueName: "",
  processor: undefined as undefined | ((job: { data: unknown }) => Promise<unknown>),
  options: undefined as undefined | Record<string, unknown>,
  processNext: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(queueName: string, processor: (job: { data: unknown }) => Promise<unknown>, options: Record<string, unknown>) {
      harness.queueName = queueName;
      harness.processor = processor;
      harness.options = options;
    }
  },
}));

vi.mock("./scenarios/platform-conveyor-api-repository", () => ({
  PlatformConveyorApiRepository: class {
    processNext = harness.processNext;
  },
}));

describe("placement conveyor queue worker", () => {
  beforeEach(() => {
    harness.queueName = "";
    harness.processor = undefined;
    harness.options = undefined;
    vi.clearAllMocks();
  });

  it("processes coordinator work on its dedicated serialized queue", async () => {
    harness.processNext.mockResolvedValue({ state: "COMPLETED", outcome: "VERIFIED_PUBLIC" });
    createPlacementConveyorQueueWorker({ redisUrl: "redis://localhost:6379" } as WorkerConfig);

    await expect(harness.processor?.({ data: { conveyorId: "conveyor-1", attemptId: "attempt-1" } }))
      .resolves.toMatchObject({ state: "COMPLETED" });
    expect(harness.queueName).toBe("placement-conveyors");
    expect(harness.options).toMatchObject({ concurrency: 1 });
    expect(harness.processNext).toHaveBeenCalledWith("conveyor-1", "attempt-1");
  });

  it("rejects malformed work before calling the API", async () => {
    createPlacementConveyorQueueWorker({ redisUrl: "redis://localhost:6379" } as WorkerConfig);

    await expect(harness.processor?.({ data: { conveyorId: "conveyor-1", attemptId: "attempt-1", kind: "placement_conveyor" } }))
      .rejects.toThrow("must contain only attemptId and conveyorId");
    expect(harness.processNext).not.toHaveBeenCalled();
  });

  it("uses configured bounded coordinator concurrency", () => {
    createPlacementConveyorQueueWorker({ redisUrl: "redis://localhost:6379", concurrency: 4 } as WorkerConfig);
    expect(harness.options).toMatchObject({ concurrency: 4 });
  });
});
