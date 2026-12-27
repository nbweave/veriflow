import { describe, expect, it } from "vitest";
import {
  summarizeScenarioFamilyCensus,
  type ScenarioFamilyCensusCandidate,
  type ScenarioFamilyCensusPattern
} from "./scenario-family-census";

describe("scenario family census", () => {
  it("deduplicates domain representatives and summarizes a verified family without writes", () => {
    const now = new Date("2026-07-15T12:00:00.000Z");
    const candidates = Array.from({ length: 12 }, (_, index) => candidate(`candidate-${index}`, `site-${index}.example`, now));
    candidates[0].status = "failed";
    candidates[0].testStatus = "failed";
    candidates[0].analysis = analysis(now, "2026-07-15T10:00:00.000Z", ["missing_link"]);
    const fresherDuplicate = {
      ...candidate("candidate-0-fresh", "site-0.example", now),
      status: "manual_review",
      testStatus: "manual_review",
      analysis: analysis(now, "2026-07-15T11:00:00.000Z", ["captcha", "missing_link"])
    };
    const pattern: ScenarioFamilyCensusPattern = {
      id: "pattern-1",
      fingerprint: "buddypress:profile:email_password",
      placementType: "profile",
      status: "active",
      successCount: 3,
      successfulDomains: ["one.example", "two.example", "three.example"],
      failureCount: 1,
      failedDomains: ["failed.example"],
      lastErrorClass: "captcha"
    };

    const report = summarizeScenarioFamilyCensus([...candidates, fresherDuplicate], [pattern], now);

    expect(report.counts).toMatchObject({
      candidateRows: 13,
      representativeDomains: 12,
      duplicateDomainRows: 1,
      families: 1,
      verifiedExpansionFamilies: 1
    });
    expect(report.families[0]).toMatchObject({
      fingerprint: "buddypress:profile:email_password",
      placementType: "profile",
      mode: "verified_expansion",
      uniqueDomainCount: 12,
      limits: { maxBatchSize: 25, maxConcurrency: 6 },
      statuses: {
        candidate: { added: 11, manual_review: 1 },
        test: { not_started: 11, manual_review: 1 },
        preflight: { viable: 12 }
      },
      blockers: { missing_link: 1, captcha: 1 },
      pattern: {
        status: "active",
        successCount: 3,
        verifiedDomainCount: 3,
        verifiedDomains: ["one.example", "three.example", "two.example"]
      }
    });
    expect(report.families[0].candidates).toHaveLength(10);
    expect(report.families[0].candidates.find((item) => item.domain === "site-0.example")).toMatchObject({
      id: "candidate-0-fresh",
      blockers: ["captcha", "missing_link"]
    });
  });

  it("keeps generic domains as separate individual families and marks stale preflight evidence", () => {
    const now = new Date("2026-07-15T12:00:00.000Z");
    const first = candidate("first", "first.example", now, false);
    first.analysis = analysis(now, "2025-01-01T00:00:00.000Z", [], false);
    const second = candidate("second", "second.example", now, false);

    const report = summarizeScenarioFamilyCensus([first, second], [], now);

    expect(report.counts).toMatchObject({ families: 2, individualFamilies: 2, reusableFamilies: 0 });
    expect(report.families.map((family) => family.mode)).toEqual(["individual", "individual"]);
    expect(report.families.flatMap((family) => Object.keys(family.statuses.preflight))).toContain("stale:viable");
  });
});

function candidate(id: string, domain: string, now: Date, buddypress = true): ScenarioFamilyCensusCandidate {
  return {
    id,
    domain,
    url: `https://${domain}/register`,
    status: "added",
    testStatus: "not_started",
    analysis: buddypress ? analysis(now, now.toISOString(), []) : analysis(now, now.toISOString(), [], false),
    draftSchema: null,
    site: { status: "candidate" },
    scenario: {
      status: "candidate",
      lastSmokeStatus: null,
      schema: buddypress
        ? { workbookExampleUrls: [`https://${domain}/members/demo`] }
        : { workbookExampleUrls: [`https://${domain}/article/demo`] }
    }
  };
}

function analysis(_now: Date, checkedAt: string, blockers: string[], buddypress = true) {
  return {
    ...(buddypress ? { pageTitle: "WordPress BuddyPress" } : {}),
    learningPreflight: {
      version: 1,
      status: "viable",
      score: 80,
      checkedAt,
      reason: "test",
      signals: []
    },
    registrationMap: {
      mode: "registration",
      fields: { email: { source: "detected" }, password: { source: "detected" } },
      blockers: blockers.map((type) => ({ type }))
    }
  };
}
