import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  activationDispatchReceiptRef, activationFence, activationHash, activationPriorOutcomeEligible, activationReceiptHashValid, activationRecipientHash,
  activationReconciliationReceiptRef, activationSettlementReceiptRef, assertActivationReleaseFence, normalizeCreateActivation,
} from "./account-activation-authorization";
import { activationMailFailureCode } from "./platform-fulfillment-email-verification.service";
import { activationCapabilityDeclared, mutationReconciliationReceiptRef, mutationSettlementReceiptRef } from "./platform-mutation-admission";
import { assertAccountRecoveryMutationScope, canonicalMutationDispatchReceiptRef, validRegistrationMailReservationReceipt } from "./platform-placement-fulfillment-durable";
import { stableSerialize } from "./platform-domain";

const RELEASE = "a".repeat(40);
const ACTIVATION_POLICY = { accountRecovery: { credentialId: "c", mode: "ACTIVATION_ONLY", reservationLifecycleId: "l" }, accountActivationAuthorization: { id: "r", releaseSha: RELEASE } };

describe("canonical forms restated by the activation module are the product's own", () => {
  it.each(Array.from({ length: 5 }, () => `cm${randomBytes(11).toString("hex")}`))("receipt refs for %s", (id) => {
    expect(activationDispatchReceiptRef(id)).toBe(canonicalMutationDispatchReceiptRef(id));
    expect(activationReconciliationReceiptRef(id, "INDETERMINATE")).toBe(mutationReconciliationReceiptRef(id, "INDETERMINATE"));
    expect(activationSettlementReceiptRef(id, "REGISTRATION_COMPLETED")).toBe(mutationSettlementReceiptRef(id, "REGISTRATION_COMPLETED"));
  });

  it("the reservation receipt check agrees with validRegistrationMailReservationReceipt, valid and tampered", () => {
    const fields = {
      schemaVersion: "registration-mail-reservation-v1", domain: "socialb.example", manifestHash: "m", authorityHash: "a", snapshotHash: "s",
      registrationPlanHash: "p", siteId: "site", mailboxBindingHash: "b", emailAccountId: "mail", recipientHash: activationRecipientHash(" Box@Example.TEST "),
      executionOperationHash: "e".repeat(64), purposeRevision: "vnext-registration:run", policyRevision: "registration-mail-reservation-v1",
      freshnessAfter: new Date("2026-09-30T15:53:22.885Z"), allowedHosts: ["socialb.example"], allowedHostsHash: "h", expiresAt: new Date("2026-09-30T16:28:22.885Z"),
    };
    const valid = { ...fields, reservationHash: createHash("sha256").update(stableSerialize(fields)).digest("hex") };
    expect(activationReceiptHashValid(valid)).toBe(true);
    expect(validRegistrationMailReservationReceipt(valid)).toBe(true);
    for (const tampered of [{ ...valid, allowedHosts: ["socialb.example", "evil.example"] }, { ...valid, recipientHash: "x" }, { ...valid, reservationHash: "0".repeat(64) }]) {
      expect(activationReceiptHashValid(tampered)).toBe(false);
      expect(validRegistrationMailReservationReceipt(tampered)).toBe(false);
    }
  });

  it("the recipient hash normalises like the reservation service (trim, lower case)", () => {
    expect(activationRecipientHash(" Box@Example.TEST ")).toBe(createHash("sha256").update(stableSerialize({ schemaVersion: "registration-mail-recipient-v1", recipient: "box@example.test" })).digest("hex"));
  });
});

describe("activation record input and hash", () => {
  const body = {
    credentialId: "cm-credential", siteId: "cm-site", priorLoginIntentId: "cm-login", reservationLifecycleId: "cm-lifecycle", requestKey: "socialb-activation-1",
    releaseSha: RELEASE, ownerDecisionRef: "evidence-session:fixture-20261003:seq-1", reason: "one activation", expiresAt: "2026-10-03T13:00:00.000Z",
  };
  it("accepts exactly the documented fields", () => {
    expect(normalizeCreateActivation(body)).toEqual(body);
  });
  it.each([
    ["an unknown field", { ...body, mode: "x" }, "mode"],
    ["a short release", { ...body, releaseSha: "abc" }, "releaseSha"],
    ["a non-canonical expiry", { ...body, expiresAt: "2026-10-03T13:00:00Z" }, "expiresAt"],
    ["a key with spaces", { ...body, requestKey: "has spaces in it" }, "requestKey"],
    ["no lifecycle", { ...body, reservationLifecycleId: undefined }, "reservationLifecycleId"],
  ])("refuses %s", (_label, value, key) => {
    expect(() => normalizeCreateActivation(value)).toThrow(`ACCOUNT_ACTIVATION_AUTHORIZATION_INPUT_INVALID:${key}`);
  });
  it("covers every binding field", () => {
    const row = {
      credentialId: "c", siteId: "s", projectId: "p", originalRegistrationIntentId: "i", originalRunId: "r", reservationLifecycleId: "l", reservationReceiptId: "rc",
      emailAccountId: "m", recipientHash: "rh", priorConveyorId: "pc", priorAttemptId: "pa", priorLoginIntentId: "pl", priorOutcomeCode: "account-recovery:unknown:x", requestKey: "k",
      releaseSha: RELEASE, approvedByUserId: "u", ownerDecisionRef: "o", reason: "why", expiresAt: new Date("2026-10-03T13:00:00.000Z"),
    };
    const base = activationHash(row);
    for (const key of Object.keys(row) as Array<keyof typeof row>) {
      const changed = { ...row, [key]: key === "expiresAt" ? new Date("2026-10-03T13:00:01.000Z") : `${String(row[key])}-x` };
      expect(activationHash(changed), key).not.toBe(base);
    }
  });
  it("is eligible after an unknown or activation-needed outcome only", () => {
    expect(activationPriorOutcomeEligible("account-recovery:unknown:reconciliation:login_submit:indeterminate")).toBe(true);
    expect(activationPriorOutcomeEligible("account-recovery:activation-needed")).toBe(true);
    for (const code of ["account-recovery:confirmed", "account-recovery:rejected", "account-recovery:unknown", "", null]) expect(activationPriorOutcomeEligible(code)).toBe(false);
  });
});

describe("activation release fence", () => {
  it("passes an ordinary run and a login recovery untouched", () => {
    expect(() => assertActivationReleaseFence({}, "x", "y")).not.toThrow();
    expect(() => assertActivationReleaseFence({ accountRecovery: { credentialId: "c", mode: "ACCOUNT_ONLY" }, accountRecoveryReauthorization: { id: "r", releaseSha: RELEASE } }, "x", "y")).not.toThrow();
  });
  it("requires both the worker and the API to run the approved release", () => {
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, RELEASE, RELEASE)).not.toThrow();
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, "b".repeat(40), RELEASE)).toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
    expect(() => assertActivationReleaseFence(ACTIVATION_POLICY, RELEASE, undefined)).toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
  });
  it.each([
    ["an activation without its fence", { accountRecovery: ACTIVATION_POLICY.accountRecovery }],
    ["a fence without an activation", { accountActivationAuthorization: ACTIVATION_POLICY.accountActivationAuthorization }],
    ["both fences", { ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "r", releaseSha: RELEASE } }],
    ["a malformed fence", { ...ACTIVATION_POLICY, accountActivationAuthorization: { id: "r", releaseSha: "short" } }],
    ["a fence with an extra key", { ...ACTIVATION_POLICY, accountActivationAuthorization: { id: "r", releaseSha: RELEASE, more: 1 } }],
  ])("refuses %s", (_label, policy) => {
    expect(() => assertActivationReleaseFence(policy, RELEASE, RELEASE)).toThrow(/ACCOUNT_ACTIVATION_FENCE_INVALID/u);
  });
  it("parses only a well-formed fence", () => {
    expect(activationFence(ACTIVATION_POLICY)).toEqual({ id: "r", releaseSha: RELEASE });
    expect(activationFence({})).toBeNull();
  });
});

describe("activation scope", () => {
  it("an activation may submit only an e-mail verification, a login recovery only a login", () => {
    const activation = ACTIVATION_POLICY.accountRecovery;
    expect(() => assertAccountRecoveryMutationScope(activation, "EMAIL_VERIFICATION_SUBMIT")).not.toThrow();
    for (const operation of ["LOGIN_SUBMIT", "REGISTRATION_SUBMIT", "PLACEMENT_WRITE"] as const) {
      expect(() => assertAccountRecoveryMutationScope(activation, operation)).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    }
    const login = { credentialId: "c", mode: "ACCOUNT_ONLY" };
    expect(() => assertAccountRecoveryMutationScope(login, "LOGIN_SUBMIT")).not.toThrow();
    expect(() => assertAccountRecoveryMutationScope(login, "EMAIL_VERIFICATION_SUBMIT")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    expect(() => assertAccountRecoveryMutationScope(undefined, "EMAIL_VERIFICATION_SUBMIT")).not.toThrow();
  });
  it("the MAGIC_LINK capability exists only for an activation marker with its own fence", () => {
    expect(activationCapabilityDeclared(ACTIVATION_POLICY)).toBe(true);
    expect(activationCapabilityDeclared({ accountRecovery: ACTIVATION_POLICY.accountRecovery })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "r", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ accountRecovery: { credentialId: "c", mode: "ACCOUNT_ONLY" }, accountActivationAuthorization: { id: "r", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountActivationAuthorization: { id: "r", releaseSha: "bad" } })).toBe(false);
    expect(activationCapabilityDeclared({})).toBe(false);
  });
});

describe("activation mail failures are fixed codes", () => {
  it.each([
    ["production_imap_ambiguous", "EMAIL_VERIFICATION_ACTIVATION_MAIL_AMBIGUOUS"],
    ["production_imap_unsafe_message", "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNSAFE"],
    ["verification_url_host_invalid", "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNSAFE"],
    ["verification_redirect_invalid", "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNSAFE"],
    ["production_imap_recipient_mismatch", "EMAIL_VERIFICATION_ACTIVATION_MAIL_RECIPIENT_MISMATCH"],
    ["mailbox_recipient_binding_invalid", "EMAIL_VERIFICATION_ACTIVATION_MAIL_RECIPIENT_MISMATCH"],
    ["verification_message_stale", "EMAIL_VERIFICATION_ACTIVATION_MAIL_STALE"],
    ["production_imap_activation_binding_invalid", "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID"],
    ["production_imap_domain_binding_invalid", "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID"],
    ["imap socket closed https://leak.example/?t=SECRET", "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNAVAILABLE"],
  ])("%s -> %s", (message, code) => {
    expect(activationMailFailureCode(new Error(message))).toBe(code);
  });
});
