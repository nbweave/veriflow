import { describe, expect, it } from "vitest";
import {
  buildPromotionPublicEvidence,
  isSearchResultPlacementUrl,
  resolveSiteLearningRunnerTickPlan,
  resolveLearningPlacementExecutionSchema
} from "./site-learning-runner.service";
import { hasCoherentSitePublicLinkEvidence } from "./site-public-evidence";

describe("learning delayed placement URL guard", () => {
  it.each([
    "https://directory.example/search/?q=https%3A%2F%2Ftarget.example",
    "https://directory.example/search-results/target",
    "https://directory.example/?query=target"
  ])("rejects search-result URL %s", (url) => {
    expect(isSearchResultPlacementUrl(url)).toBe(true);
  });

  it("allows a durable public profile URL", () => {
    expect(isSearchResultPlacementUrl("https://directory.example/profile/alice/")).toBe(false);
  });

  it("rejects malformed placement URLs", () => {
    expect(isSearchResultPlacementUrl("not-a-public-url")).toBe(true);
  });
});

describe("usable promotion public evidence", () => {
  it.each(["public_nofollow", "non_indexable"] as const)("preserves usable classification %s", (classification) => {
    expect(buildPromotionPublicEvidence(classification, "verified")).toMatchObject({
      publicLinkClass: classification,
      publicLinkReason: "verified"
    });
  });

  it("rejects blocked evidence", () => {
    expect(() => buildPromotionPublicEvidence("blocked", "missing")).toThrow(/unusable public-link classification/);
  });

  it.each(["authenticated placement", "learning attempt"])(
    "uses one exact verification timestamp for %s Site and Placement evidence",
    () => {
      const verifiedAt = new Date("2026-07-16T18:30:00.000Z");
      const evidence = buildPromotionPublicEvidence("strict_dofollow", "verified", verifiedAt);
      const site = {
        id: "site-1",
        domain: "publisher.example",
        ...evidence,
        publicLinkSourceJobId: "job-1",
        scenarios: [{
          id: "scenario-1",
          status: "active",
          lastSmokeStatus: "succeeded",
          lastSmokeJobId: "job-1",
          lastSmokeAt: verifiedAt
        }],
        publicLinkSourceJob: {
          id: "job-1",
          siteId: "site-1",
          status: "succeeded",
          selectionReason: "active_scenario:scenario-1",
          placement: {
            jobId: "job-1",
            siteId: "site-1",
            placedUrl: "https://publisher.example/post/1",
            status: "succeeded",
            ...evidence
          }
        }
      };

      expect(site.publicLinkVerifiedAt).toBe(site.publicLinkSourceJob.placement.publicLinkVerifiedAt);
      expect(hasCoherentSitePublicLinkEvidence(site)).toBe(true);
    }
  );
});

describe("learning-wave write admission", () => {
  it("rejects pre-auth and fallback placement selectors", () => {
    expect(resolveLearningPlacementExecutionSchema({
      siteUrl: "https://site.example/",
      draftSchema: { kind: "playwright_steps", steps: [{ action: "followPlacementInstructions" }] },
      analysis: {
        registrationMap: {
          fields: {
            description: { selector: "textarea", source: "fallback" },
            link: { selector: "input[type=url]", source: "fallback" }
          }
        }
      }
    })).toBeNull();
  });

  it("uses exact authenticated selectors instead of runtime discovery", () => {
    const schema = resolveLearningPlacementExecutionSchema({
      siteUrl: "https://site.example/",
      draftSchema: null,
      analysis: {
        registrationProbe: {
          status: "registered",
          profileUrl: "https://site.example/profile/owner",
          assignedUsername: "owner",
          evidence: {
            navigation: [{ text: "My profile", href: "https://site.example/profile/owner" }]
          }
        },
        authenticatedPlacementMap: {
          status: "selectors_observed",
          profileUrl: "https://site.example/settings/profile",
          fields: {
            description: { source: "authenticated_evidence", selector: "#bio" },
            link: { source: "authenticated_evidence", selector: "#website" }
          },
          controls: {
            submit: { source: "authenticated_evidence", selector: "button[type='submit']" }
          }
        }
      }
    });

    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "#bio", value: "{{description}}" },
      { action: "fill", selector: "#website", value: "{{targetUrl}}" }
    ]));
    expect(JSON.stringify(schema)).not.toContain("followPlacementInstructions");
  });
});

describe("site learning runner tick plan", () => {
  it("permanently retires learning writes while keeping public verification on", () => {
    expect(resolveSiteLearningRunnerTickPlan({})).toEqual({
      learningWavesEnabled: false,
      authenticatedPlacementVerificationEnabled: true
    });
    expect(resolveSiteLearningRunnerTickPlan({ LEGACY_EXECUTOR_ENABLED: "true" })).toEqual({
      learningWavesEnabled: false,
      authenticatedPlacementVerificationEnabled: true
    });
  });

  it("does not let retired learning or verification env gates change the plan", () => {
    expect(resolveSiteLearningRunnerTickPlan({
      LEARNING_WAVES_ENABLED: "true",
      AUTHENTICATED_PLACEMENT_VERIFICATION_ENABLED: "false"
    })).toEqual({
      learningWavesEnabled: false,
      authenticatedPlacementVerificationEnabled: true
    });
    expect(resolveSiteLearningRunnerTickPlan({
      LEGACY_EXECUTOR_ENABLED: "true",
      LEARNING_WAVES_ENABLED: "false",
      AUTHENTICATED_PLACEMENT_VERIFICATION_ENABLED: "false"
    })).toEqual({
      learningWavesEnabled: false,
      authenticatedPlacementVerificationEnabled: true
    });
  });
});
