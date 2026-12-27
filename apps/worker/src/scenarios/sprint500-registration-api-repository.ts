import type { WorkerConfig } from "../config";
import type {
  Sprint500EmailPreflightAccountRecord,
  Sprint500EmailPreflightPersistInput,
  Sprint500EmailPreflightRepository
} from "./sprint500-email-imap-preflight";
import type {
  Sprint500RegistrationMapBackfillCandidateRecord,
  Sprint500RegistrationMapBackfillPersistInput,
  Sprint500RegistrationMapBackfillRepository,
  Sprint500ReadOnlyProxyLease
} from "./sprint500-registration-map-backfill";

export class Sprint500RegistrationApiRepository implements Sprint500RegistrationMapBackfillRepository, Sprint500EmailPreflightRepository {
  constructor(private readonly config: Pick<WorkerConfig, "apiBaseUrl" | "callbackToken">) {}

  fetchRegistrationMapBackfillCandidates(input: {
    limit: number;
    domains?: string[];
    includeTesting?: boolean;
    forceSelected?: boolean;
    retryTechnicalOnly?: boolean;
  }): Promise<Sprint500RegistrationMapBackfillCandidateRecord[]> {
    return this.request("/worker/sprint500/registration-map-backfill-candidates", {
      method: "POST",
      body: input
    });
  }

  markRegistrationMapBackfillBatchState(input: {
    candidateIds: string[];
    batchId?: string;
    status: "scanning" | "failed";
    reason?: string;
    failureKind?: "network" | "proxy" | "dns" | "timeout" | "tls" | "browser" | "access_blocked" | "site_unavailable";
  }): Promise<void> {
    return this.request("/worker/sprint500/registration-map-backfill-state", {
      method: "POST",
      body: input
    });
  }

  reserveActiveProxies(input: {
    limit: number;
    candidateCount: number;
    concurrency: number;
    purpose: "scan_fallback";
  }): Promise<Sprint500ReadOnlyProxyLease[]> {
    return this.request("/worker/sprint500/registration-proxies/reserve", {
      method: "POST",
      body: input
    });
  }

  persistRegistrationMapBackfillResult(input: Sprint500RegistrationMapBackfillPersistInput): Promise<void> {
    return this.request("/worker/sprint500/registration-map-backfill-results", {
      method: "POST",
      body: input
    });
  }

  fetchEmailPreflightCandidates(input: {
    limit: number;
    provider?: string;
  }): Promise<Sprint500EmailPreflightAccountRecord[]> {
    const query = new URLSearchParams({
      limit: String(input.limit),
      ...(input.provider ? { provider: input.provider } : {})
    });
    return this.request(`/worker/sprint500/email-preflight-candidates?${query.toString()}`);
  }

  persistEmailPreflightResult(input: Sprint500EmailPreflightPersistInput): Promise<void> {
    return this.request("/worker/sprint500/email-preflight-results", {
      method: "POST",
      body: input
    });
  }

  private async request<T = void>(
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number } = {}
  ): Promise<T> {
    const response = await fetch(`${this.config.apiBaseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-worker-token": this.config.callbackToken
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {})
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
