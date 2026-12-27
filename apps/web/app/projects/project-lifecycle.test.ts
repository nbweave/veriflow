import { describe, expect, it } from "vitest";
import {
  buildProjectCanaryEnvelope,
  canManageProjects,
  projectLifecycleActionLabel,
  projectLifecycleActions,
  suggestedProjectMaxBudgetUsd,
  type ProjectQualificationPreview
} from "./project-lifecycle";

describe("project lifecycle UI policy", () => {
  it("maps lifecycle states to explicit actions", () => {
    expect(projectLifecycleActions("draft")).toEqual(["start"]);
    expect(projectLifecycleActions("running")).toEqual(["pause", "stop"]);
    expect(projectLifecycleActions("planning")).toEqual(["pause", "stop"]);
    expect(projectLifecycleActions("awaiting_approval")).toEqual(["pause", "stop"]);
    expect(projectLifecycleActions("paused")).toEqual(["resume", "stop"]);
    expect(projectLifecycleActions("stopped")).toEqual(["start"]);
    expect(projectLifecycleActionLabel("start", "stopped")).toBe("Новый запуск");
  });

  it("keeps viewers read-only", () => {
    expect(canManageProjects("admin")).toBe(true);
    expect(canManageProjects("operator")).toBe(true);
    expect(canManageProjects("viewer")).toBe(false);
  });

  it("suggests a bounded project maximum from the requested placement count", () => {
    expect(suggestedProjectMaxBudgetUsd(1)).toBe(.26);
    expect(suggestedProjectMaxBudgetUsd(20)).toBe(5.2);
    expect(suggestedProjectMaxBudgetUsd(500)).toBe(100);
  });

  it("builds one explicit bounded envelope only for a runtime-ready exact KNOWN route", () => {
    const preview = qualificationPreview();

    expect(buildProjectCanaryEnvelope(preview)).toEqual({
      canary: {
        authorityKind: "APPROVED_ADAPTER",
        domain: "ready.example",
        adapterVersionId: "adapter-version-1",
        targetLinkId: "target-link-1",
        perDomainAiBudgetUsd: 0.26,
        globalAiBudgetUsd: 0.26,
        maxRegistrationSubmissions: 0,
        maxCaptchaSolves: 1,
        maxPlacementMutations: 1,
        maxBusinessRetries: 0
      }
    });
    expect(buildProjectCanaryEnvelope({ ...preview, runtime: { ...preview.runtime, ready: false } })).toBeNull();
    expect(buildProjectCanaryEnvelope({ ...preview, counts: { ...preview.counts, readyNow: 0 } })).toBeNull();
    expect(buildProjectCanaryEnvelope({ ...preview, targetLink: null })).toBeNull();
    expect(buildProjectCanaryEnvelope({ ...preview, targetLink: { ...preview.targetLink!, id: "" } })).toBeNull();
    expect(buildProjectCanaryEnvelope({
      ...preview,
      candidates: [{ ...preview.candidates[0], routePreview: { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER" } }]
    })).toBeNull();
    expect(buildProjectCanaryEnvelope({
      ...preview,
      candidates: [{ ...preview.candidates[0], routePreview: { ...preview.candidates[0].routePreview!, adapterVersionId: undefined } }]
    })).toBeNull();
  });

  it("builds one exact candidate authority envelope without exposing the raw contract", () => {
    const preview = qualificationPreview();
    const candidate = {
      ...preview.candidates[0]!,
      readyNow: true,
      boundedUnknownCandidate: true,
      routePreview: { route: "UNKNOWN" as const, reasonCode: "NO_EXACT_ADAPTER", executorKind: "BOUNDED_ADAPTIVE_AGENT" },
      candidateCanary: {
        candidateCanaryAuthorityId: "authority-1",
        candidateApprovalHash: "a".repeat(64),
        candidateId: "candidate-1",
        candidateRef: "adapter-candidate-draft:one",
        candidateHash: `sha256:${"b".repeat(64)}`,
        candidateReleaseSha: "c".repeat(40),
        candidatePermissionEvidenceId: "permission-1",
        expiresAt: "2026-08-22T12:00:00.000Z",
        maxBudgetUsd: .12,
        maxRegistrationSubmissions: 1 as const,
        maxCaptchaSolves: 1 as const,
        registrationRoutePresent: true,
      },
    };
    const envelope = buildProjectCanaryEnvelope({ ...preview, candidates: [candidate], counts: { ...preview.counts, readyNow: 1 } });

    expect(envelope).toEqual({ canary: expect.objectContaining({
      authorityKind: "CANDIDATE_CANARY",
      candidateCanaryAuthorityId: "authority-1",
      candidateHash: `sha256:${"b".repeat(64)}`,
      perDomainAiBudgetUsd: .12,
      maxCaptchaSolves: 1,
      maxPlacementMutations: 1,
    }) });
    expect(JSON.stringify(envelope)).not.toContain("semanticContract");

    const accountless = buildProjectCanaryEnvelope({
      ...preview,
      candidates: [{ ...candidate, candidateCanary: { ...candidate.candidateCanary, maxRegistrationSubmissions: 0, registrationRoutePresent: false } }],
      counts: { ...preview.counts, readyNow: 1 },
    });
    expect(accountless?.canary.maxRegistrationSubmissions).toBe(0);

    const reservedByItsOwnAuthority = buildProjectCanaryEnvelope({
      ...preview,
      budget: { ...preview.budget, reservedUsd: .12, remainingUsd: 0, nextCanaryMaxUsd: 0 },
      candidates: [candidate],
      counts: { ...preview.counts, readyNow: 1 },
    });
    expect(reservedByItsOwnAuthority?.canary).toMatchObject({ authorityKind: "CANDIDATE_CANARY", globalAiBudgetUsd: .12 });
  });

  it("uses the remaining project budget as the exact KNOWN canary ceiling", () => {
    const preview = qualificationPreview();
    const bounded = buildProjectCanaryEnvelope({
      ...preview,
      budget: { ...preview.budget, remainingUsd: .12, nextCanaryMaxUsd: .12 },
    });
    expect(bounded?.canary).toMatchObject({ perDomainAiBudgetUsd: .12, globalAiBudgetUsd: .12 });
    expect(buildProjectCanaryEnvelope({
      ...preview,
      budget: { ...preview.budget, remainingUsd: 0, nextCanaryMaxUsd: 0 },
    })).toBeNull();
  });
});

function qualificationPreview(): ProjectQualificationPreview {
  return {
    projectId: "project-1",
    placementPolicy: "allow_placement_only",
    remainingLinks: 1,
    budget: {
      maximumUsd: .26,
      spentUsd: 0,
      reservedUsd: 0,
      remainingUsd: .26,
      nextCanaryMaxUsd: .26,
      breakdown: { aiUsd: 0, browserUsd: 0, proxyUsd: 0, captchaUsd: 0, mailboxUsd: 0, otherUsd: 0 },
    },
    targetLink: {
      id: "target-link-1",
      url: "https://target.example/page",
      linkFormat: "plain_url"
    },
    runtime: {
      apiBrowserExecutionEnabled: true,
      workerBrowserExecutionEnabled: true,
      workerFulfillmentConsumerRunning: true,
      workerHeartbeatReady: true,
      ready: true,
      blockers: []
    },
    counts: {
      pool: 2,
      admitted: 2,
      rejected: 0,
      readyNow: 1,
      boundedUnknown: 1,
      routeScanned: 2,
      routeScanTruncated: false
    },
    candidates: [{
      siteId: "site-ready",
      domain: "ready.example",
      admitted: true,
      blocker: null,
      accountCapability: "existing",
      readyNow: true,
      boundedUnknownCandidate: false,
      routeBlocker: null,
      routePreview: {
        route: "KNOWN",
        reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterVersionId: "adapter-version-1",
        accountRouteKind: "EXISTING_CREDENTIAL",
        executorKind: "BOUNDED_ADAPTIVE_AGENT"
      },
      candidateCanary: null,
      costForecast: {
        status: "READY",
        minimumUsd: 0,
        expectedUsd: 0,
        safeMaximumUsd: 0,
        blockers: [],
        quotes: [],
      },
    }]
  };
}
