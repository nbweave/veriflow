import { ProjectPlacementPolicy } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  hasCoherentSitePublicLinkEvidence,
  hasCoherentSitePersistedOrPublicEvidence,
  isExactPlacementAcceptedForPolicy,
  type CoherentPublicLinkEvidenceSite,
  type PersistedEvidenceCandidateSite
} from "./site-public-evidence";

describe("coherent public-link evidence", () => {
  it("accepts an exact Site -> source Job -> Placement chain tied to a passed active scenario", () => {
    expect(hasCoherentSitePublicLinkEvidence(coherentSite())).toBe(true);
  });

  it.each([
    ["wrong source site", { publicLinkSourceJob: { ...coherentSite().publicLinkSourceJob!, siteId: "other-site" } }],
    [
      "wrong placement domain",
      {
        publicLinkSourceJob: {
          ...coherentSite().publicLinkSourceJob!,
          placement: { ...coherentSite().publicLinkSourceJob!.placement!, placedUrl: "https://other.example/post" }
        }
      }
    ],
    [
      "non-HTTPS placement URL",
      {
        publicLinkSourceJob: {
          ...coherentSite().publicLinkSourceJob!,
          placement: { ...coherentSite().publicLinkSourceJob!.placement!, placedUrl: "http://publisher.example/post/1" }
        }
      }
    ],
    [
      "credentialed placement URL",
      {
        publicLinkSourceJob: {
          ...coherentSite().publicLinkSourceJob!,
          placement: { ...coherentSite().publicLinkSourceJob!.placement!, placedUrl: "https://user:pass@publisher.example/post/1" }
        }
      }
    ],
    [
      "non-standard HTTPS port",
      {
        publicLinkSourceJob: {
          ...coherentSite().publicLinkSourceJob!,
          placement: { ...coherentSite().publicLinkSourceJob!.placement!, placedUrl: "https://publisher.example:8443/post/1" }
        }
      }
    ],
    [
      "mismatched verification time",
      {
        publicLinkSourceJob: {
          ...coherentSite().publicLinkSourceJob!,
          placement: {
            ...coherentSite().publicLinkSourceJob!.placement!,
            publicLinkVerifiedAt: new Date("2026-07-16T12:01:00.000Z")
          }
        }
      }
    ],
    [
      "missing passed smoke",
      { scenarios: [{ ...coherentSite().scenarios[0], lastSmokeStatus: "failed" }] }
    ]
  ])("rejects %s", (_label, patch) => {
    expect(hasCoherentSitePublicLinkEvidence({ ...coherentSite(), ...patch } as CoherentPublicLinkEvidenceSite)).toBe(false);
  });

  it("accepts a newer production evidence job selected from an independently passed active scenario", () => {
    const site = coherentSite();
    site.scenarios[0].lastSmokeJobId = "older-smoke-job";
    expect(hasCoherentSitePublicLinkEvidence(site)).toBe(true);
  });

  it("retains exact placement-only evidence rejected by a strict project", () => {
    const site = coherentSite();
    site.publicLinkClass = "public_nofollow";
    site.publicLinkSourceJob!.status = "manual_review";
    site.publicLinkSourceJob!.placement!.status = "manual_review";
    site.publicLinkSourceJob!.placement!.publicLinkClass = "public_nofollow";

    expect(hasCoherentSitePublicLinkEvidence(site)).toBe(true);
  });

  it("rejects a partially reconciled placement-only final state", () => {
    const site = coherentSite();
    site.publicLinkClass = "public_nofollow";
    site.publicLinkSourceJob!.status = "manual_review";
    site.publicLinkSourceJob!.placement!.publicLinkClass = "public_nofollow";

    expect(hasCoherentSitePublicLinkEvidence(site)).toBe(false);
  });

  it("never accepts manual-review state as strict evidence", () => {
    const site = coherentSite();
    site.publicLinkSourceJob!.status = "manual_review";
    site.publicLinkSourceJob!.placement!.status = "manual_review";

    expect(hasCoherentSitePublicLinkEvidence(site)).toBe(false);
  });

  it("rejects matching scalar and placement labels produced by historical backfill", () => {
    const site = coherentSite();
    site.publicLinkReason = "Backfilled from exact historical Job -> Placement -> Scenario evidence";
    site.publicLinkSourceJob!.placement!.publicLinkReason = site.publicLinkReason;

    expect(hasCoherentSitePublicLinkEvidence(site)).toBe(false);
  });
});

describe("coherent persisted-or-public evidence", () => {
  it("accepts a persisted-only site only when policy allows a persisted fallback", () => {
    const site = persistedOnlySite();
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "strict_public")).toBe(false);
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "persisted")).toBe(true);
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "prefer_public_fallback_persisted")).toBe(true);
  });

  it("never accepts a blocked placement as persisted evidence", () => {
    const site = persistedOnlySite();
    site.placements[0]!.publicLinkClass = "blocked";
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "persisted")).toBe(false);
  });

  it("never accepts a manual_review job/placement as persisted evidence", () => {
    const site = persistedOnlySite();
    site.placements[0]!.status = "manual_review";
    site.placements[0]!.job.status = "manual_review";
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "persisted")).toBe(false);
  });

  it("rejects a persisted placement on a different site's domain", () => {
    const site = persistedOnlySite();
    site.placements[0]!.placedUrl = "https://other.example/post";
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "persisted")).toBe(false);
  });

  it("rejects when no active scenario has a matching passed smoke", () => {
    const site = persistedOnlySite();
    site.scenarios[0]!.lastSmokeStatus = "failed";
    expect(hasCoherentSitePersistedOrPublicEvidence(site, "persisted")).toBe(false);
  });

  it("is a strict superset: an already-coherent public site still passes under every policy", () => {
    const publicSite = { ...coherentSite(), placements: [] };
    expect(hasCoherentSitePersistedOrPublicEvidence(publicSite, "strict_public")).toBe(true);
    expect(hasCoherentSitePersistedOrPublicEvidence(publicSite, "persisted")).toBe(true);
  });
});

describe("exact placement policy", () => {
  const strictPlacement = {
    status: "succeeded",
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: new Date("2026-07-16T12:00:00.000Z")
  };

  it("requires complete exact evidence", () => {
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.strict_only, strictPlacement)).toBe(true);
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.strict_only, {
      ...strictPlacement,
      publicLinkVerifiedAt: null
    })).toBe(false);
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.strict_only, {
      ...strictPlacement,
      status: "manual_review"
    })).toBe(false);
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.strict_only, {
      ...strictPlacement,
      publicLinkReason: "Backfilled from exact historical strict verification evidence"
    })).toBe(false);
  });

  it("keeps nofollow evidence out of strict-only acceptance", () => {
    const nofollow = { ...strictPlacement, publicLinkClass: "public_nofollow" };
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.strict_only, nofollow)).toBe(false);
    expect(isExactPlacementAcceptedForPolicy(ProjectPlacementPolicy.allow_placement_only, nofollow)).toBe(true);
  });
});

function persistedOnlySite(): CoherentPublicLinkEvidenceSite & PersistedEvidenceCandidateSite {
  const smokeAt = new Date("2026-07-16T12:00:00.000Z");
  return {
    id: "site-2",
    domain: "closed-community.example",
    publicLinkClass: null,
    publicLinkReason: null,
    publicLinkVerifiedAt: null,
    publicLinkSourceJobId: null,
    scenarios: [
      {
        id: "scenario-2",
        status: "active",
        lastSmokeStatus: "succeeded",
        lastSmokeJobId: "smoke-job-2",
        lastSmokeAt: smokeAt
      }
    ],
    publicLinkSourceJob: null,
    placements: [
      {
        id: "placement-2",
        jobId: "job-2",
        siteId: "site-2",
        status: "succeeded",
        publicLinkClass: null,
        placedUrl: "https://closed-community.example/profile/123",
        job: {
          id: "job-2",
          siteId: "site-2",
          status: "succeeded",
          selectionReason: "active_scenario:scenario-2"
        }
      }
    ]
  };
}

function coherentSite(): CoherentPublicLinkEvidenceSite {
  const verifiedAt = new Date("2026-07-16T12:00:00.000Z");
  return {
    id: "site-1",
    domain: "publisher.example",
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: verifiedAt,
    publicLinkSourceJobId: "job-1",
    scenarios: [
      {
        id: "scenario-1",
        status: "active",
        lastSmokeStatus: "succeeded",
        lastSmokeJobId: "older-smoke-job",
        lastSmokeAt: verifiedAt
      }
    ],
    publicLinkSourceJob: {
      id: "job-1",
      siteId: "site-1",
      status: "succeeded",
      selectionReason: "active_scenario:scenario-1",
      placement: {
        jobId: "job-1",
        siteId: "site-1",
        status: "succeeded",
        placedUrl: "https://publisher.example/post/1",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "verified",
        publicLinkVerifiedAt: verifiedAt
      }
    }
  };
}
