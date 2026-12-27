import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoveryExclusionExpiryState, expiryInputToIso, expiryIsoToInput } from "../discovery-exclusions";
import { discoveryRunCounts, displayMetric, formatAhrefsUsage, formatOptionalMetric, formatRecordValue, summarizeCandidates, toDateInputValue } from "./display";
import { DEFAULT_CANDIDATE_FILTERS, filterCandidates } from "./filters";
import type { DiscoveryCandidate, DiscoveryRun } from "./types";

const run: DiscoveryRun = { id: "run-a", name: "Run A", status: "completed", topics: ["forums"], language: "en", targetUrl: "https://example.com/", sources: ["manual"], generatedQueries: [], createdAt: "2026-09-01T12:00:00Z" };
const candidate: DiscoveryCandidate = { id: "a", runId: "run-a", url: "https://a.example/", normalizedUrl: "https://a.example/", domain: "a.example", source: "manual", status: "technical_passed", stage: "technical_filter", createdAt: "2026-09-13T23:30:00Z" };

describe("known, partial and missing display statistics", () => {
  it("does not present missing reads/stats as zero", () => {
    expect(discoveryRunCounts()).toEqual({ total: undefined, passed: undefined, accepted: undefined, review: undefined, rejected: undefined });
    expect(discoveryRunCounts(run).total).toBeUndefined();
    expect(summarizeCandidates(undefined, 0, run).accepted).toBeUndefined();
  });
  it("preserves a genuine empty list and complete sparse zero counts", () => {
    const empty = { total: 0, passed: 0, accepted: 0, review: 0, rejected: 0 };
    expect(discoveryRunCounts(run, [])).toEqual(empty);
    expect(discoveryRunCounts({ ...run, stats: { totalCandidates: 0, byStatus: {} } })).toEqual(empty);
    expect(discoveryRunCounts({ ...run, _count: { candidates: 0 } })).toEqual(empty);
  });
  it("does not extrapolate a returned subset into run-wide status totals", () => {
    const partial = discoveryRunCounts({ ...run, _count: { candidates: 10 } }, [candidate]);
    expect(partial.total).toBe(10);
    expect(partial.passed).toBeUndefined();
    expect(partial.accepted).toBeUndefined();
    expect(summarizeCandidates([candidate], 0, { ...run, _count: { candidates: 10 } }).visible).toBe(0);
  });
  it("retains complete sparse server counts even when the table has a smaller subset", () => {
    expect(discoveryRunCounts({ ...run, stats: { totalCandidates: 10, byStatus: { technical_passed: 7, intake_created: 2, rejected: 1 } } }, [candidate])).toEqual({ total: 10, passed: 7, accepted: 2, review: 0, rejected: 1 });
  });
  it("does not turn absent keys in a partial status map into asserted zero", () => {
    const counts = discoveryRunCounts({ ...run, stats: { totalCandidates: 10, byStatus: { technical_passed: 2 } } });
    expect(counts.passed).toBe(2);
    expect(counts.review).toBeUndefined();
    expect(counts.accepted).toBeUndefined();
    expect(counts.rejected).toBeUndefined();
  });
  it("uses a complete candidate response when status stats are absent or incomplete", () => {
    expect(discoveryRunCounts(run, [candidate])).toEqual({ total: 1, passed: 1, accepted: 0, review: 0, rejected: 0 });
    expect(discoveryRunCounts({ ...run, stats: { totalCandidates: 1, byStatus: {} } }, [candidate]).passed).toBe(1);
  });
  it("does not assert totals from inconsistent status statistics", () => {
    const counts = discoveryRunCounts({ ...run, stats: { totalCandidates: 1, byStatus: { accepted: 3 } } });
    expect(counts.accepted).toBeUndefined();
    expect(counts.review).toBeUndefined();
  });
  it("keeps unavailable metric, genuine zero, unlimited quota and unknown quota distinct", () => {
    expect(displayMetric(undefined)).toBe("—");
    expect(displayMetric(NaN)).toBe("—");
    expect(displayMetric(0)).toBe(0);
    expect(formatOptionalMetric(undefined)).toBe("—");
    expect(formatOptionalMetric(0)).toBe("0");
    expect(formatRecordValue(Infinity)).toBe("—");
    expect(formatAhrefsUsage()).toBe("—");
    expect(formatAhrefsUsage({ unitsUsageApiKey: 0, unitsLimitApiKey: null })).toBe("0 / ∞");
    expect(formatAhrefsUsage({ unitsUsageApiKey: 0 })).toBe("0 / ?");
  });
});

describe("browser-local date and existing expiry presentation", () => {
  const previousTimezone = process.env.TZ;
  beforeAll(() => { process.env.TZ = "Europe/London"; });
  afterAll(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  it("matches the displayed local date across UTC midnight", () => {
    expect(toDateInputValue(candidate.createdAt)).toBe("2026-09-14");
    expect(filterCandidates([candidate], { ...DEFAULT_CANDIDATE_FILTERS, date: "2026-09-14" })).toEqual([candidate]);
    expect(filterCandidates([candidate], { ...DEFAULT_CANDIDATE_FILTERS, date: "2026-09-13" })).toEqual([]);
    expect(toDateInputValue("not-a-date")).toBe("");
  });
  it("round-trips valid local expiry input through the unchanged policy owner", () => {
    expect(expiryIsoToInput("2026-09-13T23:30:00.000Z")).toBe("2026-09-14T00:30");
    expect(expiryInputToIso("2026-09-14T00:30")).toBe("2026-09-13T23:30:00.000Z");
    expect(expiryInputToIso("")).toBeNull();
    const now = Date.parse("2026-09-13T23:30:00Z");
    expect(discoveryExclusionExpiryState(null, now)).toBe("permanent");
    expect(discoveryExclusionExpiryState("2026-09-13T23:30:00Z", now)).toBe("expired");
    expect(discoveryExclusionExpiryState("invalid", now)).toBe("expired");
  });
});
