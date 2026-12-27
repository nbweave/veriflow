import type { WorkerConfig } from "../config";

export class PlatformConveyorApiRepository {
  constructor(private readonly config: Pick<WorkerConfig, "apiBaseUrl" | "callbackToken">) {}

  async processNext(conveyorId: string, attemptId: string) {
    const response = await fetch(`${this.config.apiBaseUrl}/worker/placement-conveyors/${encodeURIComponent(conveyorId)}/process-next`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-token": this.config.callbackToken },
      body: JSON.stringify({ attemptId }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`API ${response.status} placement conveyor process failed`);
    return response.json() as Promise<{ conveyorId: string; attemptId: string; state: string; outcome?: string | null; blockerCode?: string | null }>;
  }
}
