import { describe, expect, it } from "vitest";
import { buildDiscoveryExclusionUpdatePayload, canManageDiscoveryExclusions } from "../discovery-exclusions";
import { discoveryRunActions, discoveryRunAhrefsLimit, isDiscoveryCandidateTransferred, parseDiscoveryTab, resolveDiscoveryRunId } from "../discovery-view-model";
import { canAccept, formatAhrefsUsage, formatDiscoveryReason, formatRecordEntryValue, summarizeCandidates } from "./display";
import { DEFAULT_CANDIDATE_FILTERS, filterCandidates, selectRunCandidates } from "./filters";
import { buildCreateRunPayload, DEFAULT_RUN_FORM, selectFormProject } from "./run-form";
import type { DiscoveryCandidate, DiscoveryRun } from "./types";

export function candidate(id: string, overrides: Partial<DiscoveryCandidate> = {}): DiscoveryCandidate {
  return { id, runId: "run-a", url: `https://${id}.example/`, normalizedUrl: `https://${id}.example/`, domain: `${id}.example`, source: "manual", status: "technical_passed", stage: "technical_filter", createdAt: "2026-09-01T12:00:00Z", ...overrides };
}
export function run(overrides: Partial<DiscoveryRun> = {}): DiscoveryRun {
  return { id: "run-a", name: "Run A", status: "completed", topics: ["forums"], language: "en", targetUrl: "https://example.com/", sources: ["manual"], generatedQueries: [], createdAt: "2026-09-01T12:00:00Z", ...overrides };
}

describe("Discovery page extraction contracts", () => {
  it("serializes the exact safe default create request", () => {
    expect(JSON.parse(JSON.stringify(buildCreateRunPayload({ ...DEFAULT_RUN_FORM }, false)))).toEqual({
      topics: ["linkbuilding forums"], language: "en", region: "us", targetUrl: "https://example.com/", anchor: "VeriFlow",
      sources: ["manual", "serper"], manualText: "", limits: { maxUrls: 100, maxDomains: 100, ahrefsLimit: 0 },
      filters: { seo: { minDomainRating: 10, minOrganicTraffic: 100 } }, respectRobots: true, dryRun: true, startImmediately: false
    });
  });
  it("preserves explicit limits, zero SEO metrics and operator choices without inventing fields", () => {
    const payload = buildCreateRunPayload({ ...DEFAULT_RUN_FORM, maxUrls: 500, maxDomains: 1, ahrefsAuto: true, ahrefsLimit: 100, minDomainRating: "0", minUrlRating: "12.5", allowedTopCountries: " US, GB ", dryRun: false, respectRobots: false, topics: " a, b\n c ", manualText: "https://manual.example/" }, true);
    expect(payload).toMatchObject({ topics: ["a", "b", "c"], limits: { maxUrls: 500, maxDomains: 1, ahrefsLimit: 100 }, filters: { seo: { minDomainRating: 0, minUrlRating: 12.5, allowedTopCountries: "US, GB" } }, dryRun: false, respectRobots: false, startImmediately: true });
    expect(payload).not.toHaveProperty("ahrefsAuto");
    expect(buildCreateRunPayload({ ...DEFAULT_RUN_FORM, ahrefsLimit: 99 }, false).limits.ahrefsLimit).toBe(0);
  });
  it("only replaces project-derived name and URL", () => {
    const projects = [{ id: "p", number: "P-1", targetUrl: "https://project.example/" }];
    expect(selectFormProject({ ...DEFAULT_RUN_FORM }, "p", projects)).toMatchObject({ projectId: "p", name: "Discovery P-1", targetUrl: "https://project.example/" });
    expect(selectFormProject({ ...DEFAULT_RUN_FORM, name: "My draft", targetUrl: "https://custom.example/" }, "p", projects)).toMatchObject({ name: "My draft", targetUrl: "https://custom.example/" });
  });
  it("filters only the selected run, preserves order and leaves the source untouched", () => {
    const rows = [candidate("old"), candidate("other", { runId: "run-b" }), candidate("new", { createdAt: "2026-09-02T12:00:00Z", ahrefsMetrics: { domainRating: 0 } })];
    expect(filterCandidates(selectRunCandidates(rows, "run-a"), DEFAULT_CANDIDATE_FILTERS).map((row) => row.id)).toEqual(["new", "old"]);
    expect(filterCandidates(rows, { ...DEFAULT_CANDIDATE_FILTERS, ahrefs: "checked", search: "Тех. пройдено" }).map((row) => row.id)).toEqual(["new"]);
    expect(rows.map((row) => row.id)).toEqual(["old", "other", "new"]);
    expect(selectRunCandidates(rows, null)).toEqual([]);
  });
  it("keeps run totals separate from the currently visible subset", () => {
    expect(summarizeCandidates([candidate("one")], 0, run({ stats: { totalCandidates: 10, byStatus: { technical_passed: 7, intake_created: 2, rejected: 1 } } }))).toEqual({ total: 10, visible: 0, accepted: 2, review: 0, rejected: 1 });
  });
  it("uses real policy owners rather than a test copy", () => {
    const owner = run({ capabilities: { canRepeat: false, canStart: false, canCancel: false, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 } });
    expect(discoveryRunActions(owner, [candidate("a")])).toEqual({ start: false, repeat: false, cancel: false, retry: false, ahrefs: false, export: false });
    expect(discoveryRunAhrefsLimit({})).toBe(0);
    expect(canManageDiscoveryExclusions("viewer")).toBe(false);
    expect(buildDiscoveryExclusionUpdatePayload(" reason ", "")).toEqual({ reason: "reason", expiresAt: null });
    expect(canAccept(candidate("accepted", { status: "accepted" }))).toBe(true);
    expect(canAccept(candidate("transferred", { status: "intake_created" }))).toBe(false);
    expect(isDiscoveryCandidateTransferred("manual_review")).toBe(false);
    expect(parseDiscoveryTab("unknown")).toBe("candidates");
    expect(resolveDiscoveryRunId([run(), run({ id: "run-b" })], "run-b", "run-a")).toBe("run-b");
  });
  it("keeps unknown labels and genuine zero usage visible", () => {
    expect(formatDiscoveryReason("future_reason")).toBe("future_reason");
    expect(formatRecordEntryValue("captcha", false)).toBe("Нет");
    expect(formatRecordEntryValue("status", "created")).toBe("Создан");
    expect(formatAhrefsUsage({ unitsUsageApiKey: 0, unitsLimitApiKey: null })).toBe("0 / ∞");
    expect(formatAhrefsUsage()).toBe("—");
  });
});
