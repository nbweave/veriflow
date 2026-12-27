import { describe, expect, it } from "vitest";
import {
  authenticatedPlacementActivationBlockReason,
  authenticatedPlacementDueWhere,
  authenticatedPlacementEvidenceFailure,
  authenticatedPlacementFamilyEvidence,
  authenticatedPlacementLegacyBackfillJobIds,
  resolveAuthenticatedPlacementCandidate
} from "./site-learning-runner.service";
import {
  authenticatedPlacementSiteClaimMatches,
  readAuthenticatedPlacementSiteClaim,
  withAuthenticatedPlacementSiteClaim
} from "./authenticated-placement-status";

describe("authenticated placement delayed verification", () => {
  it("pins a fresh canary to the exact approved site state", () => {
    const updatedAt = new Date("2026-07-16T08:00:00.000Z");
    const schema = withAuthenticatedPlacementSiteClaim(
      { kind: "playwright_steps", steps: [] },
      { status: "manual_review", updatedAt }
    );

    expect(readAuthenticatedPlacementSiteClaim(schema)).toEqual({ status: "manual_review", updatedAt });
    expect(authenticatedPlacementSiteClaimMatches(
      { status: "manual_review", updatedAt },
      { status: "manual_review", updatedAt }
    )).toBe(true);
    expect(authenticatedPlacementSiteClaimMatches(
      { status: "manual_review", updatedAt: new Date(updatedAt.getTime() + 1) },
      { status: "manual_review", updatedAt }
    )).toBe(false);
    expect(() => withAuthenticatedPlacementSiteClaim({}, { status: "archived", updatedAt })).toThrow(/cannot be captured/);
  });

  it("derives one stable DLE family from the exact authenticated scenario", () => {
    const result = authenticatedPlacementFamilyEvidence(
      {
        url: "https://dle.example/",
        analysis: {
          registrationProbe: { registrationAdapter: "dle_fresh_login_resume_v1" },
          registrationMap: {
            registrationUrl: "https://dle.example/index.php?do=register",
            fields: { email: { selector: "input[name='email']" }, password: { selector: "input[name='password1']" } }
          }
        }
      },
      {
        kind: "playwright_steps",
        steps: [
          { action: "fill", selector: "textarea[name='info']", value: "{{description}}\n{{bbcodeLink}}" },
          { action: "fill", selector: "textarea[name='signature']", value: "{{bbcodeLink}}" },
          { action: "submitDleProfile" },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      },
      "https://dle.example/user/veriflow/"
    );

    expect(result).toMatchObject({
      family: { fingerprint: "dle_profile:profile:email_password", placementType: "profile" },
      recipe: {
        fingerprint: "dle_profile:profile:email_password",
        placementType: "profile",
        source: "workbook_example"
      }
    });
    expect(result?.recipe).not.toHaveProperty("publicUrlExamples");
    expect(result?.recipe).not.toHaveProperty("domainAliases");
  });

  it("prefers the candidate draft recipe and makes it domain-neutral", () => {
    const result = authenticatedPlacementFamilyEvidence(
      {
        url: "https://dle.example/",
        analysis: {
          registrationProbe: { registrationAdapter: "dle_fresh_login_resume_v1" },
          registrationMap: { registrationUrl: "https://dle.example/index.php?do=register" }
        },
        draftSchema: {
          placementRecipe: {
            version: 2,
            source: "platform_pattern",
            confidence: 0.86,
            editUrls: ["https://dle.example/profile/edit", "https://external.example/edit"],
            publicUrlExamples: ["https://dle.example/user/owner/"],
            publicUrlPattern: "https://external.example/user/{owner}",
            domainAliases: ["dle.example"]
          }
        }
      },
      { kind: "playwright_steps", steps: [{ action: "submitDleProfile" }] },
      "https://dle.example/user/veriflow/"
    );

    expect(result?.recipe).toMatchObject({
      source: "platform_pattern",
      confidence: 0.86,
      editUrls: ["/profile/edit"]
    });
    expect(result?.recipe).not.toHaveProperty("publicUrlExamples");
    expect(result?.recipe).not.toHaveProperty("domainAliases");
    expect(result?.recipe).not.toHaveProperty("publicUrlPattern");
  });

  it("classifies an authenticated profile editor scenario as profile from generic evidence", () => {
    const result = authenticatedPlacementFamilyEvidence(
      {
        url: "https://profiles.example/register",
        analysis: {
          registrationMap: { fields: { email: {}, password: {} } },
          registrationProbe: { assignedUsername: "veriflowuser" },
          sitePreparation: {
            placement: { placementType: "profile" }
          },
          authenticatedPlacementMap: {
            status: "selectors_observed",
            profileUrl: "https://profiles.example/settings/profile",
            fields: {
              link: { selector: "#website" },
              description: { selector: "#bio" }
            },
            navigation: [{ text: "View profile", href: "/u/veriflowuser" }]
          }
        }
      },
      {
        kind: "playwright_steps",
        authenticatedPlacementCanaryMode: "profile",
        steps: [
          { action: "goto", url: "https://profiles.example/settings/profile" },
          { action: "fill", selector: "#bio", value: "{{description}}" },
          { action: "fill", selector: "#website", value: "{{targetUrl}}" },
          { action: "click", selector: "button[type='submit']" },
          { action: "goto", url: "https://profiles.example/u/veriflowuser" }
        ]
      },
      "https://profiles.example/u/veriflowuser"
    );

    expect(result).toMatchObject({
      family: { fingerprint: "generic@profiles.example:profile:email_password", placementType: "profile" },
      recipe: {
        fingerprint: "generic@profiles.example:profile:email_password",
        placementType: "profile"
      }
    });
  });

  it("accepts only an exact candidate, scenario, job, placement and normalized domain chain", () => {
    const scenario = { id: "scenario-1", siteId: "site-1", lastSmokeJobId: "job-1" };
    const candidate = { id: "candidate-1", siteId: "site-1", scenarioId: "scenario-1", domain: "www.dle.example" };
    const job = {
      id: "job-1",
      siteId: "site-1",
      status: "succeeded",
      targetLink: { url: "https://target.example/test" },
      site: { domain: "dle.example" },
      placement: {
        jobId: "job-1",
        siteId: "site-1",
        status: "succeeded",
        placedUrl: "https://dle.example/user/veriflow/"
      }
    };

    expect(authenticatedPlacementEvidenceFailure({ scenario, candidate, job, smokeScenarioId: "scenario-1" })).toBeNull();
    expect(authenticatedPlacementEvidenceFailure({
      scenario,
      candidate: { ...candidate, scenarioId: "scenario-other" },
      job,
      smokeScenarioId: "scenario-1"
    })).toBe("Authenticated placement candidate does not match the smoke scenario");
    expect(authenticatedPlacementEvidenceFailure({
      scenario,
      candidate,
      job: { ...job, placement: { ...job.placement, placedUrl: "", status: "succeeded" } },
      smokeScenarioId: "scenario-1"
    })).toBe("Authenticated placement row is missing or does not match the job");
    expect(authenticatedPlacementEvidenceFailure({
      scenario,
      candidate,
      job: { ...job, placement: { ...job.placement, placedUrl: "https://external.example/user/veriflow/" } },
      smokeScenarioId: "scenario-1"
    })).toBe("Authenticated placement URL belongs to another domain");
  });

  it("resolves one reconciled scenario candidate only through the exact historical job id", () => {
    const canonical = { id: "candidate-new", jobIds: ["job-1"] };
    expect(resolveAuthenticatedPlacementCandidate(
      [canonical],
      "candidate-old",
      "job-1"
    )).toBe(canonical);
    expect(resolveAuthenticatedPlacementCandidate(
      [canonical, { id: "candidate-other", jobIds: ["job-1"] }],
      "candidate-old",
      "job-1"
    )).toBeUndefined();
    expect(resolveAuthenticatedPlacementCandidate(
      [canonical],
      "candidate-old",
      "job-other"
    )).toBeUndefined();
  });

  it("keeps legacy backfill default-off, exact and bounded", () => {
    expect(authenticatedPlacementLegacyBackfillJobIds(undefined)).toEqual([]);
    expect(authenticatedPlacementLegacyBackfillJobIds("job-2, job-1\njob-2")).toEqual(["job-2", "job-1"]);
    expect(authenticatedPlacementLegacyBackfillJobIds(
      Array.from({ length: 25 }, (_, index) => `job-${index}`).join(",")
    )).toHaveLength(20);
  });

  it("reclaims only stale verifying leases and blocks unsafe legacy activation", () => {
    const now = new Date("2026-07-15T12:00:00.000Z");
    expect(authenticatedPlacementDueWhere(now)).toMatchObject({
      OR: [
        { lastSmokeStatus: "awaiting_verification", lastSmokeAt: { lte: new Date("2026-07-15T11:45:00.000Z") } },
        { lastSmokeStatus: "verifying", lastSmokeAt: { lte: new Date("2026-07-15T11:50:00.000Z") } }
      ]
    });
    expect(authenticatedPlacementActivationBlockReason({
      status: "candidate",
      site: { status: "active", automationAllowed: false }
    }, true)).toBe("Legacy site has automation disabled");
    expect(authenticatedPlacementActivationBlockReason({
      status: "candidate",
      site: { status: "archived", automationAllowed: true }
    })).toContain("archived");
    expect(authenticatedPlacementActivationBlockReason({
      status: "candidate",
      site: { status: "placement_only", automationAllowed: false }
    })).toBeNull();
    expect(authenticatedPlacementActivationBlockReason({
      status: "candidate",
      site: { status: "manual_review", automationAllowed: false }
    })).toBeNull();
    expect(authenticatedPlacementActivationBlockReason({
      status: "candidate",
      site: { status: "placement_only", automationAllowed: true }
    }, true)).toContain("placement_only");
    expect(authenticatedPlacementActivationBlockReason({
      status: "manual_review",
      site: { status: "candidate", automationAllowed: true }
    })).toContain("Scenario status manual_review");
  });
});
