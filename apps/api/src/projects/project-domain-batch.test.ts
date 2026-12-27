import { describe, expect, it } from "vitest";
import type { DomainBatchPlan } from "@veriflow/shared";
import { domainBatchBrief, domainPlanHash, normalizeDomainBatchInput, parseDomainBatchPlan } from "./project-domain-batch";

describe("domain batch composition", () => {
  it("rejects duplicate normalized domains and foreign fields instead of silently changing the party", () => {
    expect(() => normalizeDomainBatchInput({ entries: [{ domain: "EXAMPLE.COM", targetLinkId: "t1" }, { domain: "www.example.com", targetLinkId: "t2" }] })).toThrow("DUPLICATE_DOMAIN");
    expect(() => normalizeDomainBatchInput({ entries: [{ domain: "example.com", targetLinkId: "t1" }], maxRegistrationSubmissions: 100 })).toThrow("UNKNOWN_FIELD");
  });
  it.each(["https://example.com", "example.com/path", "user@example.com", "127.0.0.1", "example.com:443"])("rejects URL or non-domain input %s", (domain) => {
    expect(() => normalizeDomainBatchInput({ entries: [{ domain, targetLinkId: "t1" }] })).toThrow("INVALID_DOMAIN");
  });
  it("preserves explicit target order and rejects non-finite or excessive budgets", () => {
    const entries = [{ domain: "b.example.com", targetLinkId: "t2" }, { domain: "a.example.com", targetLinkId: "t1" }];
    expect(normalizeDomainBatchInput({ entries }).entries).toEqual(entries);
    for (const executionBudgetUsd of [NaN, Infinity, 0, 6, .001]) expect(() => normalizeDomainBatchInput({ entries, executionBudgetUsd })).toThrow("INVALID_executionBudgetUsd");
  });
  it("survives JSONB key ordering but detects a changed target or budget", () => {
    const plan = fixturePlan();
    const reorder = (value: any): any => Array.isArray(value) ? value.map(reorder) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => b.localeCompare(a)).map(([key, item]) => [key, reorder(item)])) : value;
    expect(parseDomainBatchPlan(reorder(plan))).toEqual(plan);
    expect(parseDomainBatchPlan({ ...plan, maximumUsd: 9 })).toBeNull();
    expect(parseDomainBatchPlan({ ...plan, rows: [{ ...plan.rows[0], targetUrl: "https://changed.example" }] })).toBeNull();
  });
  it("exports exact assignments and marks research as unproven", () => {
    const markdown = domainBatchBrief(fixturePlan());
    expect(markdown).toContain("Требуется исследование");
    expect(markdown).toContain("https://target.example");
    expect(markdown).toContain("бренд\\|тест");
    expect(markdown).toContain("исторические размещения не считаются успехом");
  });
});

function fixturePlan(): DomainBatchPlan {
  const unsigned = { schemaVersion: "project-domain-plan/v1" as const, projectId: "p1", projectNumber: "PLAN-20",
    projectUpdatedAt: "2026-09-07T01:00:00.000Z", placementPolicy: "strict_only",
    input: normalizeDomainBatchInput({ entries: [{ domain: "example.com", targetLinkId: "t1" }] }),
    maximumUsd: .78, rows: [{ slot: 0, siteId: "s1", domain: "example.com", targetLinkId: "t1", targetUrl: "https://target.example", anchor: "бренд|тест",
      linkFormat: "plain_url", historyCount: 2, account: "fresh", route: "RESEARCH_REQUIRED" as const, routeRef: null, researchMaxUsd: .52, executionMaxUsd: .26, blockers: [] }] };
  return { ...unsigned, previewHash: domainPlanHash(unsigned) };
}
