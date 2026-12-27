import { describe, expect, it } from "vitest";
import { isControlledLearningScenarioRepair, resolveLearningFailurePolicy } from "./learning-failure-policy";

describe("learning failure policy", () => {
  it("requeues infrastructure contention without poisoning a scenario pattern", () => {
    expect(resolveLearningFailurePolicy(null, "A smoke job resource was leased before the job could be queued")).toEqual({
      status: "cooldown",
      errorClass: "resource_contention",
      cooldownMs: 300_000,
      countPatternFailure: false
    });
    expect(resolveLearningFailurePolicy(null, "No available email account for this smoke").countPatternFailure).toBe(false);
  });

  it("keeps scenario and public-link failures attributed to the pattern", () => {
    expect(resolveLearningFailurePolicy("no_profile_fields", "Could not discover profile placement fields")).toMatchObject({
      status: "failed",
      errorClass: "no_profile_fields",
      countPatternFailure: true
    });
    expect(resolveLearningFailurePolicy("public_target_link_missing", "Target link is absent")).toMatchObject({
      status: "failed",
      errorClass: "public_link_missing",
      countPatternFailure: true
    });
  });

  it("uses cooldown for transient site failures and terminal status for policy blockers", () => {
    expect(resolveLearningFailurePolicy("navigation_timeout", "Navigation timeout")).toMatchObject({ status: "cooldown", cooldownMs: 86_400_000 });
    expect(resolveLearningFailurePolicy("auth_wall", "Public posting unavailable behind auth wall")).toMatchObject({ status: "terminal_blocked", cooldownMs: null });
  });

  it("keeps network failures in cooldown without poisoning a scenario pattern", () => {
    expect(resolveLearningFailurePolicy("network_error", "page.goto: net::ERR_NAME_NOT_RESOLVED")).toEqual({
      status: "cooldown",
      errorClass: "network_or_proxy",
      cooldownMs: 3_600_000,
      countPatternFailure: false
    });
  });

  it("allows cooldown reset only for a new controlled scenario repair", () => {
    expect(isControlledLearningScenarioRepair("no_profile_fields", "Could not discover profile fields")).toBe(true);
    expect(isControlledLearningScenarioRepair("auth_redirect", "OAuth route selected")).toBe(true);
    expect(isControlledLearningScenarioRepair("target_link_not_publicly_rendered", "Placed URL does not publicly render the target link")).toBe(true);
    expect(isControlledLearningScenarioRepair("content_mismatch", "Placed URL does not publicly render the target link")).toBe(true);
    expect(isControlledLearningScenarioRepair("target_link_not_found", "Placed URL does not publicly render the target link")).toBe(true);
    expect(isControlledLearningScenarioRepair("network_error", "ERR_NAME_NOT_RESOLVED")).toBe(false);
    expect(isControlledLearningScenarioRepair("captcha_or_bot_check", "CAPTCHA detected")).toBe(false);
  });
});
