import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentReducer, parseAccountRecoveryMarker, type FulfillmentWorkFact, type InternalFulfillment } from "./platform-placement-fulfillment";

const MARKER = Object.freeze({ credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" as const });

describe("submitted-account recovery reducer", () => {
  it("routes the recovery observation to CLEAN_LOGIN for exactly the selected credential", () => {
    const reduced = reduce(accepted(), observation("EXISTING_ACCOUNT", MARKER.credentialId));

    expect(reduced.next).toBe("CLEAN_LOGIN");
    expect(reduced.state).toMatchObject({ milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", result: null, accountRecovery: MARKER });
  });

  it.each([
    ["a fresh-registration observation", observation("FRESH_REGISTRATION", null, true)],
    ["an accountless observation", observation("ACCOUNTLESS", null)],
    ["another credential", observation("EXISTING_ACCOUNT", "credential-other")],
  ])("never schedules REGISTER or PLACE after %s", (_label, fact) => {
    const reduced = reduce(accepted(), fact);

    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:route-not-existing-credential" });
  });

  it("stops on EXISTING_ACCOUNT_REJECTED instead of falling back to a fresh registration", () => {
    const reduced = reduce(observed(), { kind: "EXISTING_ACCOUNT_REJECTED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), registrationPrefillReady: true, diagnosticRef: "login-rejected" });

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED" });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:rejected" });
  });

  it("confirms only through the fresh clean-login proof and stops before PLACE", () => {
    const current = observed();
    const reduced = reduce(current, cleanLogin());

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", placementState: "DISCOVERED", version: current.version + 1 });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:confirmed" });
  });

  it("still requires a fresh browser context for the clean-login proof", () => {
    expect(() => reduce(observed(), { ...cleanLogin(), freshContextGeneration: 1 })).toThrow("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
  });

  it("confirms a reconciled login that proves the session and stops before PLACE", () => {
    const reduced = reduce(pendingLogin(null), { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: page("LOGGING_IN", 2, "CLEAN_LOGIN_VERIFIED"), publicUrl: null });

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", pendingReconciliation: null });
    expect(reduced.state.result).toMatchObject({ kind: "STOPPED", next: "NONE", diagnosticRef: "account-recovery:confirmed" });
  });

  it.each<[string, StructuredPageState]>([
    ["verification pending", page("LOGGING_IN", 1, "UNPROVEN", { emailVerification: "PENDING" })],
    ["a code available", page("LOGGING_IN", 1, "UNPROVEN", { emailVerification: "CODE_AVAILABLE" })],
    ["a link available", page("LOGGING_IN", 1, "UNPROVEN", { emailVerification: "LINK_AVAILABLE" })],
    ["the email-verification checkpoint", page("LOGGING_IN", 1, "UNPROVEN", { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" })],
  ])("classifies a login without effect as activation-needed only on activation evidence: %s", (_label, pageState) => {
    const reduced = reduce(pendingLogin(null), { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState, publicUrl: null });

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ accountState: "EXISTING_SELECTED", pendingReconciliation: null, mailboxLeaseRef: null });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" });
  });

  it.each([["NOT_REQUIRED"], ["VERIFIED"], ["FAILED"]] as const)("keeps a login without effect unknown when the page shows no activation evidence (%s)", (emailVerification) => {
    const reduced = reduce(pendingLogin(null), { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: page("LOGGING_IN", 1, "UNPROVEN", { emailVerification }), publicUrl: null });
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:login-effect-absent" });
  });

  it("stops a login without effect as activation-needed even with a current reservation: a recovery never reads mail", () => {
    const reduced = reduce(pendingLogin("reservation-lifecycle-1"), { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: page("LOGGING_IN", 1, "UNPROVEN", { emailVerification: "PENDING" }), publicUrl: null });

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ accountState: "EXISTING_SELECTED", pendingReconciliation: null });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" });
  });

  it.each<[string, FulfillmentWorkFact]>([
    ["a completed verification", { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "verification-1", artifactRef: "a".repeat(24) }],
    ["an uncertain verification submit", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "verification-1", credentialRef: null, mailboxLeaseRef: null, publicUrl: null }],
    ["a verification reconciliation", { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "EFFECT_EXISTS", pageState: page("LOGGING_IN", 1, "UNPROVEN"), publicUrl: null }],
    ["an uncertain login-email confirmation submit", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT" as never, pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "login-email-1", credentialRef: null, mailboxLeaseRef: null, publicUrl: null }],
    ["a login-email confirmation reconciliation", { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT" as never, outcome: "EFFECT_EXISTS", pageState: page("LOGGING_IN", 1, "UNPROVEN"), publicUrl: null }],
  ])("refuses %s inside a recovery", (_label, fact) => {
    const verifying = { ...observed(), accountState: "VERIFICATION_REQUIRED" as const, mailboxLeaseRef: "reservation-lifecycle-1" };
    expect(() => reduce(verifying, fact)).toThrow("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
  });

  it("keeps anything indeterminate as unknown", () => {
    const reduced = reduce(pendingLogin(null), { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "INDETERMINATE", pageState: page("LOGGING_IN", 1, "UNPROVEN"), publicUrl: null });

    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: "account-recovery:unknown:reconciliation:login_submit:indeterminate" });
  });

  it("classifies a worker stop as unknown without changing its disposition", () => {
    const reduced = reduce(observed(), { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "login-captcha" });

    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:login-captcha" });
  });

  it("retries a transient CLEAN_LOGIN only through the existing stage fence", () => {
    const transient = { kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "login-transient" };
    expect(reduce(observed(), transient, { stage: "CLEAN_LOGIN", noUnresolvedStageMutation: true }).next).toBe("CLEAN_LOGIN");
    // A LOGIN_SUBMIT already admitted for this fulfillment closes the retry: no second login submit.
    const fenced = reduce(observed(), transient, { stage: "CLEAN_LOGIN", noUnresolvedStageMutation: false });
    expect(fenced.next).toBeNull();
    expect(fenced.state.result).toMatchObject({ disposition: "TRANSIENT", diagnosticRef: "account-recovery:unknown:login-transient" });
  });

  it.each<[string, FulfillmentWorkFact]>([
    ["a registration", { kind: "REGISTRATION_COMPLETED", pageState: page("REGISTERING", 1, "UNPROVEN"), credentialRef: "credential-new", mailboxLeaseRef: null, authStateRef: "auth-new", mutationIntentRef: "registration-new", verificationRequired: false }],
    ["an uncertain registration submit", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT", pageState: page("REGISTERING", 1, "UNPROVEN"), mutationIntentRef: "registration-new", credentialRef: "credential-new", mailboxLeaseRef: null, publicUrl: null }],
    ["an unstarted registration submit", { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT", pageState: page("REGISTERING", 1, "UNPROVEN"), mutationIntentRef: "registration-new", disposition: "POLICY", next: "NONE", diagnosticRef: "not-started" }],
    ["a placement", { kind: "PLACEMENT_COMPLETED", pageState: page("PLACING", 2, "CLEAN_LOGIN_VERIFIED"), mutationIntentRef: "placement-1", publicUrl: "https://example.test/u/one", persistence: "PROVEN", dispatch: "CONFIRMED" }],
    ["an uncertain placement write", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: page("PLACING", 2, "CLEAN_LOGIN_VERIFIED"), mutationIntentRef: "placement-1", credentialRef: null, mailboxLeaseRef: null, publicUrl: null }],
    ["a registration reconciliation", { kind: "RECONCILIATION_COMPLETED", operation: "REGISTRATION_SUBMIT", outcome: "EFFECT_EXISTS", pageState: page("REGISTERING", 1, "UNPROVEN"), publicUrl: null }],
  ])("refuses %s reported inside a recovery", (_label, fact) => {
    expect(() => reduce(observed(), fact)).toThrow("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
  });
});

describe("submitted-account recovery fix round 1", () => {
  it.each<[string, FulfillmentWorkFact]>([
    ["a clean-login proof", { ...cleanLogin(), credentialRef: "credential-other" }],
    ["an uncertain login submit", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "login-1", credentialRef: "credential-other", mailboxLeaseRef: null, authStateRef: "fulfillment_auth_other", publicUrl: null }],
  ])("refuses %s that names another credential", (_label, fact) => {
    expect(() => reduce(observed(), fact)).toThrow("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
  });

  it("refuses a login reconciliation carried on a state bound to another credential", () => {
    const state = { ...pendingLogin(null), credentialRef: "credential-other" };
    expect(() => reduce(state, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: page("LOGGING_IN", 2, "CLEAN_LOGIN_VERIFIED"), publicUrl: null })).toThrow("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
  });

  it.each(["account-recovery:confirmed", "account-recovery:rejected", "account-recovery:activation-needed", "account-recovery:unknown"])("never passes a worker-supplied %s through", (diagnosticRef) => {
    for (const fact of [
      { kind: "WORK_STOPPED" as const, disposition: "POLICY" as const, next: "NONE" as const, diagnosticRef },
      { kind: "MUTATION_DISPATCH_NOT_STARTED" as const, operation: "LOGIN_SUBMIT" as const, pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "login-1", disposition: "POLICY" as const, next: "NONE" as const, diagnosticRef },
    ]) {
      expect(reduce(observed(), fact).state.result).toMatchObject({ diagnosticRef: `account-recovery:unknown:${diagnosticRef}` });
    }
  });

  it("ends a read-only research fact as an unknown stop", () => {
    const reduced = reduce(accepted(), { kind: "READONLY_RESEARCH_COMPLETED", pageState: page("OBSERVING", 1, "UNPROVEN"), httpStatus: 200 });
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:readonly-research-completed" });
  });

  it("never lets a worker stop string select activation-needed", () => {
    const ended = { kind: "WORK_STOPPED" as const, disposition: "UNSUPPORTED" as const, next: "NEW_INTENT" as const, diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" };
    const verifying = { ...pendingLogin("reservation-lifecycle-1"), pendingReconciliation: null, accountState: "VERIFICATION_REQUIRED" as const };
    for (const state of [verifying, observed()]) {
      expect(reduce(state, ended).state.result).toMatchObject({ disposition: "UNSUPPORTED", diagnosticRef: "account-recovery:unknown:email-verification-mail-timeout:verification_reservation_ended" });
    }
  });
});

describe("ordinary reduction without a recovery marker is unchanged", () => {
  it("still falls back from a rejected existing account to REGISTER", () => {
    const { accountRecovery: _none, ...ordinary } = observed();
    const reduced = reduce(ordinary, { kind: "EXISTING_ACCOUNT_REJECTED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), registrationPrefillReady: true, diagnosticRef: "login-rejected" });

    expect(reduced.next).toBe("REGISTER");
    expect(reduced.state).toMatchObject({ accountRoute: "FRESH_REGISTRATION", result: null });
  });

  it("still continues a confirmed-account clean login to PLACE", () => {
    const { accountRecovery: _none, ...ordinary } = observed();
    const reduced = reduce(ordinary, cleanLogin());

    expect(reduced.next).toBe("PLACE");
    expect(reduced.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", result: null });
  });

  it("still routes a fresh site to REGISTER", () => {
    const { accountRecovery: _none, ...ordinary } = accepted();
    expect(reduce(ordinary, observation("FRESH_REGISTRATION", null, true)).next).toBe("REGISTER");
  });

  it("keeps an ordinary login without effect on the existing stop", () => {
    const { accountRecovery: _none, ...ordinary } = pendingLogin(null);
    const reduced = reduce(ordinary, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), publicUrl: null });

    expect(reduced.state.result).toMatchObject({ disposition: "INDETERMINATE", diagnosticRef: "reconciliation:login_submit:effect_absent" });
  });
});

describe("account recovery marker", () => {
  it("reads absence as an ordinary run and anything malformed as INVALID", () => {
    expect(parseAccountRecoveryMarker(undefined)).toBeNull();
    expect(parseAccountRecoveryMarker({ credentialId: "credential-1", mode: "ACCOUNT_ONLY" })).toEqual({ credentialId: "credential-1", mode: "ACCOUNT_ONLY" });
    for (const value of [null, "credential-1", [], {}, { credentialId: "credential-1" }, { credentialId: "credential-1", mode: "FULL_FLOW" },
      { credentialId: " credential-1", mode: "ACCOUNT_ONLY" }, { credentialId: "credential-1", mode: "ACCOUNT_ONLY", placement: true }]) {
      expect(parseAccountRecoveryMarker(value)).toBe("INVALID");
    }
  });
});

function reduce(current: InternalFulfillment, fact: FulfillmentWorkFact, fence?: Parameters<FulfillmentReducer["reduce"]>[2]) {
  return new FulfillmentReducer().reduce(current, fact, fence);
}

function accepted(): InternalFulfillment {
  return {
    ref: "fulfillment:recovery" as never, intentRef: "placement-intent:recovery" as never, version: 1, milestone: "ACCEPTED",
    receiptId: "receipt:recovery", spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE",
    placementState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false,
    pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null, accountRecovery: MARKER,
  };
}

function observed(): InternalFulfillment {
  return { ...accepted(), version: 2, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: page("LOGGING_IN", 1, "UNPROVEN") };
}

function pendingLogin(mailboxLeaseRef: string | null): InternalFulfillment {
  return { ...observed(), version: 3, credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_recovery", mailboxLeaseRef, pendingReconciliation: "LOGIN_SUBMIT" };
}

function observation(accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION", existingCredentialRef: string | null, registrationPrefillReady = false): FulfillmentWorkFact {
  return { kind: "OBSERVATION_COMPLETED", pageState: page("OBSERVING", 1, "UNPROVEN"), accountRoute, registrationPrefillReady, existingCredentialRef };
}

function cleanLogin(): Extract<FulfillmentWorkFact, { kind: "CLEAN_LOGIN_COMPLETED" }> {
  return { kind: "CLEAN_LOGIN_COMPLETED", pageState: page("LOGGING_IN", 2, "CLEAN_LOGIN_VERIFIED"), accountProofRef: "proof-1", credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_recovery", mutationIntentRef: "login-1", freshContextGeneration: 2 };
}

function page(stage: StructuredPageState["stage"], contextGeneration: number, auth: StructuredPageState["session"]["auth"], activation: { emailVerification?: StructuredPageState["session"]["emailVerification"]; businessCheckpoint?: string } = {}): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}-${contextGeneration}`,
    capturedAt: "2026-09-30T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    stage,
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration, mode: "ANONYMOUS", credentialPath: "NONE", auth, emailVerification: activation.emailVerification ?? "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: activation.businessCheckpoint ?? "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}
