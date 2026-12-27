import { describe, expect, it, vi } from "vitest";
import type { Sprint500PlacementOpportunityProxyLease } from "./sprint500-placement-opportunity-scan";
import type { Sprint500RegistrationProxy } from "./sprint500-registration-executor";
import {
  buildPlacementOpportunityCandidateUrls,
  buildReadOnlyPlacementObserverScript,
  placementOpportunityOutcome,
  rankPlacementOpportunities,
  runSprint500PlacementOpportunityScan,
  type Sprint500PlacementOpportunity,
  type Sprint500PlacementOpportunityCandidateRecord,
  type Sprint500PlacementOpportunityPersistInput,
  type Sprint500PlacementOpportunityRepository,
  type Sprint500PlacementOpportunityResult
} from "./sprint500-placement-opportunity-scan";

describe("Sprint 500 placement opportunity scan", () => {
  it("builds bounded placement routes and a browser script that only observes the DOM", () => {
    const urls = buildPlacementOpportunityCandidateUrls({ url: "https://directory.example/" });

    expect(urls).toContain("https://directory.example/submit");
    expect(urls).toContain("https://directory.example/settings/profile");
    expect(urls).toContain("https://directory.example/new-topic");
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.length).toBeLessThanOrEqual(13);

    const script = buildReadOnlyPlacementObserverScript();
    expect(script).toContain("document.forms");
    expect(script).toContain("const __name = (target) => target");
    expect(script).not.toContain(".submit()");
    expect(script).not.toContain(".click()");
  });

  it("ranks a high-confidence direct submission above weaker profile candidates", () => {
    const ranked = rankPlacementOpportunities([
      opportunity("profile_url", "account_required", 72, "medium"),
      opportunity("direct_submission", "anonymous", 113, "high")
    ]);

    expect(ranked[0]).toMatchObject({
      type: "direct_submission",
      access: "anonymous",
      confidence: "high"
    });
    expect(placementOpportunityOutcome(ranked[0]!)).toBe("ready_direct");
    expect(placementOpportunityOutcome(opportunity("directory_listing", "anonymous", 88, "medium")))
      .toBe("candidate_found");
    expect(placementOpportunityOutcome(opportunity("profile_url", "account_required", 72, "medium")))
      .toBe("account_required");
  });

  it("scans direct first, uses a bounded proxy fallback, and persists isolated outcomes", async () => {
    const candidates = [
      candidate("candidate-1", "direct.example"),
      candidate("candidate-2", "account.example"),
      candidate("candidate-3", "none.example")
    ];
    const proxies = [proxyLease("proxy-1")];
    const persisted: Sprint500PlacementOpportunityPersistInput[] = [];
    const repository: Sprint500PlacementOpportunityRepository = {
      fetchPlacementOpportunityCandidates: vi.fn(async () => candidates),
      reserveActiveProxies: vi.fn(async () => proxies),
      markPlacementOpportunityBatchState: vi.fn(async () => undefined),
      persistPlacementOpportunityResult: vi.fn(async (input) => {
        persisted.push(input);
      })
    };
    const observe = vi.fn(async (
      current: Sprint500PlacementOpportunityCandidateRecord,
      proxy: Sprint500RegistrationProxy | null
    ): Promise<Sprint500PlacementOpportunityResult> => {
      if (current.domain === "direct.example") {
        return detected(current.domain, "ready_direct", opportunity("direct_submission", "anonymous", 113, "high"));
      }
      if (current.domain === "account.example" && !proxy) {
        return failed(current.domain, "http_status_403", "access_blocked");
      }
      if (current.domain === "account.example") {
        return detected(current.domain, "account_required", opportunity("profile_url", "account_required", 72, "medium"));
      }
      return {
        status: "deferred",
        outcome: "no_placement_surface",
        reason: "no_placement_surface",
        bestOpportunity: null,
        opportunities: [],
        currentUrl: `https://${current.domain}/`,
        durationMs: 4,
        retryable: false,
        attemptedUrls: [`https://${current.domain}/`]
      };
    });

    const result = await runSprint500PlacementOpportunityScan(repository, {
      batchId: "placement-scan-1",
      batchSize: 3,
      concurrency: 2,
      proxyLimit: 1,
      proxyFallbackLimit: 1,
      observe
    });

    expect(repository.fetchPlacementOpportunityCandidates).toHaveBeenCalledWith({
      limit: 3,
      domains: undefined,
      forceSelected: undefined
    });
    expect(repository.markPlacementOpportunityBatchState).toHaveBeenCalledWith({
      candidateIds: ["candidate-1", "candidate-2", "candidate-3"],
      batchId: "placement-scan-1",
      status: "scanning"
    });
    expect(observe).toHaveBeenCalledTimes(4);
    expect(observe.mock.calls.filter((call) => call[1] !== null)).toHaveLength(1);
    expect(persisted).toHaveLength(3);
    expect(persisted.find((item) => item.candidate.domain === "direct.example")).toMatchObject({
      result: { status: "detected", outcome: "ready_direct", batchId: "placement-scan-1" },
      proxyDisposition: "release"
    });
    expect(persisted.find((item) => item.candidate.domain === "account.example")).toMatchObject({
      result: {
        status: "detected",
        outcome: "account_required",
        scanNetwork: { path: "proxy_fallback", proxyFallbackReason: "access_blocked" }
      },
      proxyDisposition: "release"
    });
    expect(result.stats).toMatchObject({
      total: 3,
      processed: 3,
      opportunitiesFound: 2,
      withCaptcha: 0,
      readyDirect: 1,
      accountRequired: 1,
      noSurface: 1,
      failed: 0,
      directAttempts: 3,
      proxyFallbackAttempts: 1,
      proxyRouteAttempts: 1
    });
  });
});

function candidate(id: string, domain: string): Sprint500PlacementOpportunityCandidateRecord {
  return { id, siteId: `site-${id}`, domain, url: `https://${domain}/` };
}

function proxyLease(id: string): Sprint500PlacementOpportunityProxyLease {
  return {
    id,
    proxyEndpointId: id,
    leaseId: `lease-${id}`,
    networkFailureCount: 0,
    proxy: { server: `http://${id}.example:8080` }
  };
}

function opportunity(
  type: Sprint500PlacementOpportunity["type"],
  access: Sprint500PlacementOpportunity["access"],
  score: number,
  confidence: Sprint500PlacementOpportunity["confidence"]
): Sprint500PlacementOpportunity {
  return {
    type,
    access,
    entryUrl: "https://example.test/place",
    formSelector: "form#place",
    urlSelector: "input[name='url']",
    textSelector: "textarea[name='description']",
    titleSelector: null,
    submitSelector: "button[type='submit']",
    confidence,
    score,
    captchaDetected: false,
    evidence: ["test"]
  };
}

function detected(
  domain: string,
  outcome: "ready_direct" | "account_required" | "candidate_found",
  bestOpportunity: Sprint500PlacementOpportunity
): Sprint500PlacementOpportunityResult {
  return {
    status: "detected",
    outcome,
    reason: outcome,
    bestOpportunity,
    opportunities: [bestOpportunity],
    currentUrl: `https://${domain}/place`,
    durationMs: 5,
    retryable: false,
    attemptedUrls: [`https://${domain}/place`]
  };
}

function failed(
  domain: string,
  reason: string,
  failureKind: "access_blocked"
): Sprint500PlacementOpportunityResult {
  return {
    status: "failed",
    outcome: "access_blocked",
    reason,
    bestOpportunity: null,
    opportunities: [],
    currentUrl: `https://${domain}/`,
    durationMs: 3,
    failureKind,
    retryable: true,
    attemptedUrls: [`https://${domain}/`]
  };
}
