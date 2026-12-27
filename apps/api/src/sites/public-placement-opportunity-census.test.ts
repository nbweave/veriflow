import { describe, expect, it } from "vitest";
import {
  classifyPublicPlacementRoute,
  decodeEvidenceClass,
  summarizePublicPlacementOpportunities
} from "./public-placement-opportunity-census";

describe("public placement evidence census", () => {
  it.each([
    ["https://site.example/read-blog/42", "surface_seed:read_blog"],
    ["https://site.example/forums/users/alice", "surface_seed:community_member"],
    ["https://site.example/profile/alice", "cohort:profile_slug"],
    ["https://site.example/@alice", "cohort:at_profile"],
    ["https://site.example/forum/memberlist.php?mode=viewprofile&u=42", "surface_seed:phpbb3_profile"],
    ["https://site.example/boards/index.php?action=profile;u=42", "surface_seed:smf_profile"],
    ["https://site.example/forums/member.php?action=profile&uid=42", "surface_seed:mybb_profile"],
    ["https://site.example/forums/member.php?u=42", "surface_seed:vbulletin_profile"],
    ["https://site.example/community/home.php?mod=space&uid=42", "surface_seed:discuz_profile"],
    ["https://site.example/u/alice/summary", "surface_seed:discourse_profile"],
    ["https://site.example/alice", "individual:root_slug"],
    ["https://site.example/", "individual:root_page"]
  ])("classifies %s as %s", (url, expected) => {
    expect(classifyPublicPlacementRoute(url)).toBe(expected);
  });

  it("accepts current and legacy positive labels without calling either strict-runnable", () => {
    expect(decodeEvidenceClass("external_dofollow_present")).toBe("external_dofollow_observed");
    expect(decodeEvidenceClass("strict_capable")).toBe("external_dofollow_observed");
    expect(decodeEvidenceClass("new_unknown_value")).toBeNull();
  });

  it("keeps mixed outcomes as independent evidence instead of a strongest-state shortcut", () => {
    const result = summarizePublicPlacementOpportunities([
      { url: "https://one.example/user/alice", sourceDomains: ["one.example"], classification: "challenge" },
      { url: "https://one.example/user/alice", sourceDomains: ["www.one.example"], classification: "external_dofollow_present" },
      { url: "https://two.example/user/bob", sourceDomains: ["two.example"], classification: "unknown" },
      { url: "https://dead.example/user/dead", sourceDomains: ["dead.example"], classification: "dead" }
    ]);

    expect(result.summary).toMatchObject({
      sameHostSourceDomains: 3,
      probeBacklogDomains: 2,
      externalDofollowObservedDomains: 1,
      unknownDomains: 1,
      challengeDomains: 1,
      excludedOnlyDomains: 1
    });
    expect(result.families[0]).toMatchObject({
      contract: "cohort:profile_slug",
      strategy: "requires_live_contract",
      domains: 3,
      probeBacklogDomains: 2,
      counts: { external_dofollow_observed: 1, unknown: 1, challenge: 1, non_indexable: 0, nofollow: 0, dead: 1 }
    });
  });

  it("does not credit an unrelated source domain or a redirect that loses the placement surface", () => {
    const result = summarizePublicPlacementOpportunities([
      {
        url: "https://actual.example/read-blog/42",
        finalUrl: "https://actual.example/read-blog/42",
        sourceDomains: ["wrong.example"],
        classification: "external_dofollow_present"
      },
      {
        url: "https://drift.example/profile/alice",
        finalUrl: "https://drift.example/",
        sourceDomains: ["drift.example"],
        classification: "external_dofollow_present"
      }
    ]);

    expect(result.summary).toMatchObject({
      matchedEvidenceRows: 0,
      aliasMismatchRows: 1,
      redirectDriftRows: 1,
      sameHostSourceDomains: 0,
      families: 0
    });
  });

  it("reports unknown input explicitly instead of silently dropping it", () => {
    const result = summarizePublicPlacementOpportunities([
      { url: "https://site.example/profile/a", sourceDomains: ["site.example"], classification: "unsupported" }
    ]);
    expect(result.summary.invalidInputRows).toBe(1);
    expect(result.families).toEqual([]);
  });
});
