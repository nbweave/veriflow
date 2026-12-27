import { describe, expect, it, vi } from "vitest";
import {
  buildRegistrationScanCandidateUrls,
  buildReadOnlyRegistrationObserverScript,
  classifyTechnicalScanFailure,
  httpFallbackForHttpsTransportFailure,
  isInterruptedBySiteNavigation,
  isReadOnlyScanNoise,
  proxyFallbackReason,
  runSprint500RegistrationMapBackfill,
  type Sprint500RegistrationMapBackfillCandidateRecord,
  type Sprint500RegistrationMapBackfillCandidateResult,
  type Sprint500RegistrationMapBackfillPersistInput,
  type Sprint500RegistrationMapBackfillRepository,
  type Sprint500ReadOnlyProxyLease
} from "./sprint500-registration-map-backfill";
import type { Sprint500RegistrationMap, Sprint500RegistrationProxy } from "./sprint500-registration-executor";

describe("Sprint 500 registration map backfill", () => {
  it("wraps the browser observer with a local esbuild __name helper for tsx runtime", () => {
    const script = buildReadOnlyRegistrationObserverScript();

    expect(script).toContain("const __name = (target) => target");
    expect(script).toContain("document.body");
    expect(script).toContain("eval(");
  });

  it("builds a bounded deep-search route list and classifies retryable technical failures", () => {
    const urls = buildRegistrationScanCandidateUrls({
      url: "https://community.example/",
      registrationUrl: "https://community.example/account/start"
    });

    expect(urls).toContain("https://community.example/account/start");
    expect(urls).toContain("https://community.example/register");
    expect(urls).toContain("https://community.example/signup");
    expect(new Set(urls).size).toBe(urls.length);
    const upgradedUrls = buildRegistrationScanCandidateUrls({
      url: "http://legacy.example/path",
      registrationUrl: "http://legacy.example/join"
    });
    expect(upgradedUrls).toContain("https://legacy.example/join");
    expect(upgradedUrls.indexOf("https://legacy.example/join")).toBeLessThan(upgradedUrls.indexOf("http://legacy.example/register"));
    expect(classifyTechnicalScanFailure("net::ERR_TUNNEL_CONNECTION_FAILED")).toBe("proxy");
    expect(classifyTechnicalScanFailure("page.goto: Timeout 15000ms exceeded")).toBe("timeout");
    expect(classifyTechnicalScanFailure("net::ERR_NAME_NOT_RESOLVED")).toBe("dns");
    expect(classifyTechnicalScanFailure("http_status_403")).toBe("access_blocked");
    expect(classifyTechnicalScanFailure("HTTP 429 Too Many Requests")).toBe("access_blocked");
    expect(classifyTechnicalScanFailure("http_status_503")).toBe("site_unavailable");
    expect(httpFallbackForHttpsTransportFailure("https://community.example/register", "tls"))
      .toBe("http://community.example/register");
    expect(httpFallbackForHttpsTransportFailure("https://community.example/register", "network"))
      .toBe("http://community.example/register");
    expect(httpFallbackForHttpsTransportFailure("https://community.example/register", "timeout"))
      .toBeNull();
    expect(isInterruptedBySiteNavigation(
      'page.goto: Navigation to "https://community.example/signup" is interrupted by another navigation to "https://community.example/register"'
    )).toBe(true);
    expect(isInterruptedBySiteNavigation("page.goto: Timeout 15000ms exceeded")).toBe(false);
    expect(isReadOnlyScanNoise("https://www.googletagmanager.com/gtm.js", "script")).toBe(true);
    expect(isReadOnlyScanNoise("https://community.example/register.css", "stylesheet")).toBe(false);
  });

  it("scans candidates read-only, persists detected/deferred/failed outcomes, and releases proxy leases", async () => {
    const repo = repositoryFixture({
      candidates: [candidate("candidate-1", "one.example"), candidate("candidate-2", "two.example"), candidate("candidate-3", "three.example")],
      proxies: [proxyLease("proxy-1"), proxyLease("proxy-2")]
    });
    const onProgress = vi.fn();
    const observe = vi.fn(async (
      candidateRecord: Sprint500RegistrationMapBackfillCandidateRecord,
      proxy: Sprint500RegistrationProxy | null,
      _options: { maxRoutes: number }
    ): Promise<Sprint500RegistrationMapBackfillCandidateResult> => {
      if (candidateRecord.domain === "one.example") {
        return detected(candidateRecord.domain);
      }
      if (candidateRecord.domain === "two.example") {
        if (!proxy) {
          return {
            status: "failed",
            reason: "http_status_403",
            currentUrl: `https://${candidateRecord.domain}/register`,
            durationMs: 4,
            blockers: [],
            observation: null,
            failureKind: "access_blocked",
            retryable: true,
            attemptedUrls: [`https://${candidateRecord.domain}/register`]
          };
        }
        return {
          status: "deferred",
          reason: "blocked_by_spam_filter",
          currentUrl: `https://${candidateRecord.domain}/register`,
          durationMs: 7,
          blockers: [{ type: "bot_wall", message: "blocked_by_spam_filter" }],
          observation: null,
          attemptedUrls: [`https://${candidateRecord.domain}/register`]
        };
      }
      if (!proxy) {
        return {
          status: "failed",
          reason: "net::ERR_CONNECTION_RESET",
          currentUrl: null,
          durationMs: 3,
          blockers: [],
          observation: null,
          failureKind: "network",
          retryable: true,
          attemptedUrls: [`https://${candidateRecord.domain}/register`]
        };
      }
      return {
        status: "failed",
        reason: "net::ERR_TUNNEL_CONNECTION_FAILED",
        currentUrl: null,
        durationMs: 5,
        blockers: [],
        observation: null,
        failureKind: "proxy",
        retryable: true,
        attemptedUrls: [`https://${candidateRecord.domain}/register`]
      };
    });

    const result = await runSprint500RegistrationMapBackfill(repo.repository, {
      batchId: "scan-batch-1",
      batchSize: 3,
      concurrency: 2,
      proxyLimit: 2,
      includeTesting: true,
      observe,
      onProgress
    });

    expect(repo.repository.fetchRegistrationMapBackfillCandidates).toHaveBeenCalledWith({ limit: 3, includeTesting: true });
    expect(repo.repository.markRegistrationMapBackfillBatchState).toHaveBeenCalledWith({
      candidateIds: ["candidate-1", "candidate-2", "candidate-3"],
      batchId: "scan-batch-1",
      status: "scanning"
    });
    expect(repo.repository.reserveActiveProxies).toHaveBeenCalledWith({
      limit: 2,
      candidateCount: 3,
      concurrency: 2,
      purpose: "scan_fallback"
    });
    expect(observe).toHaveBeenCalledTimes(5);
    expect(observe.mock.calls.filter((call) => call[1] === null)).toHaveLength(3);
    expect(observe.mock.calls.filter((call) => call[1] !== null)).toHaveLength(2);
    expect(observe.mock.calls.filter((call) => call[1] !== null).every((call) => call[2]?.maxRoutes === 2)).toBe(true);
    expect(repo.persisted).toHaveLength(3);
    expect(persistedFor(repo.persisted, "one.example")).toMatchObject({
      result: { status: "detected", admissionStatus: "ready_no_captcha" },
      proxyDisposition: "release"
    });
    expect(persistedFor(repo.persisted, "two.example")).toMatchObject({
      result: {
        status: "deferred",
        reason: "blocked_by_spam_filter",
        scanNetwork: { path: "proxy_fallback", proxyFallbackReason: "access_blocked" }
      },
      proxyDisposition: "release"
    });
    expect(persistedFor(repo.persisted, "three.example")).toMatchObject({
      result: { status: "failed", scanNetwork: { path: "proxy_fallback", proxyFallbackReason: "network" } },
      proxyDisposition: "increment_failure"
    });
    expect(result).toMatchObject({
      candidateCount: 3,
      proxyCount: 2,
      stats: {
        detected: 1,
        readyNoCaptcha: 1,
        readyWithCaptcha: 0,
        deferred: 1,
        failed: 1,
        directAttempts: 3,
        proxyFallbackAttempts: 2,
        proxyFallbackSkipped: 0,
        directRouteAttempts: 2,
        proxyRouteAttempts: 2,
        byReason: {
          ready_no_captcha: 1,
          blocked_by_spam_filter: 1,
          "net::ERR_TUNNEL_CONNECTION_FAILED": 1
        }
      }
    });
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({
      total: 3,
      processed: 3,
      detected: 1,
      deferred: 1,
      failed: 1,
      retryableFailed: 1
    }));
  });

  it("caps paid proxy fallbacks and never penalizes a proxy for a direct failure", async () => {
    const repo = repositoryFixture({
      candidates: [candidate("candidate-1", "one.example"), candidate("candidate-2", "two.example")],
      proxies: [proxyLease("proxy-1")]
    });
    const observe = vi.fn(async (
      candidateRecord: Sprint500RegistrationMapBackfillCandidateRecord,
      proxy: Sprint500RegistrationProxy | null
    ): Promise<Sprint500RegistrationMapBackfillCandidateResult> => ({
      status: "failed",
      reason: proxy ? "http_status_403" : "page.goto: Timeout 15000ms exceeded",
      currentUrl: null,
      durationMs: 5,
      blockers: [],
      observation: null,
      failureKind: proxy ? "access_blocked" : "timeout",
      retryable: true,
      attemptedUrls: [`https://${candidateRecord.domain}/register`]
    }));

    const result = await runSprint500RegistrationMapBackfill(repo.repository, {
      batchSize: 2,
      concurrency: 2,
      proxyFallbackLimit: 1,
      observe
    });

    expect(observe).toHaveBeenCalledTimes(3);
    expect(repo.persisted).toHaveLength(2);
    expect(repo.persisted.filter((item) => item.proxyDisposition === "increment_failure")).toHaveLength(0);
    expect(repo.persisted.map((item) => item.result.scanNetwork)).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "proxy_fallback" }),
      expect.objectContaining({ path: "direct", proxyFallbackSkippedReason: "budget" })
    ]));
    expect(result.stats).toMatchObject({
      directAttempts: 2,
      proxyFallbackAttempts: 1,
      proxyFallbackSkipped: 1,
      directRouteAttempts: 2,
      proxyRouteAttempts: 1
    });
  });

  it("uses a proxy fallback only for access or transport failures and bot walls", () => {
    expect(proxyFallbackReason(failedResult("access_blocked"))).toBe("access_blocked");
    expect(proxyFallbackReason(failedResult("network"))).toBe("network");
    expect(proxyFallbackReason(failedResult("site_unavailable"))).toBeNull();
    expect(proxyFallbackReason({
      status: "deferred",
      reason: "no_registration_form",
      currentUrl: null,
      durationMs: 1,
      blockers: [],
      observation: null
    })).toBeNull();
  });

  it("marks unfinished candidates as retryable technical failures when result persistence breaks", async () => {
    const first = candidate("candidate-1", "one.example");
    const second = candidate("candidate-2", "two.example");
    const markState = vi.fn(async () => undefined);
    const repository: Sprint500RegistrationMapBackfillRepository = {
      fetchRegistrationMapBackfillCandidates: vi.fn(async () => [first, second]),
      reserveActiveProxies: vi.fn(async () => []),
      persistRegistrationMapBackfillResult: vi.fn(async () => {
        throw new Error("API 503 persistence unavailable");
      }),
      markRegistrationMapBackfillBatchState: markState
    };

    await expect(runSprint500RegistrationMapBackfill(repository, {
      batchId: "scan-batch-failure",
      batchSize: 2,
      concurrency: 1,
      proxyLimit: 0,
      observe: async (candidateRecord) => detected(candidateRecord.domain)
    })).rejects.toThrow("API 503 persistence unavailable");

    expect(markState).toHaveBeenNthCalledWith(1, {
      candidateIds: ["candidate-1", "candidate-2"],
      batchId: "scan-batch-failure",
      status: "scanning"
    });
    expect(markState).toHaveBeenNthCalledWith(2, {
      candidateIds: ["candidate-1", "candidate-2"],
      batchId: "scan-batch-failure",
      status: "failed",
      reason: "API 503 persistence unavailable",
      failureKind: "network"
    });
  });

  it("does not reserve proxies when the backfill feed is empty", async () => {
    const repo = repositoryFixture({ candidates: [], proxies: [] });

    const result = await runSprint500RegistrationMapBackfill(repo.repository, { batchSize: 10, concurrency: 3 });

    expect(repo.repository.fetchRegistrationMapBackfillCandidates).toHaveBeenCalledWith({ limit: 10 });
    expect(repo.repository.reserveActiveProxies).not.toHaveBeenCalled();
    expect(repo.repository.persistRegistrationMapBackfillResult).not.toHaveBeenCalled();
    expect(result).toMatchObject({ candidateCount: 0, proxyCount: 0, stats: { detected: 0, deferred: 0, failed: 0 } });
  });
});

function repositoryFixture(input: {
  candidates: Sprint500RegistrationMapBackfillCandidateRecord[];
  proxies: Sprint500ReadOnlyProxyLease[];
}) {
  const persisted: Sprint500RegistrationMapBackfillPersistInput[] = [];
  const repository: Sprint500RegistrationMapBackfillRepository = {
    fetchRegistrationMapBackfillCandidates: vi.fn(async () => input.candidates),
    reserveActiveProxies: vi.fn(async () => input.proxies),
    markRegistrationMapBackfillBatchState: vi.fn(async () => undefined),
    persistRegistrationMapBackfillResult: vi.fn(async (result) => {
      persisted.push(result);
    })
  };
  return { ...input, repository, persisted };
}

function candidate(id: string, domain: string): Sprint500RegistrationMapBackfillCandidateRecord {
  return {
    id,
    siteId: `site-${id}`,
    domain,
    url: `https://${domain}`,
    registrationUrl: `https://${domain}/register`
  };
}

function proxyLease(id: string): Sprint500ReadOnlyProxyLease {
  return {
    id,
    proxyEndpointId: id,
    leaseId: `lease-${id}`,
    networkFailureCount: 0,
    proxy: { server: `http://${id}.example:8080` }
  };
}

function detected(domain: string): Sprint500RegistrationMapBackfillCandidateResult {
  return {
    status: "detected",
    registrationMap: detectedMap(domain),
    admissionStatus: "ready_no_captcha",
    currentUrl: `https://${domain}/register`,
    durationMs: 10,
    blockers: [],
    observation: {
      observedUrl: `https://${domain}/register`,
      observedAt: "2026-07-24T00:00:00.000Z",
      formCount: 1,
      emailSelector: "form#register input[name='email']",
      passwordSelector: "form#register input[name='password']",
      passwordConfirmationSelector: null,
      usernameSelector: "form#register input[name='username']",
      submitSelector: "form#register button[type='submit']",
      requiredCheckboxSelectors: [],
      unsupportedRequiredClipAount: 0,
      captcha: { kind: "none" },
      blocker: null
    }
  };
}

function detectedMap(domain: string): Sprint500RegistrationMap {
  return {
    version: 1,
    mode: "registration",
    registrationUrl: `https://${domain}/register`,
    fields: {
      email: { selector: "form#register input[name='email']", source: "detected", kind: "email" },
      password: { selector: "form#register input[name='password']", source: "detected", kind: "password" },
      username: { selector: "form#register input[name='username']", source: "detected", kind: "username" }
    },
    requiredCheckboxes: [],
    submit: { selector: "form#register button[type='submit']", source: "detected" },
    blockers: []
  };
}

function persistedFor(input: Sprint500RegistrationMapBackfillPersistInput[], domain: string) {
  const result = input.find((item) => item.candidate.domain === domain);
  expect(result).toBeTruthy();
  return result!;
}

function failedResult(failureKind: "access_blocked" | "network" | "site_unavailable"): Sprint500RegistrationMapBackfillCandidateResult {
  return {
    status: "failed",
    reason: failureKind,
    currentUrl: null,
    durationMs: 1,
    blockers: [],
    observation: null,
    failureKind,
    retryable: true
  };
}
