import type { WorkerConfig } from "../config";

export class AdapterFactoryApiRepository {
  constructor(private readonly config: Pick<WorkerConfig, "apiBaseUrl" | "callbackToken">) {}

  async processHttpBatch(batchId: string) {
    const response = await fetch(`${this.config.apiBaseUrl}/worker/adapter-factory/http-batches/${encodeURIComponent(batchId)}/process`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-token": this.config.callbackToken },
      body: "{}",
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!response.ok) throw new Error(`API ${response.status} adapter factory batch processing failed`);
    return response.json() as Promise<{ id: string; status: string }>;
  }
}
