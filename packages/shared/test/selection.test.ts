import { describe, expect, it } from "vitest";
import { selectSitesForProject } from "../src/selection.js";
import type { SiteCandidate } from "../src/types.js";

const sites: SiteCandidate[] = [
  {
    id: "site-1",
    domain: "allowed.example",
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    executorType: "playwright",
    priority: 10
  },
  {
    id: "site-2",
    domain: "plain.example",
    status: "active",
    supportsAnchor: false,
    supportsDescription: true,
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    executorType: "playwright",
    priority: 9
  },
  {
    id: "site-3",
    domain: "blocked.example",
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    executorType: "playwright"
  },
  {
    id: "site-4",
    domain: "legacy.example",
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    executorType: "legacy",
    hasActiveScenario: true,
    hasPassedSmokeScenario: true
  },
  {
    id: "site-5",
    domain: "manual.example",
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    executorType: "manual"
  }
];

describe("selectSitesForProject", () => {
  it("filters stop list entries and skips sites that cannot place required anchors", () => {
    const result = selectSitesForProject({
      requiredCount: 3,
      targetLinks: [{ url: "https://target.example", anchor: "Target", linkFormat: "anchor_html" }],
      sites: sites.slice(0, 3),
      stopDomains: ["blocked.example"],
      alreadyUsedSiteIds: []
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1"]);
    expect(result.rejected.find((entry) => entry.site.id === "site-2")?.reason).toBe("anchor_not_supported");
    expect(result.rejected.find((entry) => entry.site.id === "site-3")?.reason).toBe("stop_list");
  });

  it("allows plain URL tasks on sites without anchor support", () => {
    const result = selectSitesForProject({
      requiredCount: 3,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites,
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1", "site-2", "site-3"]);
    expect(result.selected.every((entry) => entry.fallbackAction === "none")).toBe(true);
  });

  it("prevents duplicate use inside a project", () => {
    const result = selectSitesForProject({
      requiredCount: 3,
      targetLinks: [{ url: "https://target.example" }],
      sites: sites.slice(0, 3),
      stopDomains: [],
      alreadyUsedSiteIds: ["site-1"]
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-2", "site-3"]);
    expect(result.rejected.find((entry) => entry.site.id === "site-1")?.reason).toBe("already_used_in_project");
  });

  it("does not select active sites without explicit automation permission", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], automationAllowed: false }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("automation_not_allowed");
  });

  it("does not select temporarily disabled sites", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], disabledUntil: new Date(Date.now() + 60_000).toISOString() }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("temporarily_disabled");
  });

  it("does not select active sites without an active scenario when the API provides that signal", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], hasActiveScenario: false }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("active_scenario_missing");
  });

  it("does not select playwright sites without a passed scenario smoke when the API provides that signal", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], hasActiveScenario: true, hasPassedSmokeScenario: false }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("scenario_smoke_missing");
  });

  it("allows legacy sites with an active passed-smoke scenario", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [sites[3]],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-4"]);
  });

  it("rejects legacy sites without an active scenario", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[3], hasActiveScenario: false }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("active_scenario_missing");
  });

  it("rejects legacy sites without a passed scenario smoke", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[3], hasPassedSmokeScenario: false }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("scenario_smoke_missing");
  });

  it("rejects manual executor sites from the automatic queue", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [sites[4]],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("unsupported_executor");
  });

  it("keeps placement-only sites out of strict projects", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "placement_only", publicLinkClass: "public_nofollow" }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "strict_only"
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("site_status_placement_only");
  });

  it("keeps an unproven candidate out of the normal project pool", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "candidate" }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("site_status_candidate");
  });

  it("admits only an explicitly authorized candidate canary with compatible link quality", () => {
    const strict = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "candidate", candidateCanaryEligible: true }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "strict_only",
    });
    const incompatible = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "candidate", publicLinkClass: "public_nofollow", candidateCanaryEligible: true }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "strict_only",
    });

    expect(strict.selected.map((entry) => entry.site.id)).toEqual(["site-1"]);
    expect(incompatible.selected).toEqual([]);
  });

  it("admits an unclassified candidate canary only after placement-only opt-in", () => {
    const allowed = selectSitesForProject({
      requiredCount: 2,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [
        { ...sites[0], status: "candidate", publicLinkClass: null, candidateCanaryEligible: true },
        { ...sites[1], status: "active", publicLinkClass: null, candidateCanaryEligible: true },
      ],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "allow_placement_only",
    });
    const strict = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "candidate", publicLinkClass: null, candidateCanaryEligible: true }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "strict_only",
    });

    expect(allowed.selected.map((entry) => entry.site.id)).toEqual(["site-1", "site-2"]);
    expect(strict.selected).toEqual([]);
    expect(strict.rejected[0].reason).toBe("site_status_candidate");
  });

  it("selects verified placement-only sites only after explicit project opt-in", () => {
    const result = selectSitesForProject({
      requiredCount: 2,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [
        { ...sites[0], status: "placement_only", publicLinkClass: "public_nofollow" },
        { ...sites[1], status: "placement_only", publicLinkClass: "non_indexable" }
      ],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "allow_placement_only"
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1", "site-2"]);
  });

  it("treats active nofollow and non-indexable sites as autostart-ready under the default policy", () => {
    const result = selectSitesForProject({
      requiredCount: 2,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [
        { ...sites[0], status: "active", publicLinkClass: "public_nofollow" },
        { ...sites[1], status: "active", publicLinkClass: "non_indexable" }
      ],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1", "site-2"]);
  });

  it("keeps a durably persisted-only site (active, unverified) out of selection by default", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "active", publicLinkClass: null }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe("public_link_class_unverified");
  });

  it("selects a durably persisted-only site once the caller opts in", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "active", publicLinkClass: null }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      allowPersistedPlacementOnly: true
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1"]);
  });

  it("uses all verified public placements by default", () => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status: "placement_only", publicLinkClass: "public_nofollow" }],
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected.map((entry) => entry.site.id)).toEqual(["site-1"]);
  });

  it("selects 500 unique strict and placement-only sites without an arbitrary cap", () => {
    const pool = Array.from({ length: 600 }, (_, index): SiteCandidate => ({
      id: `capacity-${index}`,
      domain: `capacity-${String(index).padStart(3, "0")}.example`,
      status: index % 2 === 0 ? "active" : "placement_only",
      supportsAnchor: true,
      supportsDescription: true,
      automationAllowed: true,
      publicLinkClass: index % 2 === 0 ? "strict_dofollow" : "public_nofollow",
      executorType: "playwright",
      hasActiveScenario: true,
      hasPassedSmokeScenario: true
    }));

    const result = selectSitesForProject({
      requiredCount: 500,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: pool,
      stopDomains: [],
      alreadyUsedSiteIds: []
    });

    expect(result.selected).toHaveLength(500);
    expect(new Set(result.selected.map((entry) => entry.site.id)).size).toBe(500);
    expect(result.selected.some((entry) => entry.site.status === "placement_only")).toBe(true);
  });

  it.each([
    ["placement_only", "strict_dofollow"]
  ] as const)("rejects the incompatible %s + %s quality pair", (status, publicLinkClass) => {
    const result = selectSitesForProject({
      requiredCount: 1,
      targetLinks: [{ url: "https://target.example", linkFormat: "plain_url" }],
      sites: [{ ...sites[0], status, publicLinkClass }],
      stopDomains: [],
      alreadyUsedSiteIds: [],
      placementPolicy: "allow_placement_only"
    });

    expect(result.selected).toEqual([]);
    expect(result.rejected[0].reason).toBe(`public_link_class_${publicLinkClass}`);
  });
});
