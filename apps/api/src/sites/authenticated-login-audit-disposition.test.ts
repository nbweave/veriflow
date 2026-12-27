import { describe, expect, it } from "vitest";
import {
  canSupersedeAuthenticatedLoginAutomationDisposition,
  deriveAuthenticatedLoginAutomationDisposition,
  isAutomaticAuthenticatedLoginAdmissionEligible,
  readAuthenticatedLoginAutomationDisposition,
  withAuthenticatedLoginAutomationDisposition
} from "./authenticated-login-audit-disposition";

const OBSERVED_AT = "2026-07-18T12:00:00.000Z";
const ANALYZER = "authenticated-login-contract-backfill-v1";
const HASH = `sha256:${"a".repeat(64)}`;

function disposition(overrides: Record<string, unknown> = {}) {
  return deriveAuthenticatedLoginAutomationDisposition({
    exactContractProved: false,
    exactContractPersisted: false,
    reason: "navigation_timeout",
    observedAt: OBSERVED_AT,
    analyzerVersion: ANALYZER,
    observationHash: HASH,
    ...overrides
  });
}

describe("authenticated login audit disposition", () => {
  it("keeps the scheduler open only after a persisted exact contract", () => {
    const ready = disposition({ exactContractProved: true, exactContractPersisted: true, reason: null });
    expect(ready).toMatchObject({ state: "ready", reason: "exact_contract_proved" });
    expect(ready).not.toHaveProperty("retryNotBefore");
    expect(isAutomaticAuthenticatedLoginAdmissionEligible({ automationDisposition: ready })).toBe(true);
  });

  it.each([
    ["CAPTCHA", { reason: "captcha_or_bot" }, "deferred_captcha", "2026-07-19T12:00:00.000Z"],
    ["SSO", { reason: "sso_or_external" }, "requires_sso", undefined],
    ["cross-origin redirect", { reason: "redirect_cross_origin" }, "requires_sso", undefined],
    ["ambiguous login form", { reason: "no_exact_login_form" }, "needs_adapter", undefined],
    ["transient observer failure", { reason: "navigation_timeout" }, "retryable", "2026-07-18T13:00:00.000Z"]
  ])("fails closed for %s", (_label, overrides, state, retryNotBefore) => {
    const value = disposition(overrides);
    expect(value).toMatchObject({ state });
    if (retryNotBefore) expect(value.retryNotBefore).toBe(retryNotBefore);
    else expect(value).not.toHaveProperty("retryNotBefore");
    expect(isAutomaticAuthenticatedLoginAdmissionEligible({ automationDisposition: value })).toBe(false);
  });

  it("does not preserve raw routes or other observer payload in mutable state", () => {
    const value = disposition({ reason: "captcha_or_bot", captchaDetected: true });
    expect(JSON.stringify(value)).not.toContain("http");
    expect(JSON.stringify(value)).not.toContain("selector");
    expect(JSON.stringify(value)).not.toContain("token");
  });

  it("fails closed for malformed persisted state", () => {
    expect(readAuthenticatedLoginAutomationDisposition({ automationDisposition: { state: "ready" } })).toBeNull();
    expect(isAutomaticAuthenticatedLoginAdmissionEligible({ automationDisposition: { state: "ready" } })).toBe(false);
    expect(isAutomaticAuthenticatedLoginAdmissionEligible({
      automationDisposition: { ...disposition({ exactContractProved: true, exactContractPersisted: true, reason: null }), reason: "navigation_timeout" }
    })).toBe(false);
  });

  it("permits an explicit future repair only after a new hash or analyzer version", () => {
    const analysis = withAuthenticatedLoginAutomationDisposition({}, disposition({ reason: "no_exact_login_form" }));
    expect(canSupersedeAuthenticatedLoginAutomationDisposition(analysis, { analyzerVersion: ANALYZER, observationHash: HASH })).toBe(false);
    expect(canSupersedeAuthenticatedLoginAutomationDisposition(analysis, {
      analyzerVersion: ANALYZER,
      observationHash: `sha256:${"b".repeat(64)}`
    })).toBe(true);
    expect(canSupersedeAuthenticatedLoginAutomationDisposition(analysis, {
      analyzerVersion: "authenticated-login-contract-backfill-v2",
      observationHash: HASH
    })).toBe(true);
  });
});
