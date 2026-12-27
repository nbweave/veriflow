import { describe, expect, it } from "vitest";
import {
  LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS,
  LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA,
  loginEmailConfirmationCallbackRefusal,
  loginEmailConfirmationCapabilityApplies,
  parseLoginEmailConfirmationCapability,
  parseLoginEmailConfirmationLeaseResponse,
  parseLoginEmailConfirmationReport,
  parseLoginEmailConfirmationWaitResponse,
} from "./login-email-confirmation";

// Root2692: the closed shapes the worker and the API exchange. Synthetic values only.
const capability = (overrides: Record<string, unknown> = {}) => ({ schema: LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA, credentialRef: "credential-1", siteHost: "site.test",
  mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: "2026-11-08T13:00:00.000Z", ...overrides });

describe("login e-mail confirmation contract (Root2692)", () => {
  it("parses only the exact capability, and applies it only to its credential, host and time", () => {
    const parsed = parseLoginEmailConfirmationCapability(capability());
    expect(parsed).toEqual(capability());
    const now = Date.parse("2026-11-08T12:00:00.000Z");
    expect(loginEmailConfirmationCapabilityApplies(parsed, { credentialRef: "credential-1", canonicalHost: "SITE.test", nowMs: now })).toBe(true);
    expect(loginEmailConfirmationCapabilityApplies(parsed, { credentialRef: "credential-2", canonicalHost: "site.test", nowMs: now })).toBe(false);
    expect(loginEmailConfirmationCapabilityApplies(parsed, { credentialRef: "credential-1", canonicalHost: "other.test", nowMs: now })).toBe(false);
    expect(loginEmailConfirmationCapabilityApplies(parsed, { credentialRef: "credential-1", canonicalHost: "site.test", nowMs: Date.parse("2026-11-08T13:00:00.000Z") })).toBe(false);
    expect(loginEmailConfirmationCapabilityApplies(null, { credentialRef: "credential-1", canonicalHost: "site.test", nowMs: now })).toBe(false);
    for (const bad of [capability({ extra: 1 }), capability({ maxConfirmationSubmits: 2 }), capability({ mailboxSource: "REGISTRATION_RESERVATION" }), capability({ schema: "v0" }),
      capability({ siteHost: "Site.Test" }), capability({ credentialRef: "a b" }), capability({ expiresAt: "soon" }), [], null, "x"]) {
      expect(parseLoginEmailConfirmationCapability(bad)).toBeNull();
    }
  });

  it("parses closed wait and lease answers; anything else is null", () => {
    expect(parseLoginEmailConfirmationWaitResponse({ kind: "CODE", artifactRef: "0123456789abcdef01234567", code: "482913" })).toEqual({ kind: "CODE", artifactRef: "0123456789abcdef01234567", code: "482913" });
    expect(parseLoginEmailConfirmationWaitResponse({ kind: "UNAVAILABLE", reason: "NO_FRESH_CODE" })).toEqual({ kind: "UNAVAILABLE", reason: "NO_FRESH_CODE" });
    for (const bad of [{ kind: "CODE", artifactRef: "0123456789abcdef01234567", code: "48a913" }, { kind: "CODE", artifactRef: "short", code: "482913" },
      { kind: "CODE", artifactRef: "0123456789abcdef01234567", code: "482913", claimExpiresAt: "x" }, { kind: "UNAVAILABLE", reason: "SOMETHING" }, { kind: "LINK" }]) {
      expect(parseLoginEmailConfirmationWaitResponse(bad)).toBeNull();
    }
    expect(parseLoginEmailConfirmationLeaseResponse({ kind: "READY", claimExpiresAt: "2026-11-08T12:03:00.000Z" })).toEqual({ kind: "READY", claimExpiresAt: "2026-11-08T12:03:00.000Z" });
    expect(parseLoginEmailConfirmationLeaseResponse({ kind: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" })).toEqual({ kind: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" });
    for (const bad of [{ kind: "READY", claimExpiresAt: "later" }, { kind: "READY" }, { kind: "READY", claimExpiresAt: "2026-11-08T12:03:00.000Z", code: "482913" }, { kind: "UNAVAILABLE", reason: "X" }]) {
      expect(parseLoginEmailConfirmationLeaseResponse(bad)).toBeNull();
    }
  });

  it("parses only the four finite reports; a code-bearing or extra key report is null", () => {
    for (const report of [{ state: "REQUIRED_NO_CAPABILITY" }, { state: "UNAVAILABLE", reason: "PAGE_CHANGED" },
      { state: "NOT_DISPATCHED", mutationIntentRef: "confirm-1", reason: "CONSUME_REFUSED" },
      { state: "SUBMITTED", mutationIntentRef: "confirm-1", dispatch: "UNCERTAIN", codeFormCleared: false }]) {
      expect(parseLoginEmailConfirmationReport(report)).toEqual(report);
    }
    for (const bad of [{ state: "SUBMITTED", mutationIntentRef: "confirm-1", dispatch: "CONFIRMED", codeFormCleared: true, code: "482913" },
      { state: "REQUIRED_NO_CAPABILITY", reason: "X" }, { state: "NOT_DISPATCHED", mutationIntentRef: "confirm 1", reason: "CONSUME_REFUSED" },
      { state: "SUBMITTED", mutationIntentRef: "confirm-1", dispatch: "MAYBE", codeFormCleared: true }, { state: "PROVEN" }]) {
      expect(parseLoginEmailConfirmationReport(bad)).toBeNull();
    }
  });

  it("Root2966: CALLBACK_FAILED may carry one closed callbackFailure token (stage + status class/timeout/transport/answer), nothing else", () => {
    for (const token of ["LEASE_HTTP_4XX", "WAIT_HTTP_5XX", "WAIT_TIMEOUT", "ADMIT_HTTP_4XX", "ADMIT_TRANSPORT", "WAIT_ANSWER_INVALID", "LEASE_UNKNOWN"]) {
      const report = { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: token };
      expect(parseLoginEmailConfirmationReport(report)).toEqual(report);
    }
    expect(parseLoginEmailConfirmationReport({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED" })).toEqual({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED" });
    for (const bad of [{ state: "UNAVAILABLE", reason: "MAIL_POLL_FAILED", callbackFailure: "WAIT_HTTP_5XX" },
      { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "WAIT_HTTP_2XX" }, { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "CONSUME_HTTP_4XX" },
      { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "WAIT_HTTP_409" },
      { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "LEASE_HTTP_4XX:LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE" },
      { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "wait_timeout" }, { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: 409 },
      { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "ADMIT_HTTP_4XX", code: "482913" }, { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: null }]) {
      expect(parseLoginEmailConfirmationReport(bad)).toBeNull();
    }
  });

  it("Root2997: one listed refusal only beside an HTTP-class CALLBACK_FAILED token; everything else is null", () => {
    expect(LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS.length).toBe(72);
    expect(new Set(LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS).size).toBe(72);
    for (const [failure, refusal] of [["ADMIT_HTTP_4XX", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING"], ["ADMIT_HTTP_5XX", "OPERATION_SURFACE_NOT_READY"],
      ["WAIT_HTTP_4XX", "LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE"], ["LEASE_HTTP_5XX", "TASK_CALLBACK_FAILED"]]) {
      const report = { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: failure, callbackRefusal: refusal };
      expect(parseLoginEmailConfirmationReport(report)).toEqual(report);
    }
    const ok = { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "ADMIT_HTTP_4XX", callbackRefusal: "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING" };
    for (const bad of [{ ...ok, callbackRefusal: "NOT_LISTED" }, { ...ok, callbackRefusal: "login_email_confirmation_artifact_binding_missing" }, { ...ok, callbackFailure: "ADMIT_TIMEOUT" },
      { ...ok, callbackFailure: "ADMIT_UNKNOWN" }, { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackRefusal: "OPERATION_SURFACE_NOT_READY" },
      { ...ok, reason: "MAIL_POLL_FAILED" }, { ...ok, code: "482913" }, { ...ok, callbackRefusal: null }]) {
      expect(parseLoginEmailConfirmationReport(bad)).toBeNull();
    }
    expect(loginEmailConfirmationCallbackRefusal("OPERATION_SURFACE_NOT_READY")).toBe("OPERATION_SURFACE_NOT_READY");
    for (const value of ["OPERATION_SURFACE_NOT_READY ", "x", 1, null, undefined, "constructor", "toString"]) expect(loginEmailConfirmationCallbackRefusal(value)).toBeNull();
  });
});
