import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerConfig } from "./config";
import { createAdapterFactoryQueueWorker } from "./adapter-factory-queue-worker";

const harness = vi.hoisted(() => ({ queueName: "", processor: undefined as undefined | ((job: { data: unknown }) => Promise<unknown>), options: undefined as undefined | Record<string, unknown>, process: vi.fn() }));
vi.mock("bullmq", () => ({ Worker: class { constructor(queueName: string, processor: (job: { data: unknown }) => Promise<unknown>, options: Record<string, unknown>) { harness.queueName = queueName; harness.processor = processor; harness.options = options; } } }));
vi.mock("./scenarios/adapter-factory-api-repository", () => ({ AdapterFactoryApiRepository: class { processHttpBatch = harness.process; } }));

describe("adapter factory queue worker", () => {
  beforeEach(() => { harness.queueName = ""; harness.processor = undefined; harness.options = undefined; vi.clearAllMocks(); });
  it("processes one opaque batch through the worker callback", async () => {
    harness.process.mockResolvedValue({ id: "batch-1", status: "completed" });
    createAdapterFactoryQueueWorker({ redisUrl: "redis://localhost:6379" } as WorkerConfig);
    await expect(harness.processor?.({ data: { batchId: "batch-1" } })).resolves.toMatchObject({ status: "completed" });
    expect(harness.queueName).toBe("adapter-factory-work");
    expect(harness.options).toMatchObject({ concurrency: 1 });
    expect(harness.process).toHaveBeenCalledWith("batch-1");
  });
  it("rejects extra queue data before the callback", async () => {
    createAdapterFactoryQueueWorker({ redisUrl: "redis://localhost:6379" } as WorkerConfig);
    await expect(harness.processor?.({ data: { batchId: "batch-1", domain: "secret.test" } })).rejects.toThrow("only opaque batchId");
    expect(harness.process).not.toHaveBeenCalled();
  });
  it("uses configured bounded research concurrency", () => {
    createAdapterFactoryQueueWorker({ redisUrl: "redis://localhost:6379", concurrency: 5 } as WorkerConfig);
    expect(harness.options).toMatchObject({ concurrency: 5 });
  });
});
