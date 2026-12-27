export const ADAPTER_FACTORY_WORK_QUEUE_NAME = "adapter-factory-work";
export const ADAPTER_FACTORY_WORK_QUEUE_JOB_NAME = "adapter-factory-http-batch";

export type AdapterFactoryWorkQueueData = Readonly<{ batchId: string }>;

export function parseAdapterFactoryWorkQueueData(input: unknown): AdapterFactoryWorkQueueData {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("adapter factory queue data must be an object");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).length !== 1 || typeof value.batchId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/u.test(value.batchId)) {
    throw new Error("adapter factory queue payload must contain only opaque batchId");
  }
  return { batchId: value.batchId };
}
