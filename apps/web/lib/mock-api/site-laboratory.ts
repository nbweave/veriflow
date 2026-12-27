import type { SiteReadinessFacts } from "../../components/platform/site-readiness-presenter";
import { mockSites } from "./data";

// Explicit visual fixtures, not a second implementation of readiness policy.
// No canonical attempts, adapters or accounts are seeded for these three rows.
const facts: Record<string, { state: "NEW" | "BLOCKED"; readiness: SiteReadinessFacts }> = {
  "site-1": {
    state: "NEW",
    readiness: { scope: "SITE_FACTS_ONLY", siteStatus: "active", automationAllowed: true, factoryStatus: null, needsAttention: false, concerns: [] },
  },
  "site-2": {
    state: "BLOCKED",
    readiness: { scope: "SITE_FACTS_ONLY", siteStatus: "manual_review", automationAllowed: false, factoryStatus: null, needsAttention: true, concerns: ["AUTOMATION_DISABLED"] },
  },
  "site-harness-1": {
    state: "NEW",
    readiness: { scope: "SITE_FACTS_ONLY", siteStatus: "active", automationAllowed: true, factoryStatus: null, needsAttention: false, concerns: [] },
  },
};

export function mockSiteLaboratory(params: URLSearchParams) {
  const limit = params.has("limit") ? Number(params.get("limit")) : 100;
  const offset = params.has("offset") ? Number(params.get("offset")) : 0;
  const search = params.get("search")?.trim().toLowerCase();
  const state = params.get("state");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("SITE_LABORATORY_LIMIT_INVALID");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("SITE_LABORATORY_OFFSET_INVALID");
  if (search !== undefined && (!search || search.length > 253)) throw new Error("SITE_LABORATORY_SEARCH_INVALID");
  if (state !== null && !["NEW", "RESEARCHING", "CANDIDATE_READY", "ADAPTER_READY", "RUNNING", "VERIFIED_PUBLIC", "NEEDS_ATTENTION", "BLOCKED", "ATTENTION"].includes(state)) throw new Error("SITE_LABORATORY_STATE_INVALID");

  const sites = mockSites.map((site) => {
    const fixture = facts[site.id];
    if (!fixture) throw new Error(`MOCK_SITE_LABORATORY_FIXTURE_MISSING: ${site.id}`);
    return {
      siteId: site.id,
      domain: site.domain,
      state: fixture.state,
      readiness: structuredClone(fixture.readiness),
      latestAttempt: null,
      blockerCode: null,
      adapter: { candidateId: null, candidateStatus: null, adapterVersionId: null, version: null, reviewState: null, approved: false },
      account: { route: null, state: "MISSING" as const },
      evidence: { count: 0, publicUrl: null, verifiedAt: null, autonomous: false, humanAssisted: false, attemptId: null, adapterVersionId: null, operatorInterventions: null },
      latestRun: null,
      cost: { actualUsd: 0, estimatedRemainingUsd: 0 },
      handoff: null,
    };
  });
  const filtered = sites.filter((site) => (!search || site.domain.toLowerCase().includes(search))
    && (state === null || (state === "ATTENTION" ? site.readiness.needsAttention : site.state === state)));

  return {
    summary: {
      totalSites: sites.length,
      historicallyVerifiedSiteCount: 0,
      approvedAdapterSiteCount: 0,
      attentionSiteCount: sites.filter((site) => site.readiness.needsAttention).length,
      newCount: sites.filter((site) => site.state === "NEW").length,
      researchingCount: 0,
      candidateReadyCount: 0,
      adapterReadyCount: 0,
      runningCount: 0,
      verifiedPublicCount: 0,
      autonomousVerifiedPublicCount: 0,
      humanAssistedVerifiedPublicCount: 0,
      needsAttentionCount: sites.filter((site) => site.state === "BLOCKED").length,
      actualCostUsd: 0,
    },
    currentWork: [],
    sites: filtered.slice(offset, offset + limit),
    pagination: { total: filtered.length, limit, offset },
  };
}
