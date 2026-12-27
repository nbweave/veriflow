import type { WorkerConfig } from "../config";
import type {
  Sprint500PlacementOpportunityCandidateRecord,
  Sprint500PlacementOpportunityPersistInput,
  Sprint500PlacementOpportunityRepository,
  Sprint500PlacementOpportunityProxyLease
} from "./sprint500-placement-opportunity-scan";

export class Sprint500PlacementApiRepository implements Sprint500PlacementOpportunityRepository {
  constructor(private readonly config: Pick<WorkerConfig, "apiBaseUrl" | "callbackToken">) {}

  reserveActiveProxies(input: {
    limit: number;
    candidateCount: number;
    concurrency: number;
    purpose: "placement_scan";
  }): Promise<Sprint500PlacementOpportunityProxyLease[]> {
    return this.request("/worker/sprint500/placement-proxies/reserve", {
      method: "POST",
      body: input
    });
  }

  fetchPlacementOpportunityCandidates(input: {
    limit: number;
    domains?: string[];
    forceSelected?: boolean;
  }): Promise<Sprint500PlacementOpportunityCandidateRecord[]> {
    return this.request("/worker/sprint500/placement-opportunity-candidates", {
      method: "POST",
      body: input
    });
  }

  markPlacementOpportunityBatchState(input: {
    candidateIds: string[];
    batchId?: string;
    status: "scanning" | "failed";
    reason?: string;
    failureKind?: string;
  }): Promise<void> {
    return this.request("/worker/sprint500/placement-opportunity-state", {
      method: "POST",
      body: input
    });
  }

  persistPlacementOpportunityResult(input: Sprint500PlacementOpportunityPersistInput): Promise<void> {
    return this.request("/worker/sprint500/placement-opportunity-results", {
      method: "POST",
      body: input
    });
  }

  private async request<T = void>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
    const response = await fetch(`${this.config.apiBaseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-worker-token": this.config.callbackToken
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`API ${response.status} ${path}: ${text}`);
    }

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}
