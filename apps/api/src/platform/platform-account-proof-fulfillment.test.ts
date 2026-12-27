import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentReducer, type FulfillmentAccountProofScope, type FulfillmentStopFence } from "./platform-placement-fulfillment-reducer";
import type { FulfillmentWorkFact, InternalFulfillment, WorkKind } from "./platform-placement-fulfillment-contract";
import { platformStatus, terminalOutcome, toView } from "./placement-fulfillment-durable-internal";
import { isConveyorSuccessOutcome } from "./platform-conveyor-contract";
import { ACCOUNT_PROOF_WORK_KINDS } from "./platform-account-proof";

/**
 * Root1425 EXISTING_ACCOUNT_LOGIN_PROOF, pure reducer level. With the durable layer's accountProof scope (from the
 * persisted conveyor policy) the reducer observes, logs the ONE bound credential in once (or reconciles that login) and
 * ends at a terminal ACCOUNT_PROVEN result. It never registers, never verifies e-mail and never places. Every proof case
 * is paired with the same facts WITHOUT the scope so the legacy contract (CLEAN_LOGIN -> PLACE, rejection -> REGISTER)
 * stays pinned. All values are synthetic.
 */
const BOUND = "credential-login-proof-bound";
const OTHER = "credential-login-proof-other";
const PROOF: FulfillmentAccountProofScope = Object.freeze({ credentialRef: BOUND });
const LOGIN_MUTATION = "mutation-login-proof-1";
const PROOF_REF = "account-proof-login-1";
const AUTH_STATE = "fulfillment_auth_login_proof";
const TRANSIENT = Object.freeze({ kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const });

function pageState(input: {
  stage?: StructuredPageState["stage"];
  kind?: StructuredPageState["page"]["kind"];
  contextGeneration?: number;
  auth?: StructuredPageState["session"]["auth"];
  observation?: string;
} = {}): StructuredPageState {
  const generation = input.contextGeneration ?? 1;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${input.observation ?? (input.stage ?? "OBSERVING").toLowerCase()}-${generation}`,
    capturedAt: "2026-11-04T10:00:00.000Z",
    site: { siteId: "site-proof-1", canonicalHost: "proof.example.test", location: { scheme: "https", origin: "https://proof.example.test", path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    stage: input.stage ?? "OBSERVING",
    page: { kind: input.kind ?? "LOGIN", frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: generation, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: input.auth ?? "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function accepted(overrides: Partial<InternalFulfillment> = {}): InternalFulfillment {
  return {
    ref: "fulfillment:login-proof" as never,
    intentRef: "placement-intent:login-proof" as never,
    version: 0,
    milestone: "ACCEPTED",
    receiptId: "receipt:login-proof-0",
    spentUsd: 0,
    result: null,
    accountRoute: null,
    latestPageState: null,
    accountState: "NONE",
    placementState: "NONE",
    credentialRef: null,
    authStateRef: null,
    mailboxLeaseRef: null,
    verificationMailMissing: false,
    pendingReconciliation: null,
    candidatePublicUrl: null,
    traceCandidateRef: null,
    ...overrides,
  };
}

const observation = (accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION", existingCredentialRef: string | null, registrationPrefillReady = false): Extract<FulfillmentWorkFact, { kind: "OBSERVATION_COMPLETED" }> => ({
  kind: "OBSERVATION_COMPLETED", pageState: pageState({ observation: `observe-${accountRoute.toLowerCase()}` }), accountRoute, registrationPrefillReady, existingCredentialRef,
});

function cleanLogin(input: { credentialRef?: string; mutationIntentRef?: string | null; freshContextGeneration?: number; auth?: StructuredPageState["session"]["auth"] } = {}): Extract<FulfillmentWorkFact, { kind: "CLEAN_LOGIN_COMPLETED" }> {
  const generation = input.freshContextGeneration ?? 2;
  return {
    kind: "CLEAN_LOGIN_COMPLETED",
    pageState: pageState({ stage: "LOGGING_IN", kind: "PROFILE", contextGeneration: generation, auth: input.auth ?? "CLEAN_LOGIN_VERIFIED", observation: "clean-login" }),
    accountProofRef: PROOF_REF,
    credentialRef: input.credentialRef ?? BOUND,
    authStateRef: AUTH_STATE,
    mutationIntentRef: input.mutationIntentRef === undefined ? LOGIN_MUTATION : input.mutationIntentRef,
    freshContextGeneration: generation,
  };
}

const loginUncertain = (credentialRef: string | null): FulfillmentWorkFact => ({
  kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: pageState({ stage: "LOGGING_IN", contextGeneration: 2, auth: "PENDING", observation: "login-uncertain" }),
  mutationIntentRef: LOGIN_MUTATION, credentialRef, mailboxLeaseRef: null, authStateRef: AUTH_STATE, publicUrl: null,
});

const loginReconciled = (outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT" | "INDETERMINATE", auth: StructuredPageState["session"]["auth"] = outcome === "EFFECT_EXISTS" ? "CLEAN_LOGIN_VERIFIED" : "UNPROVEN"): Extract<FulfillmentWorkFact, { kind: "RECONCILIATION_COMPLETED" }> => ({
  kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome, pageState: pageState({ stage: "LOGGING_IN", kind: "PROFILE", contextGeneration: 3, auth, observation: `reconcile-${outcome.toLowerCase()}` }), publicUrl: null,
});

const stop = (diagnosticRef: string): FulfillmentWorkFact => ({ ...TRANSIENT, diagnosticRef });
const fence = (stage: WorkKind, noUnresolvedStageMutation = true): FulfillmentStopFence => ({ stage, noUnresolvedStageMutation });

const reducer = new FulfillmentReducer();

/** The proof run's own observed state: produced by the reducer itself, so credentialRef is the observation binding. */
function observedProof(): InternalFulfillment {
  const observed = reducer.reduce(accepted(), observation("EXISTING_ACCOUNT", BOUND), undefined, PROOF);
  expect(observed.next).toBe("CLEAN_LOGIN");
  return observed.state;
}

/** The same observed state a legacy (non-proof) existing-account run has. */
function observedLegacy(): InternalFulfillment {
  const observed = reducer.reduce(accepted(), observation("EXISTING_ACCOUNT", BOUND));
  expect(observed.next).toBe("CLEAN_LOGIN");
  return observed.state;
}

/** A proven proof terminal state, for the projections. */
function provenProof(): InternalFulfillment {
  return reducer.reduce(observedProof(), cleanLogin(), undefined, PROOF).state;
}

describe("Root1425 login-only proof: observation", () => {
  it("binds the proof credential at observation of the bound existing account and asks only for CLEAN_LOGIN", () => {
    const reduced = reducer.reduce(accepted(), observation("EXISTING_ACCOUNT", BOUND), undefined, PROOF);
    expect(reduced.next).toBe("CLEAN_LOGIN");
    expect(reduced.state).toMatchObject({
      milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", placementState: "NONE",
      credentialRef: BOUND, authStateRef: null, mailboxLeaseRef: null, result: null, version: 1,
    });

    // Legacy: the same observation selects the account but does not bind the credential before the login.
    const legacy = reducer.reduce(accepted(), observation("EXISTING_ACCOUNT", BOUND));
    expect(legacy.next).toBe("CLEAN_LOGIN");
    expect(legacy.state).toMatchObject({ milestone: "OBSERVED", accountState: "EXISTING_SELECTED", credentialRef: null, result: null });
  });

  it.each([
    ["another existing credential", "CLEAN_LOGIN", observation("EXISTING_ACCOUNT", OTHER)],
    ["an existing-account route without a credential", "throws:EXISTING_CREDENTIAL_REQUIRED", observation("EXISTING_ACCOUNT", null)],
    ["a ready fresh registration route", "REGISTER", observation("FRESH_REGISTRATION", null, true)],
    ["a fresh registration route that is not ready", "stopped:registration-surface-not-ready-after-exploration", observation("FRESH_REGISTRATION", null, false)],
    ["an accountless route", "PLACE", observation("ACCOUNTLESS", null)],
    ["an accountless route that still names the bound credential", "throws:ACCOUNTLESS_RESOURCE_BINDING_INVALID", observation("ACCOUNTLESS", BOUND)],
  ] as const)("stops UNSUPPORTED on %s instead of following it (legacy: %s)", (_label, legacyOutcome, fact) => {
    const reduced = reducer.reduce(accepted(), fact, undefined, PROOF);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "account-proof-bound-existing-account-required" });
    expect(reduced.state).toMatchObject({ milestone: "ACCEPTED", accountRoute: null, accountState: "NONE", credentialRef: null, placementState: "NONE", latestPageState: fact.pageState });
    expect(terminalOutcome(reduced.state)).toBe("UNSUPPORTED");
    expect(platformStatus(reduced.state)).toBe("FAILED");

    // The same fact without the proof scope keeps its legacy route.
    if (legacyOutcome.startsWith("throws:")) {
      expect(() => reducer.reduce(accepted(), fact)).toThrow(legacyOutcome.slice("throws:".length));
    } else if (legacyOutcome.startsWith("stopped:")) {
      const legacy = reducer.reduce(accepted(), fact);
      expect(legacy.next).toBeNull();
      expect(legacy.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: legacyOutcome.slice("stopped:".length) });
    } else {
      expect(reducer.reduce(accepted(), fact).next).toBe(legacyOutcome);
    }
  });
});

describe("Root1425 login-only proof: rejected existing account", () => {
  it("stops INDETERMINATE and never turns a refused proof into a fresh registration", () => {
    const rejected: FulfillmentWorkFact = { kind: "EXISTING_ACCOUNT_REJECTED", pageState: pageState({ observation: "rejected" }), registrationPrefillReady: true, diagnosticRef: "existing-account-login-rejected" };
    const reduced = reducer.reduce(observedProof(), rejected, undefined, PROOF);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: "account-proof-existing-account-rejected" });
    expect(reduced.state).toMatchObject({ accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", credentialRef: BOUND, latestPageState: rejected.pageState });
    expect(terminalOutcome(reduced.state)).toBe("INTERNAL_ERROR");
    expect(platformStatus(reduced.state)).toBe("FAILED");

    const legacy = reducer.reduce(observedLegacy(), rejected);
    expect(legacy.next).toBe("REGISTER");
    expect(legacy.state).toMatchObject({ accountRoute: "FRESH_REGISTRATION", accountState: "NONE", result: null });
  });
});

describe("Root1425 login-only proof: clean login", () => {
  it("ends at a terminal ACCOUNT_PROVEN result for a fresh login of the bound credential under a LOGIN_SUBMIT, never PLACE", () => {
    const login = cleanLogin();
    const reduced = reducer.reduce(observedProof(), login, undefined, PROOF);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "ACCOUNT_PROVEN", credentialRef: BOUND, accountProofRef: PROOF_REF, executionStateHash: login.pageState.hashes.executionStateHash });
    expect(reduced.state).toMatchObject({
      milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", placementState: "NONE",
      credentialRef: BOUND, authStateRef: AUTH_STATE, latestPageState: login.pageState, pendingReconciliation: null, candidatePublicUrl: null,
    });
    expect(toView(reduced.state)).toMatchObject({ state: "SETTLED", result: { kind: "ACCOUNT_PROVEN", credentialRef: BOUND } });

    // A settled proof is terminal: later placement facts are inert.
    const placement: FulfillmentWorkFact = { kind: "PLACEMENT_COMPLETED", pageState: pageState({ stage: "PLACING", kind: "PROFILE", contextGeneration: 3 }), mutationIntentRef: "mutation-place", publicUrl: "https://proof.example.test/u/member", persistence: "PROVEN", dispatch: "CONFIRMED" };
    expect(reducer.reduce(reduced.state, placement, undefined, PROOF)).toEqual({ state: reduced.state, next: null });

    // Legacy: the same login proves the account and asks for the placement.
    const legacy = reducer.reduce(observedLegacy(), login);
    expect(legacy.next).toBe("PLACE");
    expect(legacy.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", placementState: "DISCOVERED", result: null });
  });

  it("refuses a login without its own LOGIN_SUBMIT (a reused session proves nothing new)", () => {
    const reused = cleanLogin({ mutationIntentRef: null });
    expect(() => reducer.reduce(observedProof(), reused, undefined, PROOF)).toThrow("ACCOUNT_PROOF_FRESH_LOGIN_REQUIRED");
    expect(reducer.reduce(observedLegacy(), reused).next).toBe("PLACE");
  });

  it("refuses a login of any credential other than the bound one", () => {
    const other = cleanLogin({ credentialRef: OTHER });
    expect(() => reducer.reduce(observedProof(), other, undefined, PROOF)).toThrow("ACCOUNT_PROOF_FRESH_LOGIN_REQUIRED");
    const legacy = reducer.reduce(observedLegacy(), other);
    expect(legacy.next).toBe("PLACE");
    expect(legacy.state.credentialRef).toBe(OTHER);
  });

  it.each([
    ["a context that is not newer than the observed one", { freshContextGeneration: 1 }],
    ["an unverified session", { auth: "PENDING" as const }],
    ["a failed session", { auth: "FAILED" as const }],
  ])("still requires fresh clean-login proof before ACCOUNT_PROVEN: %s", (_label, input) => {
    const stale = cleanLogin(input);
    expect(() => reducer.reduce(observedProof(), stale, undefined, PROOF)).toThrow("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
    expect(() => reducer.reduce(observedLegacy(), stale)).toThrow("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
  });

  it("requires an observed account before a login fact", () => {
    expect(() => reducer.reduce(accepted(), cleanLogin(), undefined, PROOF)).toThrow("FULFILLMENT_CREDENTIAL_REQUIRED");
  });
});

describe("Root1425 login-only proof: uncertain LOGIN_SUBMIT", () => {
  it("keeps uncertain login nonconfirming even when heuristic reconciliation reports EFFECT_EXISTS", () => {
    // The worker names no credential on the uncertain dispatch: the observation binding is what is reconciled.
    const uncertain = reducer.reduce(observedProof(), loginUncertain(null), undefined, PROOF);
    expect(uncertain.next).toBe("RECONCILE");
    expect(uncertain.state).toMatchObject({ pendingReconciliation: "LOGIN_SUBMIT", credentialRef: BOUND, authStateRef: AUTH_STATE, result: null });

    const evidence = loginReconciled("EFFECT_EXISTS");
    const proven = reducer.reduce(uncertain.state, evidence, undefined, PROOF);
    expect(proven.next).toBeNull();
    expect(proven.state.result).toMatchObject({ kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "account-proof-login-not-proven" });
    expect(proven.state).toMatchObject({ milestone: "OBSERVED", accountState: "EXISTING_SELECTED", placementState: "NONE", pendingReconciliation: null });
    expect(terminalOutcome(proven.state)).toBe("INTERNAL_ERROR");
    expect(platformStatus(proven.state)).toBe("FAILED");

    // Legacy: the same reconciliation asks for the placement.
    const legacyUncertain = reducer.reduce(observedLegacy(), loginUncertain(BOUND));
    expect(legacyUncertain.next).toBe("RECONCILE");
    const legacy = reducer.reduce(legacyUncertain.state, evidence);
    expect(legacy.next).toBe("PLACE");
    expect(legacy.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", result: null });
  });

  it("refuses to prove a credential that the uncertain dispatch rebound to another account", () => {
    const uncertain = reducer.reduce(observedProof(), loginUncertain(OTHER), undefined, PROOF);
    expect(uncertain.next).toBe("RECONCILE");
    expect(uncertain.state.credentialRef).toBe(OTHER);
    expect(reducer.reduce(uncertain.state, loginReconciled("EFFECT_EXISTS"), undefined, PROOF).state.result).toMatchObject({ kind: "STOPPED", disposition: "INDETERMINATE" });
  });

  it("requires a verified session as reconciliation evidence", () => {
    const uncertain = reducer.reduce(observedProof(), loginUncertain(null), undefined, PROOF);
    expect(reducer.reduce(uncertain.state, loginReconciled("EFFECT_EXISTS", "PENDING"), undefined, PROOF).state.result).toMatchObject({ kind: "STOPPED", disposition: "INDETERMINATE" });
  });

  it.each(["EFFECT_ABSENT", "INDETERMINATE"] as const)("stops INDETERMINATE without any confirmation result on %s", (outcome) => {
    const uncertain = reducer.reduce(observedProof(), loginUncertain(null), undefined, PROOF);
    const reduced = reducer.reduce(uncertain.state, loginReconciled(outcome), undefined, PROOF);
    expect(reduced.next).toBeNull();
    // Review fix: an unproven proof login stops non-confirming before any mail-activation branch can schedule VERIFY_EMAIL.
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: "account-proof-login-not-proven" });
    expect(reduced.state).toMatchObject({ milestone: "OBSERVED", accountState: "EXISTING_SELECTED", placementState: "NONE", pendingReconciliation: null });
    expect(terminalOutcome(reduced.state)).toBe("INTERNAL_ERROR");
    expect(platformStatus(reduced.state)).toBe("FAILED");
  });
});

describe("Root1425 login-only proof: stopped work recovery", () => {
  it.each([
    ["a REGISTER stage fence", "REGISTER", () => observedProof(), "worker-timeout", fence("REGISTER")],
    ["a PLACE stage fence", "PLACE", () => observedProof(), "worker-timeout", fence("PLACE")],
    ["the registration-resource REGISTER recovery", "REGISTER", () => accepted({ version: 1, milestone: "OBSERVED", accountRoute: "FRESH_REGISTRATION" }), "registration-resource-no-claimable-mailbox", undefined],
    ["the related-unusable-mail VERIFY_EMAIL wait", "VERIFY_EMAIL", () => accepted({
      version: 3, milestone: "OBSERVED", accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED",
      credentialRef: BOUND, authStateRef: AUTH_STATE, mailboxLeaseRef: "reservation-lifecycle-proof",
    }), "email-verification-mail-timeout:verification_mailbox_timeout:related_message_has_no_supported_link_or_code", undefined],
  ] as const)("grants no recovery outside observation/login for %s (legacy: %s)", (_label, legacyStage, state, diagnosticRef, stageFence) => {
    const reduced = reducer.reduce(state(), stop(diagnosticRef), stageFence, PROOF);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef });
    expect(reduced.state.automaticRecovery).toBeUndefined();

    const legacy = reducer.reduce(state(), stop(diagnosticRef), stageFence);
    expect(legacy.next).toBe(legacyStage);
    expect(legacy.state.result).toBeNull();
  });

  it("still re-observes after a resource failure before the observation", () => {
    const reduced = reducer.reduce(accepted(), stop("registration-resource-no-claimable-mailbox"), undefined, PROOF);
    expect(reduced.next).toBe("OBSERVE_CURRENT_STATE");
    expect(reduced.state).toMatchObject({ result: null, automaticRecovery: { stage: "OBSERVE_CURRENT_STATE", attempts: 1, decision: "REFRESH_RESOURCE" } });

    const fenced = reducer.reduce(accepted(), stop("worker-timeout"), fence("OBSERVE_CURRENT_STATE"), PROOF);
    expect(fenced.next).toBe("OBSERVE_CURRENT_STATE");
    expect(fenced.state).toMatchObject({ result: null, automaticRecovery: { stage: "OBSERVE_CURRENT_STATE", attempts: 1, decision: "REOBSERVE" } });
  });

  it("retries the login stage only while the fence attests no LOGIN_SUBMIT, within the stage limit", () => {
    let state = observedProof();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const retry = reducer.reduce(state, stop("worker-timeout"), fence("CLEAN_LOGIN"), PROOF);
      expect(retry.next).toBe("CLEAN_LOGIN");
      expect(retry.state).toMatchObject({ result: null, credentialRef: BOUND, automaticRecovery: { stage: "CLEAN_LOGIN", attempts: attempt, decision: "RETRY_STAGE" } });
      state = retry.state;
    }
    const exhausted = reducer.reduce(state, stop("worker-timeout"), fence("CLEAN_LOGIN"), PROOF);
    expect(exhausted.next).toBeNull();
    expect(exhausted.state.result).toMatchObject({ kind: "STOPPED", disposition: "TRANSIENT" });

    // A LOGIN_SUBMIT that may have happened is never retried, only reconciled.
    const mutated = reducer.reduce(observedProof(), stop("worker-timeout"), fence("CLEAN_LOGIN", false), PROOF);
    expect(mutated.next).toBeNull();
    const pending = reducer.reduce(observedProof(), loginUncertain(null), undefined, PROOF).state;
    const afterUncertain = reducer.reduce(pending, stop("worker-timeout"), fence("CLEAN_LOGIN"), PROOF);
    expect(afterUncertain.next).toBeNull();
    expect(afterUncertain.state.result).toMatchObject({ kind: "STOPPED" });
  });
});

describe("Root1425 login-only proof: projections", () => {
  it("projects the proof result as the ACCOUNT_PROVEN success outcome and run status", () => {
    const state = provenProof();
    expect(state.result?.kind).toBe("ACCOUNT_PROVEN");
    expect(terminalOutcome(state)).toBe("ACCOUNT_PROVEN");
    expect(platformStatus(state)).toBe("ACCOUNT_PROVEN");
    expect(isConveyorSuccessOutcome(terminalOutcome(state))).toBe(true);
    expect(isConveyorSuccessOutcome("ACCOUNT_PROVEN")).toBe(true);
    // The legacy ACCOUNT_PROVEN milestone (no result) is still an in-progress run.
    const legacy = reducer.reduce(observedLegacy(), cleanLogin()).state;
    expect(legacy.result).toBeNull();
    expect(platformStatus(legacy)).toBe("ACCOUNT_PROVEN");
    expect(toView(legacy)).toMatchObject({ state: "PROCESSING", milestone: "ACCOUNT_PROVEN" });
  });
});

describe("Root1425 login-only proof: reachable work", () => {
  type Edge = Readonly<{ fact: FulfillmentWorkFact; fence?: FulfillmentStopFence }>;
  /** Every fact a worker could report, shaped against the current state so that the fresh-proof guards can pass. */
  function edges(state: InternalFulfillment): Edge[] {
    const fresh = (state.latestPageState?.session.contextGeneration ?? 0) + 1;
    const page = pageState({ stage: "LOGGING_IN", contextGeneration: fresh, auth: "CLEAN_LOGIN_VERIFIED", observation: "sweep" });
    const facts: FulfillmentWorkFact[] = [
      observation("EXISTING_ACCOUNT", BOUND), observation("EXISTING_ACCOUNT", OTHER), observation("FRESH_REGISTRATION", null, true), observation("ACCOUNTLESS", null),
      { kind: "EXISTING_ACCOUNT_REJECTED", pageState: page, registrationPrefillReady: true, diagnosticRef: "existing-account-login-rejected" },
      cleanLogin({ freshContextGeneration: fresh }), cleanLogin({ freshContextGeneration: fresh, mutationIntentRef: null }), cleanLogin({ freshContextGeneration: fresh, credentialRef: OTHER }),
      { kind: "REGISTRATION_COMPLETED", pageState: page, credentialRef: "credential-fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", authStateRef: AUTH_STATE, mutationIntentRef: "mutation-register", verificationRequired: true },
      { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page, mutationIntentRef: "mutation-verify", artifactRef: "artifact-verify" },
      loginUncertain(null), loginUncertain(BOUND),
      ...(["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "PLACEMENT_WRITE"] as const).map((operation): FulfillmentWorkFact => ({
        kind: "MUTATION_DISPATCH_UNCERTAIN", operation, pageState: page, mutationIntentRef: `mutation-${operation.toLowerCase()}`, credentialRef: "credential-fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", authStateRef: AUTH_STATE, publicUrl: "https://proof.example.test/u/member",
      })),
      { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "LOGIN_SUBMIT", pageState: page, mutationIntentRef: LOGIN_MUTATION, disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "login-not-started" },
      loginReconciled("EFFECT_EXISTS"), loginReconciled("EFFECT_ABSENT"), loginReconciled("INDETERMINATE"),
      { kind: "PLACEMENT_COMPLETED", pageState: page, mutationIntentRef: "mutation-place", publicUrl: "https://proof.example.test/u/member", persistence: "PROVEN", dispatch: "CONFIRMED" },
      { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-not-visible" },
    ];
    const stops: Edge[] = ["worker-timeout", "registration-resource-no-claimable-mailbox"].flatMap((diagnosticRef) => [
      { fact: stop(diagnosticRef) },
      ...(["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "PLACE"] as const).map((stage) => ({ fact: stop(diagnosticRef), fence: fence(stage) })),
    ]);
    return [...facts.map((fact) => ({ fact })), ...stops];
  }

  function tryReduce(state: InternalFulfillment, edge: Edge, accountProof: FulfillmentAccountProofScope | undefined) {
    try { return reducer.reduce(state, edge.fact, edge.fence, accountProof); } catch { return null; }
  }

  function sweep(accountProof: FulfillmentAccountProofScope | undefined, depth: number) {
    const nexts = new Set<WorkKind>();
    const results: Array<NonNullable<InternalFulfillment["result"]>> = [];
    const placementStates = new Set<string>();
    let frontier: InternalFulfillment[] = [accepted()];
    const seen = new Set<string>();
    for (let level = 0; level < depth && frontier.length; level++) {
      const following: InternalFulfillment[] = [];
      for (const state of frontier) {
        for (const edge of edges(state)) {
          const reduced = tryReduce(state, edge, accountProof);
          if (!reduced || reduced.state === state) continue;
          if (reduced.next) nexts.add(reduced.next);
          placementStates.add(reduced.state.placementState);
          if (reduced.state.result) { results.push(reduced.state.result); continue; }
          const key = JSON.stringify([reduced.state.milestone, reduced.state.accountRoute, reduced.state.accountState, reduced.state.credentialRef, reduced.state.pendingReconciliation, reduced.state.recoveryAttempts, reduced.state.latestPageState?.session.contextGeneration]);
          if (seen.has(key)) continue;
          seen.add(key);
          following.push(reduced.state);
        }
      }
      frontier = following;
    }
    return { nexts, results, placementStates };
  }

  it("never schedules work outside observation, login and reconciliation, and settles only ACCOUNT_PROVEN of the bound credential or STOPPED", () => {
    const { nexts, results, placementStates } = sweep(PROOF, 6);
    expect([...nexts].sort()).toEqual([...ACCOUNT_PROOF_WORK_KINDS].sort());
    expect([...placementStates]).toEqual(["NONE"]);
    expect(new Set(results.map((result) => result.kind))).toEqual(new Set(["ACCOUNT_PROVEN", "STOPPED"]));
    for (const result of results) if (result.kind === "ACCOUNT_PROVEN") expect(result.credentialRef).toBe(BOUND);
  });

  it("is not vacuous: the same facts without the proof scope reach registration, e-mail verification and placement", () => {
    const { nexts, results } = sweep(undefined, 4);
    for (const kind of ["REGISTER", "VERIFY_EMAIL", "PLACE", "VERIFY_PUBLIC"] as const) expect(nexts.has(kind)).toBe(true);
    expect(results.some((result) => result.kind === "ACCOUNT_PROVEN")).toBe(false);
  });
});
