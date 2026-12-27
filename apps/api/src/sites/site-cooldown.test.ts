import { describe, expect, it } from "vitest";
import { isCooldownDiagnosticClass, resolveSiteCooldown, resolveSiteCooldownStart, shouldAutoDisableSite, shouldTrackSiteError } from "./site-cooldown";

const now = new Date("2026-06-29T08:00:00.000Z");
const policy = {
  siteCooldownMinutes: 30,
  siteCooldownFailureThreshold: 2
};

describe("site cooldown policy", () => {
  it("activates cooldown for repeated access/rate-limit failures", () => {
    const decision = resolveSiteCooldown({
      diagnosticClass: "access_or_rate_limit",
      errorStreak: 2,
      policy,
      now
    });

    expect(decision).toMatchObject({
      applies: true,
      threshold: 2,
      disabledUntil: new Date("2026-06-29T08:30:00.000Z")
    });
    expect(decision.reason).toContain("access_or_rate_limit");
  });

  it("does not cooldown on the first matching failure", () => {
    expect(
      resolveSiteCooldown({
        diagnosticClass: "network_or_proxy",
        errorStreak: 1,
        policy,
        now
      })
    ).toMatchObject({ applies: false, disabledUntil: null });
  });

  it("ignores non-cooldown diagnostic classes", () => {
    expect(isCooldownDiagnosticClass("selector_changed")).toBe(false);
    expect(isCooldownDiagnosticClass("captcha_or_bot_check")).toBe(true);
    expect(isCooldownDiagnosticClass("network_or_proxy")).toBe(true);
  });

  it("reports active start cooldown with retry delay", () => {
    expect(resolveSiteCooldownStart(new Date("2026-06-29T08:00:10.000Z"), now)).toEqual({
      active: true,
      retryAfterMs: 10_000
    });
    expect(resolveSiteCooldownStart(new Date("2026-06-29T07:59:59.000Z"), now)).toEqual({
      active: false,
      retryAfterMs: 0
    });
  });

  it("does not turn a candidate draft defect into a site failure streak", () => {
    expect(
      shouldTrackSiteError({
        candidateExperiment: true,
        finalStatus: "manual_review",
        diagnosticClass: "no_profile_fields"
      })
    ).toBe(false);
    expect(shouldAutoDisableSite({ candidateExperiment: true, errorStreak: 9 })).toBe(false);
  });

  it("still cools down candidate experiments for real access failures", () => {
    expect(
      shouldTrackSiteError({
        candidateExperiment: true,
        finalStatus: "manual_review",
        diagnosticClass: "captcha_or_bot_check"
      })
    ).toBe(true);
  });
});
