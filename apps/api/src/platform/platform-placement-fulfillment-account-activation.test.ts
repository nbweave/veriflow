import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import {
  accountActivationDispatchClass, activationStopLabel, FulfillmentReducer, parseAccountRecoveryMarker, type FulfillmentWorkFact, type InternalFulfillment,
} from "./platform-placement-fulfillment";

const MARKER = Object.freeze({ credentialId: "credential-submitted", mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: "lifecycle-bound" });

describe("ACTIVATION_ONLY marker", () => {
  it("parses the activation marker with its exact reservation and keeps ACCOUNT_ONLY unchanged", () => {
    expect(parseAccountRecoveryMarker({ ...MARKER })).toEqual(MARKER);
    expect(parseAccountRecoveryMarker({ credentialId: "c", mode: "ACCOUNT_ONLY" })).toEqual({ credentialId: "c", mode: "ACCOUNT_ONLY" });
    expect(parseAccountRecoveryMarker(undefined)).toBeNull();
  });

  it.each([
    ["no reservation", { credentialId: "c", mode: "ACTIVATION_ONLY" }],
    ["an empty reservation", { credentialId: "c", mode: "ACTIVATION_ONLY", reservationLifecycleId: "" }],
    ["a padded reservation", { credentialId: "c", mode: "ACTIVATION_ONLY", reservationLifecycleId: " r" }],
    ["an extra key", { ...MARKER, requestKey: "k" }],
    ["a reservation on a login recovery", { credentialId: "c", mode: "ACCOUNT_ONLY", reservationLifecycleId: "r" }],
    ["an unknown mode", { credentialId: "c", mode: "ACTIVATE" }],
    ["a newline in the credential", { credentialId: "c\n", mode: "ACTIVATION_ONLY", reservationLifecycleId: "r" }],
  ])("refuses %s as INVALID, never as absent", (_label, value) => {
    expect(parseAccountRecoveryMarker(value)).toBe("INVALID");
  });
});

describe("ACTIVATION_ONLY reducer", () => {
  it("routes the observation of exactly the selected credential to ONE VERIFY_EMAIL on the bound reservation", () => {
    const reduced = reduce(accepted(), observation("EXISTING_ACCOUNT", MARKER.credentialId));
    expect(reduced.next).toBe("VERIFY_EMAIL");
    expect(reduced.state).toMatchObject({
      milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "VERIFICATION_REQUIRED", credentialRef: MARKER.credentialId,
      mailboxLeaseRef: MARKER.reservationLifecycleId, authStateRef: null, result: null, accountRecovery: MARKER,
    });
  });

  it.each([
    ["a fresh-registration observation", observation("FRESH_REGISTRATION", null, true)],
    ["an accountless observation", observation("ACCOUNTLESS", null)],
    ["another credential", observation("EXISTING_ACCOUNT", "credential-other")],
  ])("stops after %s: never REGISTER, PLACE or CLEAN_LOGIN", (_label, fact) => {
    const reduced = reduce(accepted(), fact);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-activation:route-not-existing-credential" });
  });

  it("stops verified after a proven verification and never schedules a login", () => {
    const reduced = reduce(verifying(), { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("VERIFYING_EMAIL", 2), mutationIntentRef: "intent-1", artifactRef: "a".repeat(24) });
    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ accountState: "VERIFIED", credentialRef: MARKER.credentialId });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-activation:verified" });
  });

  it.each([
    ["email_verification:effect_unproven", "unproven"],
    ["email-verification-effect-unproven", "unproven"],
    ["email_verification:rejected", "rejected"],
    ["email_verification:navigation_unbound", "unbound"],
    ["email_verification:final_status_not_ok", "non-2xx"],
    [undefined, "unknown"],
    ["something-else", "unknown"],
  ])("reconciles an uncertain submit (%s) without navigation and stops dispatched:%s", (diagnosticRef, label) => {
    const uncertain = reduce(verifying(), {
      kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("VERIFYING_EMAIL", 2), mutationIntentRef: "intent-1",
      credentialRef: null, mailboxLeaseRef: null, publicUrl: null, ...(diagnosticRef ? { diagnosticRef } : {}),
    });
    expect(uncertain.next).toBe("RECONCILE");
    expect(uncertain.state).toMatchObject({ pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT", activationDispatch: label, result: null });
    const settled = reduce(uncertain.state, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: page("VERIFYING_EMAIL", 2), publicUrl: null });
    expect(settled.next).toBeNull();
    expect(settled.state.pendingReconciliation).toBeNull();
    expect(settled.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: `account-activation:dispatched:${label}` });
  });

  it("classifies dispatch diagnostics into exactly five classes", () => {
    expect(new Set(["email_verification:effect_unproven", "email_verification:rejected", "email_verification:navigation_unbound", "email_verification:final_status_not_ok", "x"]
      .map(accountActivationDispatchClass))).toEqual(new Set(["unproven", "rejected", "unbound", "non-2xx", "unknown"]));
  });

  it.each([
    "email-verification-activation:mail-timeout",
    "email-verification-activation:wait-not-started",
    "email-verification-activation:pre-admission-failed",
    "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED",
    "email_verification:final_status_not_ok",
    "email-verification-mail-timeout:verification_reservation_ended",
    "EMAIL_VERIFICATION_BLOCKED:CAPTCHA",
    "login_submit:replied:2xx:1:0",
  ])("keeps the product code %s", (diagnosticRef) => {
    expect(activationStopLabel("stopped", diagnosticRef)).toBe(`account-activation:stopped:${diagnosticRef}`);
  });

  it("stops a submit that never started and keeps only a bounded code", () => {
    const stopped = reduce(verifying(), { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("VERIFYING_EMAIL", 2), mutationIntentRef: "intent-1", disposition: "POLICY", next: "NONE", diagnosticRef: "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED" });
    expect(stopped.state.result).toMatchObject({ diagnosticRef: "account-activation:not-dispatched:EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED", next: "OPERATOR" });
  });

  it.each([
    ["TRANSIENT", "RETRY_LATER", "email-verification-activation:mail-timeout"],
    ["UNSUPPORTED", "OPERATOR", "email-verification-activation:wait-not-started"],
    ["UNSUPPORTED", "OPERATOR", "email-verification-activation:pre-admission-failed"],
    ["UNSUPPORTED", "OPERATOR", "email-verification-activation:otp-unsupported"],
    ["POLICY", "NONE", "EMAIL_VERIFICATION_SESSION_REQUIRED"],
  ] as const)("never retries a stopped work (%s/%s): the stop keeps its code", (disposition, next, diagnosticRef) => {
    const reduced = reduce(verifying(), { kind: "WORK_STOPPED", disposition, next, diagnosticRef });
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: `account-activation:stopped:${diagnosticRef}` });
  });

  it.each([
    ["a URL", "see https://x.test/activate?token=abc"],
    ["a token-like run", "stop:Zq8Kp3Lm9Xw2Rt7Vb4Nc"],
    ["a digit run", "otp:12345678"],
    ["a five-digit code", "otp:48213"],
    ["a letters-only token", "stop:QWERTYUIOPASDFGH"],
    ["a mixed-case word", "stop:AbCdEfGh"],
  ])("never carries %s into a stop label", (_label, diagnosticRef) => {
    expect(activationStopLabel("stopped", diagnosticRef)).toBe("account-activation:stopped:unclassified");
    const reduced = reduce(verifying(), { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef });
    expect(reduced.state.result).toMatchObject({ diagnosticRef: "account-activation:stopped:unclassified" });
  });

  it.each<[string, FulfillmentWorkFact]>([
    ["a clean login", { kind: "CLEAN_LOGIN_COMPLETED", pageState: page("LOGGING_IN", 2), accountProofRef: "p", credentialRef: MARKER.credentialId, authStateRef: "a", mutationIntentRef: null, freshContextGeneration: 3 }],
    ["a rejected login", { kind: "EXISTING_ACCOUNT_REJECTED", pageState: page("LOGGING_IN", 2), registrationPrefillReady: true, diagnosticRef: "x" }],
    ["a registration", { kind: "REGISTRATION_COMPLETED", pageState: page("REGISTERING", 2), credentialRef: MARKER.credentialId, mailboxLeaseRef: null, authStateRef: "a", mutationIntentRef: "i", verificationRequired: false }],
    ["an uncertain login", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 2), mutationIntentRef: "i", credentialRef: null, mailboxLeaseRef: null, publicUrl: null }],
    ["a reconciled login", { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: page("LOGGING_IN", 2), publicUrl: null }],
    ["an uncertain placement", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: page("PLACING", 2), mutationIntentRef: "i", credentialRef: null, mailboxLeaseRef: null, publicUrl: null }],
  ])("refuses %s as a forbidden effect", (_label, fact) => {
    expect(() => reduce(verifying(), fact)).toThrow("ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN");
  });

  it("refuses a fact naming another credential, and facts out of order", () => {
    expect(() => reduce(verifying(), { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("VERIFYING_EMAIL", 2), mutationIntentRef: "i", credentialRef: "credential-other", mailboxLeaseRef: null, publicUrl: null }))
      .toThrow("ACCOUNT_ACTIVATION_CREDENTIAL_MISMATCH");
    expect(() => reduce(accepted(), { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("VERIFYING_EMAIL", 2), mutationIntentRef: "i", artifactRef: "a".repeat(24) }))
      .toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
    expect(() => reduce(verifying(), { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: page("VERIFYING_EMAIL", 2), publicUrl: null }))
      .toThrow("RECONCILIATION_SCOPE_MISMATCH");
  });

  it("does nothing after its stop", () => {
    const stopped = reduce(verifying(), { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "x" }).state;
    const again = reduce(stopped, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("VERIFYING_EMAIL", 3), mutationIntentRef: "i", artifactRef: "a".repeat(24) });
    expect(again).toEqual({ state: stopped, next: null });
  });
});

function reduce(current: InternalFulfillment, fact: FulfillmentWorkFact) {
  return new FulfillmentReducer().reduce(current, fact);
}

function accepted(): InternalFulfillment {
  return {
    ref: "fulfillment:activation" as never, intentRef: "placement-intent:activation" as never, version: 1, milestone: "ACCEPTED",
    receiptId: "receipt:activation", spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE",
    placementState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false,
    pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null, accountRecovery: MARKER,
  };
}

function verifying(): InternalFulfillment {
  return reduce(accepted(), observation("EXISTING_ACCOUNT", MARKER.credentialId)).state;
}

function observation(accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION", existingCredentialRef: string | null, registrationPrefillReady = false): FulfillmentWorkFact {
  return { kind: "OBSERVATION_COMPLETED", pageState: page("OBSERVING", 1), accountRoute, registrationPrefillReady, existingCredentialRef };
}

function page(stage: StructuredPageState["stage"], contextGeneration: number): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}-${contextGeneration}`,
    capturedAt: "2026-10-03T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/welcome", pathClass: "LOGIN", queryKeys: [] } },
    stage,
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}
