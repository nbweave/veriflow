import { mockSiteLaboratory } from "./site-laboratory";
import { mockCandidateBatches, mockChecks, mockDashboard, mockDiscoveryCandidates, mockDiscoveryExclusions, mockDiscoveryRuns, mockEmails, mockErrors, mockIntegrationChecks, mockJobs, mockPlacements, mockProjects, mockProxies, mockReports, mockScenarioResponse, mockSettings, mockSites } from "./data";
import { mockMutation } from "./mutations";

export async function mockApiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  return mockResponse(path, options) as T;
}

export async function mockApiUpload<T>(path: string, _formData: FormData): Promise<T> {
  return mockResponse(path, { method: "POST" }) as T;
}

function mockResponse(path: string, options: RequestInit): unknown {
  const url = new URL(path, "http://mock.local");
  const pathname = url.pathname;
  const method = (options.method ?? "GET").toUpperCase();

  if (method !== "GET") return mockMutation(pathname, options);

  if (pathname === "/auth/me") {
    const role = typeof window !== "undefined" ? (window.localStorage.getItem("veriflow_mock_role") ?? "viewer") : "viewer";
    return { sub: `${role}-1`, email: `${role}@example.com`, role };
  }
  if (pathname === "/dashboard") return mockDashboard;
  if (pathname === "/discovery/runs") {
    const activeFixture = typeof window !== "undefined" && window.localStorage.getItem("veriflow_mock_discovery_active_run") === "1";
    if (!activeFixture) return mockDiscoveryRuns;
    return mockDiscoveryRuns.map((run, index) => index === 0 ? {
      ...structuredClone(run),
      status: "running",
      capabilities: {
        ...(run.capabilities ?? {}),
        canStart: false,
        canRepeat: false,
        canCancel: true,
        retryableCount: 0,
        ahrefsEligibleCount: 0
      }
    } : structuredClone(run));
  }
  if (pathname === "/discovery/exclusions") return structuredClone(mockDiscoveryExclusions);
  if (/^\/discovery\/runs\/[^/]+\/candidates$/.test(pathname)) return mockDiscoveryCandidates;
  const discoveryCandidateMatch = pathname.match(/^\/discovery\/candidates\/([^/]+)$/);
  if (discoveryCandidateMatch) {
    const candidate = mockDiscoveryCandidates.find((item) => item.id === discoveryCandidateMatch[1]);
    return candidate ? structuredClone({
      ...candidate,
      technicalSignals: candidate.id === "discovery-candidate-1"
        ? { reachable: true, registrationForm: true, replyForm: true, captcha: false, responseTimeMs: 428 }
        : { reachable: true, registrationForm: false, replyForm: false, captcha: false, responseTimeMs: 612 },
      indexability: { indexable: true, robotsAllowed: true, noindex: false, canonicalUrl: candidate.normalizedUrl },
      siteIntakeCandidateId: candidate.id === "discovery-candidate-1" ? "site-intake-candidate-1" : null,
      siteIntakeCandidate: candidate.id === "discovery-candidate-1"
        ? { id: "site-intake-candidate-1", status: "candidate", requestedTests: 10, source: "discovery:discovery-run-1" }
        : null
    }) : null;
  }
  if (pathname === "/projects") return structuredClone(mockProjects);
  const qualificationPreviewMatch = pathname.match(/^\/projects\/([^/]+)\/qualification-preview$/);
  if (qualificationPreviewMatch) {
    const project = mockProjects.find((item) => item.id === qualificationPreviewMatch[1]);
    if (!project) return null;
    return {
      projectId: project.id,
      placementPolicy: project.placementPolicy,
      remainingLinks: Math.max(0, project.requiredLinks - project._count.placements),
      budget: {
        maximumUsd: project.maxBudgetUsd,
        spentUsd: 0,
        reservedUsd: 0,
        remainingUsd: project.maxBudgetUsd,
        nextCanaryMaxUsd: Math.min(project.maxBudgetUsd, 0.26),
        breakdown: {
          aiUsd: 0,
          browserUsd: 0,
          proxyUsd: 0,
          captchaUsd: 0,
          mailboxUsd: 0,
          otherUsd: 0
        }
      },
      targetLink: { id: "target-link-ready-1", url: project.targetUrl, linkFormat: "plain_url" },
      runtime: {
        apiBrowserExecutionEnabled: true,
        workerBrowserExecutionEnabled: true,
        workerFulfillmentConsumerRunning: true,
        workerHeartbeatReady: true,
        ready: true,
        blockers: []
      },
      counts: { pool: 3, admitted: 2, rejected: 1, readyNow: 1, boundedUnknown: 1, routeScanned: 2, routeScanTruncated: false },
      candidates: [
        {
          siteId: "site-ready",
          domain: "ready.example",
          admitted: true,
          blocker: null,
          accountCapability: "existing",
          readyNow: true,
          boundedUnknownCandidate: false,
          routeBlocker: null,
          routePreview: { route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-ready-1", executorKind: "BOUNDED_ADAPTIVE_AGENT" }
        },
        {
          siteId: "site-unknown",
          domain: "unknown.example",
          admitted: true,
          blocker: null,
          accountCapability: "fresh",
          readyNow: false,
          boundedUnknownCandidate: true,
          routeBlocker: "NO_EXACT_ADAPTER",
          routePreview: { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER", executorKind: "BOUNDED_ADAPTIVE_AGENT" }
        },
        {
          siteId: "site-rejected",
          domain: "rejected.example",
          admitted: false,
          blocker: "STRUCTURED_POLICY_PROHIBITED",
          accountCapability: "not_admitted",
          readyNow: false,
          boundedUnknownCandidate: false,
          routeBlocker: null,
          routePreview: null
        }
      ]
    };
  }
  if (/^\/projects\/[^/]+$/.test(pathname)) {
    const project = mockProjects.find((item) => item.id === pathname.split("/").at(-1));
    return project ? structuredClone(project) : null;
  }
  if (pathname === "/sites/candidates/batches") return mockCandidateBatches;
  if (pathname === "/sites") return mockSites;
  if (pathname === "/jobs") return mockJobs;
  if (pathname === "/placements") return mockPlacements;
  if (pathname === "/reports") return mockReports;
  if (pathname === "/errors") return mockErrors;
  if (pathname === "/settings") return mockSettings;
  if (pathname === "/settings/integrations/check") return mockIntegrationChecks;
  if (pathname === "/proxies") return mockProxies;
  if (pathname === "/emails") return mockEmails;
  if (pathname === "/site-checks") return mockChecks;
  if (/^\/sites\/[^/]+\/scenarios$/.test(pathname)) return mockScenarioResponse;
  if (pathname === "/site-laboratory") return mockSiteLaboratory(url.searchParams);

  return [];
}
