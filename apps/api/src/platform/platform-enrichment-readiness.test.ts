import { describe, expect, it } from "vitest";
import { calibrationByBucket, evaluateEnrichmentReadiness, wilsonUsefulRateInterval } from "./platform-enrichment-readiness";

const now = new Date("2026-08-04T00:00:00.000Z");
const base = () => ({ domain: "candidate.example", notes: "examples=https://candidate.example/profile/example Registration URL: https://candidate.example/register", siteStatus: "candidate", automationAllowed: true, requiresCaptcha: false, observations: [], familyUsefulEnrichment: false, transientCooldownMs: 7 * 24 * 60 * 60 * 1000, hasExistingDraft: false, now });

describe("EnrichmentReadinessScore", () => {
  it("never reselects robots-blocked domains", () => {
    const value = evaluateEnrichmentReadiness({ ...base(), observations: [observation({ blockedReason: "robots_blocked" })] });
    expect(value.recommendedMode).toBe("BLOCKED");
    expect(value.eligibleForHttpBatch).toBe(false);
    expect(value.exclusionReasons).toContain("robots_or_policy_blocked");
  });

  it("puts recent DNS/TLS failure into cooldown", () => {
    const value = evaluateEnrichmentReadiness({ ...base(), observations: [observation({ blockedReason: "dns_error" })] });
    expect(value.recommendedMode).toBe("COOLDOWN");
    expect(value.exclusionReasons).toContain("network_cooldown_active");
  });

  it("increases deterministic score for prior useful evidence and family signal", () => {
    const withoutFamily = evaluateEnrichmentReadiness({ ...base(), notes: null, observations: [observation()] });
    const withFamily = evaluateEnrichmentReadiness({ ...base(), notes: null, familyUsefulEnrichment: true, observations: [observation()] });
    expect(withFamily.readinessScore).toBeGreaterThan(withoutFamily.readinessScore);
    expect(withFamily.readinessReasons).toContain("family_cluster_prior_useful_enrichment");
    expect(withFamily.eligibleForHttpBatch).toBe(true);
  });

  it("does not turn a known dynamic ecosystem into an HTTP-ready candidate", () => {
    const value = evaluateEnrichmentReadiness({ ...base(), domain: "large-ecosystem-fixture.example" });
    expect(value.recommendedMode).toBe("BLOCKED");
    expect(value.exclusionReasons).toContain("large_ecosystem_or_bot_wall_risk");
  });

  it("does not infer a family match from a generic auth or placement classification alone", () => {
    const value = evaluateEnrichmentReadiness({ ...base(), familyUsefulEnrichment: false });
    expect(value.readinessReasons).not.toContain("family_cluster_prior_useful_enrichment");
  });

  it("requires a different mode after no useful evidence", () => {
    const value = evaluateEnrichmentReadiness({ ...base(), observations: [observation({ blockedReason: "no_useful_evidence", evidenceCount: 0 })] });
    expect(value.recommendedMode).toBe("BROWSER_REVIEW_REQUIRED");
    expect(value.eligibleForHttpBatch).toBe(false);
  });

  it("allows a degraded active site with an old draft to be researched again", () => {
    const observations = [observation({ blockedReason: "no_useful_evidence", evidenceCount: 0 }), observation()];
    const blocked = evaluateEnrichmentReadiness({ ...base(), siteStatus: "active", hasExistingDraft: true, observations });
    const refresh = evaluateEnrichmentReadiness({ ...base(), siteStatus: "active", hasExistingDraft: true, refreshRequired: true, observations });

    expect(blocked.recommendedMode).toBe("BLOCKED");
    expect(refresh.eligibleForHttpBatch).toBe(true);
    expect(refresh.exclusionReasons).not.toContain("site_status_active");
    expect(refresh.exclusionReasons).not.toContain("existing_ai_draft_not_reenriched_in_http_batch");
    expect(refresh.exclusionReasons).not.toContain("previous_no_useful_evidence_requires_new_mode");
  });

  it("calculates reproducible score calibration buckets", () => {
    expect(calibrationByBucket([{ readinessScore: 60, predictedUsefulProbability: .5, useful: true }, { readinessScore: 60, predictedUsefulProbability: .5, useful: false }])).toContainEqual({ bucket: "50-74", sites: 2, predictedUsefulRate: .5, actualUsefulRate: .5 });
  });

  it("keeps an early zero-success sample visibly uncertain", () => {
    expect(wilsonUsefulRateInterval(0, 3)).toEqual({ lower: 0, upper: .562, confidence: .95 });
  });
});

function observation(input: { blockedReason?: string | null; evidenceCount?: number } = {}) {
  return { observedAt: new Date("2026-08-03T12:00:00.000Z"), blockedReason: input.blockedReason ?? null, evidenceCount: input.evidenceCount ?? 5, httpStatus: input.blockedReason ? null : 200, observedEntrypoints: { login: "/login" }, forms: [{ action: "/login" }], observedTargets: [{ label: "Email" }, { label: "Password" }], redirectHosts: [] };
}
