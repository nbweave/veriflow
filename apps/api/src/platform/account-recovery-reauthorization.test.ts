import { describe, expect, it } from "vitest";
import {
  assertReauthorizationReleaseFence, normalizeCreateReauthorization, reauthorizationFence, reauthorizationHash, recoveryLoginUsed,
} from "./account-recovery-reauthorization";

const valid = {
  credentialId: "cmuoabk3h000ppa01ovgkurjl", siteId: "cmrkht1pg01ovpd5uyb5bq212", priorLoginIntentId: "intent-login-1",
  requestKey: "socialb-reauth-1", releaseSha: "a".repeat(40), ownerDecisionRef: "evidence-session:fixture-20261001:seq-1#seq", reason: "owner approved one more login",
  expiresAt: "2026-10-02T09:00:00.000Z",
};

describe("reauthorization request shape", () => {
  it("accepts exactly the known fields, trimmed", () => {
    expect(normalizeCreateReauthorization({ ...valid, reason: `  ${valid.reason}  ` })).toEqual(valid);
  });
  it.each([
    ["an unknown field", { ...valid, secret: "x" }, "secret"],
    ["a short request key", { ...valid, requestKey: "short" }, "requestKey"],
    ["a request key with spaces", { ...valid, requestKey: "has spaces here" }, "requestKey"],
    ["an uppercase release", { ...valid, releaseSha: "A".repeat(40) }, "releaseSha"],
    ["a short release", { ...valid, releaseSha: "a".repeat(39) }, "releaseSha"],
    ["a non-canonical expiry", { ...valid, expiresAt: "2026-10-02T09:00:00Z" }, "expiresAt"],
    ["an unparsable expiry", { ...valid, expiresAt: "tomorrow morning please" }, "expiresAt"],
    ["a missing decision reference", { ...valid, ownerDecisionRef: "" }, "ownerDecisionRef"],
    ["a reason with a newline", { ...valid, reason: "one\ntwo" }, "reason"],
    ["an id with a space", { ...valid, credentialId: "id with space" }, "credentialId"],
  ])("refuses %s", (_label, input, field) => {
    expect(() => normalizeCreateReauthorization(input)).toThrow(`ACCOUNT_RECOVERY_REAUTHORIZATION_INPUT_INVALID:${field}`);
  });
});

describe("reauthorization binding hash", () => {
  const binding = {
    credentialId: "c", siteId: "s", projectId: "p", originalRegistrationIntentId: "r", originalRunId: "o", priorConveyorId: "pc", priorAttemptId: "pa",
    priorLoginIntentId: "pl", priorOutcomeCode: "account-recovery:unknown:login-effect-absent", requestKey: "key-12345", releaseSha: "a".repeat(40),
    approvedByUserId: "u", ownerDecisionRef: "ref", reason: "why", expiresAt: new Date("2026-10-02T09:00:00.000Z"),
  };
  it("is stable, and changes when any bound field changes", () => {
    const base = reauthorizationHash(binding);
    expect(base).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(reauthorizationHash({ ...binding })).toBe(base);
    for (const key of Object.keys(binding) as Array<keyof typeof binding>) {
      const changed = key === "expiresAt" ? { ...binding, expiresAt: new Date("2026-10-02T09:00:00.001Z") } : { ...binding, [key]: `${binding[key] as string}x` };
      expect(reauthorizationHash(changed), key).not.toBe(base);
    }
  });
});

describe("used recovery login", () => {
  it.each([
    [{ operation: "LOGIN_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }, true],
    [{ operation: "LOGIN_SUBMIT", status: "PREPARED", dispatchedAt: null }, true],
    [{ operation: "LOGIN_SUBMIT", status: "CANCELLED", dispatchedAt: new Date() }, true],
    [{ operation: "LOGIN_SUBMIT", status: "CANCELLED", dispatchedAt: null }, false],
    [{ operation: "REGISTRATION_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }, false],
  ])("%o -> %s", (intent, used) => { expect(recoveryLoginUsed(intent)).toBe(used); });
});

describe("reauthorization release fence", () => {
  const sha = "b".repeat(40);
  it("is absent for an ordinary conveyor, and enforced for a reauthorized one", () => {
    expect(reauthorizationFence({})).toBeNull();
    expect(() => assertReauthorizationReleaseFence({ executionScope: "FULL_FLOW" }, undefined, undefined)).not.toThrow();
    const policy = { accountRecoveryReauthorization: { id: "reauthorization-1", releaseSha: sha } };
    expect(() => assertReauthorizationReleaseFence(policy, sha, sha)).not.toThrow();
    expect(() => assertReauthorizationReleaseFence(policy, ` ${sha} `, sha)).not.toThrow();
    expect(() => assertReauthorizationReleaseFence(policy, "c".repeat(40), sha)).toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
    expect(() => assertReauthorizationReleaseFence(policy, sha, "c".repeat(40))).toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
    expect(() => assertReauthorizationReleaseFence(policy, undefined, sha)).toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
  });
  it.each([[null], ["x"], [{ id: "", releaseSha: sha }], [{ id: "r", releaseSha: "B".repeat(40) }], [{ id: "r" }]])("fails closed on a malformed fence %o", (fence) => {
    expect(() => reauthorizationFence({ accountRecoveryReauthorization: fence })).toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_FENCE_INVALID");
  });
});
