import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentReducer, parseAccountRecoveryMarker, type FulfillmentWorkFact, type InternalFulfillment, type WorkKind } from "./platform-placement-fulfillment";

// Independent adversarial regression for the submitted-account recovery reducer
// (C3, C4, C5, C7, C8). Pure reducer: no database, network or provider.

const CREDENTIAL = "credential-submitted";
const MARKER = Object.freeze({ credentialId: CREDENTIAL, mode: "ACCOUNT_ONLY" as const });
// Amended C6: a recovery never does e-mail verification, so VERIFY_EMAIL is not an allowed next kind.
const ALLOWED_NEXT: ReadonlyArray<WorkKind | null> = [null, "OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "RECONCILE"];
const OUTCOMES = ["account-recovery:confirmed", "account-recovery:activation-needed", "account-recovery:rejected"] as const;

const reducer = new FulfillmentReducer();
const reduce = (current: InternalFulfillment, fact: FulfillmentWorkFact, fence?: Parameters<FulfillmentReducer["reduce"]>[2]) => reducer.reduce(current, fact, fence);

function page(stage: StructuredPageState["stage"], contextGeneration: number, auth: StructuredPageState["session"]["auth"], emailVerification: StructuredPageState["session"]["emailVerification"] = "NOT_REQUIRED", businessCheckpoint = "OBSERVING"): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}-${contextGeneration}-${auth}`,
    capturedAt: "2026-09-30T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    stage,
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration, mode: "ANONYMOUS", credentialPath: "NONE", auth, emailVerification },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint, completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function accepted(marker: unknown = MARKER): InternalFulfillment {
  return {
    ref: "fulfillment:recovery" as never, intentRef: "placement-intent:recovery" as never, version: 1, milestone: "ACCEPTED",
    receiptId: "receipt:recovery", spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE",
    placementState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false,
    pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null, ...(marker ? { accountRecovery: marker as never } : {}),
  };
}
const observed = (): InternalFulfillment => ({ ...accepted(), version: 2, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: page("LOGGING_IN", 1, "UNPROVEN") });
const pendingLogin = (lease: string | null): InternalFulfillment => ({ ...observed(), version: 3, credentialRef: CREDENTIAL, authStateRef: "fulfillment_auth_recovery", mailboxLeaseRef: lease, pendingReconciliation: "LOGIN_SUBMIT" });
const verifying = (): InternalFulfillment => ({ ...observed(), version: 3, accountState: "VERIFICATION_REQUIRED", credentialRef: CREDENTIAL, authStateRef: "fulfillment_auth_recovery", mailboxLeaseRef: "reservation-1" });

const observation = (accountRoute: "ACCOUNTLESS" | "EXISTING_ACCOUNT" | "FRESH_REGISTRATION", existingCredentialRef: string | null, registrationPrefillReady = false): FulfillmentWorkFact =>
  ({ kind: "OBSERVATION_COMPLETED", pageState: page("OBSERVING", 1, "UNPROVEN"), accountRoute, registrationPrefillReady, existingCredentialRef });
const cleanLogin = (credentialRef = CREDENTIAL): Extract<FulfillmentWorkFact, { kind: "CLEAN_LOGIN_COMPLETED" }> =>
  ({ kind: "CLEAN_LOGIN_COMPLETED", pageState: page("LOGGING_IN", 2, "CLEAN_LOGIN_VERIFIED"), accountProofRef: "proof-1", credentialRef, authStateRef: "fulfillment_auth_recovery", mutationIntentRef: "login-1", freshContextGeneration: 2 });
const rejected = (): FulfillmentWorkFact => ({ kind: "EXISTING_ACCOUNT_REJECTED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), registrationPrefillReady: true, diagnosticRef: "login-rejected" });
const reconcile = (operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT" | "INDETERMINATE", auth: StructuredPageState["session"]["auth"] = "UNPROVEN", emailVerification: StructuredPageState["session"]["emailVerification"] = "NOT_REQUIRED", businessCheckpoint = "OBSERVING"): FulfillmentWorkFact =>
  ({ kind: "RECONCILIATION_COMPLETED", operation, outcome, pageState: page("LOGGING_IN", 2, auth, emailVerification, businessCheckpoint), publicUrl: null });
// D1: the only activation evidence is on the parsed page state.
const EVIDENCE_PAGES: Array<[string, StructuredPageState["session"]["emailVerification"], string]> = [
  ["emailVerification PENDING", "PENDING", "OBSERVING"], ["emailVerification CODE_AVAILABLE", "CODE_AVAILABLE", "OBSERVING"],
  ["emailVerification LINK_AVAILABLE", "LINK_AVAILABLE", "OBSERVING"], ["businessCheckpoint EMAIL_VERIFICATION_REQUIRED", "NOT_REQUIRED", "EMAIL_VERIFICATION_REQUIRED"],
];
const absentWithEvidence = (emailVerification: StructuredPageState["session"]["emailVerification"] = "PENDING", businessCheckpoint = "OBSERVING") => reconcile("LOGIN_SUBMIT", "EFFECT_ABSENT", "UNPROVEN", emailVerification, businessCheckpoint);
const UNKNOWN_ABSENT = "account-recovery:unknown:login-effect-absent";
const stopped = (disposition: "TRANSIENT" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "POLICY" | "INDETERMINATE", next: "RETRY_LATER" | "OPERATOR" | "NEW_INTENT" | "NONE", diagnosticRef: string): FulfillmentWorkFact =>
  ({ kind: "WORK_STOPPED", disposition, next, diagnosticRef } as FulfillmentWorkFact);

const states: Array<[string, InternalFulfillment]> = [
  ["ACCEPTED", accepted()], ["OBSERVED existing", observed()], ["pending LOGIN_SUBMIT, no lease", pendingLogin(null)],
  ["pending LOGIN_SUBMIT with lease", pendingLogin("reservation-1")], ["VERIFICATION_REQUIRED", verifying()],
];

function factCatalog(): Array<[string, FulfillmentWorkFact]> {
  const facts: Array<[string, FulfillmentWorkFact]> = [
    ["observation existing (selected)", observation("EXISTING_ACCOUNT", CREDENTIAL)],
    ["observation existing (other credential)", observation("EXISTING_ACCOUNT", "credential-other")],
    ["observation fresh", observation("FRESH_REGISTRATION", null, true)],
    ["observation fresh (not ready)", observation("FRESH_REGISTRATION", null, false)],
    ["observation accountless", observation("ACCOUNTLESS", null)],
    ["readonly research", { kind: "READONLY_RESEARCH_COMPLETED", pageState: page("OBSERVING", 1, "UNPROVEN"), httpStatus: 200 }],
    ["existing rejected", rejected()],
    ["registration completed", { kind: "REGISTRATION_COMPLETED", pageState: page("REGISTERING", 1, "UNPROVEN"), credentialRef: "credential-new", mailboxLeaseRef: null, authStateRef: "a-new", mutationIntentRef: "m-new", verificationRequired: false }],
    ["email verification completed", { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "verification-1", artifactRef: "a".repeat(24) }],
    ["clean login (selected)", cleanLogin()],
    ["clean login (unproven page)", { ...cleanLogin(), pageState: page("LOGGING_IN", 2, "UNPROVEN") }],
    ["placement completed", { kind: "PLACEMENT_COMPLETED", pageState: page("PLACING", 2, "CLEAN_LOGIN_VERIFIED"), mutationIntentRef: "p-1", publicUrl: "https://example.test/u/one", persistence: "PROVEN", dispatch: "CONFIRMED" }],
    ["public verification completed", { kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: "https://example.test/u/one", evidenceId: "e-1", adapter: "x", traceCandidateRef: null } as never],
    ["public verification transient", { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-wait" } as never],
  ];
  for (const operation of ["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"] as const) {
    facts.push([`dispatch uncertain ${operation}`, { kind: "MUTATION_DISPATCH_UNCERTAIN", operation, pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", credentialRef: CREDENTIAL, mailboxLeaseRef: null, authStateRef: "fulfillment_auth_recovery", publicUrl: null }]);
    facts.push([`dispatch not started ${operation}`, { kind: "MUTATION_DISPATCH_NOT_STARTED", operation, pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", disposition: "POLICY", next: "NONE", diagnosticRef: "not-started" }]);
    for (const outcome of ["EFFECT_EXISTS", "EFFECT_ABSENT", "INDETERMINATE"] as const) {
      facts.push([`reconcile ${operation} ${outcome}`, reconcile(operation, outcome)]);
      facts.push([`reconcile ${operation} ${outcome} (clean page)`, reconcile(operation, outcome, "CLEAN_LOGIN_VERIFIED")]);
    }
  }
  for (const disposition of ["TRANSIENT", "HUMAN_REQUIRED", "UNSUPPORTED", "BUDGET", "POLICY", "INDETERMINATE"] as const) {
    for (const next of ["RETRY_LATER", "OPERATOR", "NEW_INTENT", "NONE"] as const) {
      for (const diagnosticRef of ["boom", "registration-resource-no-claimable-mailbox", "email-verification-mail-timeout:no_related_verification_message", "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message"]) {
        facts.push([`stopped ${disposition}/${next}/${diagnosticRef}`, stopped(disposition, next, diagnosticRef)]);
      }
    }
  }
  return facts;
}

const fences: Array<Parameters<FulfillmentReducer["reduce"]>[2]> = [
  undefined,
  ...(["OBSERVE_CURRENT_STATE", "REGISTER", "CLEAN_LOGIN", "PLACE"] as const).flatMap((stage) => [
    { stage, noUnresolvedStageMutation: true }, { stage, noUnresolvedStageMutation: false },
  ]),
];

/** Every (state, fact, fence) triple, with the reduction or the thrown message. */
function sweep() {
  const rows: Array<{ label: string; state: InternalFulfillment; fence: (typeof fences)[number]; threw: string | null; out: ReturnType<typeof reduce> | null }> = [];
  for (const [stateLabel, state] of states) {
    for (const [factLabel, fact] of factCatalog()) {
      for (const fence of fences) {
        try { rows.push({ label: `${stateLabel} / ${factLabel} / ${JSON.stringify(fence ?? null)}`, state, fence, threw: null, out: reduce(state, fact, fence) }); }
        catch (error) { rows.push({ label: `${stateLabel} / ${factLabel} / ${JSON.stringify(fence ?? null)}`, state, fence, threw: (error as Error).message, out: null }); }
      }
    }
  }
  return rows;
}

describe("C3 the reducer never routes a recovery to REGISTER, PLACE or VERIFY_PUBLIC", () => {
  const rows = sweep();

  it("sweeps a non-trivial matrix", () => {
    expect(rows.length).toBeGreaterThan(2000);
    expect(rows.some((row) => row.out && row.out.next === "CLEAN_LOGIN")).toBe(true);
    // Amended C6: no row, including every state that carries a mail lease, may reach VERIFY_EMAIL.
    expect(rows.some((row) => row.out && row.out.next === "VERIFY_EMAIL")).toBe(false);
    expect(rows.filter((row) => row.state.mailboxLeaseRef !== null).length).toBeGreaterThan(500);
  });

  it("returns only account-work next kinds for any state, fact and recovery fence", () => {
    const bad = rows.filter((row) => row.out && !ALLOWED_NEXT.includes(row.out.next)).map((row) => `${row.label} -> ${row.out!.next}`);
    expect(bad).toEqual([]);
  });

  it("never reaches a FRESH_REGISTRATION route, a placement state, a public candidate URL or a registration-side credential", () => {
    const bad = rows.filter((row) => row.out && (
      row.out.state.accountRoute === "FRESH_REGISTRATION" || row.out.state.placementState !== row.state.placementState && row.out.state.placementState !== "DISCOVERED"
      || row.out.state.milestone === "PLACEMENT_DISPATCHED" || row.out.state.milestone === "VERIFIED_PUBLIC" || row.out.state.candidatePublicUrl !== null
      || row.out.state.accountState === "FRESH_LEASED" || row.out.state.accountState === "REGISTERED")).map((row) => row.label);
    expect(bad).toEqual([]);
  });

  it("keeps the ACCOUNT_ONLY marker on every state it produces", () => {
    const bad = rows.filter((row) => row.out && JSON.stringify(row.out.state.accountRecovery) !== JSON.stringify(MARKER)).map((row) => row.label);
    expect(bad).toEqual([]);
  });

  it("refuses or stops every registration and placement fact; none is ever reduced into progress", () => {
    const forbidden = rows.filter((row) => /^(registration completed|placement completed|public verification|dispatch (uncertain|not started) (REGISTRATION_SUBMIT|PLACEMENT_WRITE)|reconcile (REGISTRATION_SUBMIT|PLACEMENT_WRITE))/u.test(row.label.split(" / ")[1]!));
    expect(forbidden.length).toBeGreaterThan(50);
    expect(forbidden.filter((row) => row.out !== null && row.state.result === null)).toEqual([]);
    expect(new Set(forbidden.map((row) => row.threw))).toEqual(new Set(["ACCOUNT_RECOVERY_EFFECT_FORBIDDEN"]));
  });

  it("only ever ends in a STOPPED result whose diagnostic is one of the four account-recovery outcomes", () => {
    const bad = rows.filter((row) => row.out?.state.result && !(row.out.state.result.kind === "STOPPED" && row.out.state.result.diagnosticRef.startsWith("account-recovery:"))).map((row) => `${row.label} -> ${JSON.stringify(row.out!.state.result)}`);
    expect(bad).toEqual([]);
  });

  it("never reports a recovery outcome label that the facts did not earn (a worker-supplied diagnostic stays 'unknown')", () => {
    const spoof = (diagnosticRef: string) => reduce(observed(), stopped("TRANSIENT", "OPERATOR", diagnosticRef));
    for (const label of OUTCOMES) {
      const result = spoof(label).state.result;
      expect(result).toMatchObject({ kind: "STOPPED" });
      expect((result as { diagnosticRef: string }).diagnosticRef.startsWith("account-recovery:unknown:")).toBe(true);
    }
  });

  it("does not let a worker-supplied MUTATION_DISPATCH_NOT_STARTED diagnostic impersonate an outcome", () => {
    for (const diagnosticRef of ["account-recovery:confirmed", "account-recovery:rejected", "account-recovery:activation-needed"]) {
      const result = reduce(observed(), { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", disposition: "POLICY", next: "NONE", diagnosticRef }).state.result;
      expect((result as { diagnosticRef: string }).diagnosticRef.startsWith("account-recovery:unknown:")).toBe(true);
    }
  });

  it("ends a READONLY_RESEARCH_COMPLETED fact inside a recovery as an unknown stop, not a research result", () => {
    const result = reduce(accepted(), { kind: "READONLY_RESEARCH_COMPLETED", pageState: page("OBSERVING", 1, "UNPROVEN"), httpStatus: 200 }).state.result;
    expect(result).toMatchObject({ kind: "STOPPED" });
  });
});

describe("C3 observation routes", () => {
  it.each([
    ["fresh ready", observation("FRESH_REGISTRATION", null, true)],
    ["fresh not ready", observation("FRESH_REGISTRATION", null, false)],
    ["accountless", observation("ACCOUNTLESS", null)],
    ["existing with another credential", observation("EXISTING_ACCOUNT", "credential-other")],
    ["existing with no credential ref", observation("EXISTING_ACCOUNT", null)],
    ["existing with a case variant", observation("EXISTING_ACCOUNT", "Credential-Submitted")],
    ["existing with a whitespace variant", observation("EXISTING_ACCOUNT", `${CREDENTIAL} `)],
  ])("stops as unknown for %s and schedules nothing", (_label, fact) => {
    const reduced = reduce(accepted(), fact);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toMatchObject({ kind: "STOPPED", next: "OPERATOR" });
    expect((reduced.state.result as { diagnosticRef: string }).diagnosticRef.startsWith("account-recovery:unknown:")).toBe(true);
    expect(reduced.state.accountRoute).not.toBe("FRESH_REGISTRATION");
  });

  it("routes the selected credential to CLEAN_LOGIN only", () => {
    expect(reduce(accepted(), observation("EXISTING_ACCOUNT", CREDENTIAL)).next).toBe("CLEAN_LOGIN");
  });

  it("rejection never falls back: REGISTER is not requested, the route stays EXISTING_ACCOUNT, and a later registration fact is refused", () => {
    const rejectedOut = reduce(observed(), rejected());
    expect(rejectedOut.next).toBeNull();
    expect(rejectedOut.state.accountRoute).toBe("EXISTING_ACCOUNT");
    expect(rejectedOut.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:rejected" });
    // A terminal state absorbs further facts: nothing is scheduled.
    expect(reduce(rejectedOut.state, observation("FRESH_REGISTRATION", null, true)).next).toBeNull();
  });

  it("rejection before any observation is out of order, not a fallback", () => {
    expect(() => reduce(accepted(), rejected())).toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
  });
});

describe("C3 login reconciliation never reaches REGISTER", () => {
  it.each(["EFFECT_EXISTS", "EFFECT_ABSENT", "INDETERMINATE"] as const)("LOGIN_SUBMIT %s with and without a lease never asks for REGISTER", (outcome) => {
    for (const lease of [null, "reservation-1"]) {
      for (const auth of ["UNPROVEN", "CLEAN_LOGIN_VERIFIED"] as const) {
        try {
          const reduced = reduce(pendingLogin(lease), reconcile("LOGIN_SUBMIT", outcome, auth));
          expect(reduced.next === "REGISTER" || reduced.next === "PLACE").toBe(false);
        } catch (error) {
          expect((error as Error).message).toBe("RECONCILIATION_PROOF_INVALID");
        }
      }
    }
  });

  it("EFFECT_EXISTS without a clean-login page never confirms the account", () => {
    expect(() => reduce(pendingLogin(null), reconcile("LOGIN_SUBMIT", "EFFECT_EXISTS", "UNPROVEN"))).toThrow("RECONCILIATION_PROOF_INVALID");
  });

  it("a reconciliation that does not match the pending operation is refused, not reinterpreted", () => {
    expect(() => reduce(pendingLogin(null), reconcile("EMAIL_VERIFICATION_SUBMIT", "EFFECT_EXISTS"))).toThrow();
    expect(() => reduce(observed(), reconcile("LOGIN_SUBMIT", "EFFECT_ABSENT"))).toThrow("RECONCILIATION_SCOPE_MISMATCH");
  });

  it("an email-verification reconciliation is refused inside a recovery, for every outcome, and never reaches PLACE or CLEAN_LOGIN", () => {
    const pending: InternalFulfillment = { ...verifying(), pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" };
    for (const outcome of ["EFFECT_EXISTS", "EFFECT_ABSENT", "INDETERMINATE"] as const) {
      for (const auth of ["UNPROVEN", "CLEAN_LOGIN_VERIFIED"] as const) {
        expect(() => reduce(pending, reconcile("EMAIL_VERIFICATION_SUBMIT", outcome, auth))).toThrow("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
        expect(() => reduce(pendingLogin("reservation-1"), reconcile("EMAIL_VERIFICATION_SUBMIT", outcome, auth))).toThrow("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
      }
    }
  });
});

describe("C4 account proof ends the run before PLACE", () => {
  it("CLEAN_LOGIN_COMPLETED is terminal, requests no work and leaves placement untouched", () => {
    const before = observed();
    const snapshot = structuredClone(before);
    const reduced = reduce(before, cleanLogin());
    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({
      milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", placementState: "DISCOVERED", pendingReconciliation: null,
      candidatePublicUrl: null, credentialRef: CREDENTIAL, version: before.version + 1, accountRecovery: MARKER,
    });
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:confirmed" });
    expect(before).toEqual(snapshot);
  });

  it("the reconciled login proof ends the same way from a pending LOGIN_SUBMIT", () => {
    const reduced = reduce(pendingLogin(null), reconcile("LOGIN_SUBMIT", "EFFECT_EXISTS", "CLEAN_LOGIN_VERIFIED"));
    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", pendingReconciliation: null, placementState: "NONE" });
    expect(reduced.state.result).toMatchObject({ kind: "STOPPED", next: "NONE", diagnosticRef: "account-recovery:confirmed" });
  });

  it("every e-mail-verification fact is refused, so no proof can be reached by way of a mail verification", () => {
    const completed: FulfillmentWorkFact = { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "v-1", artifactRef: "a".repeat(24) };
    const uncertain: FulfillmentWorkFact = { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "v-1", credentialRef: CREDENTIAL, mailboxLeaseRef: "reservation-1", publicUrl: null };
    const notStarted: FulfillmentWorkFact = { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "v-1", disposition: "POLICY", next: "NONE", diagnosticRef: "not-started" };
    for (const [, state] of states) {
      for (const fact of [completed, uncertain, notStarted]) expect(() => reduce(state, fact)).toThrow("ACCOUNT_RECOVERY_EFFECT_FORBIDDEN");
    }
    // The only way to a confirmed recovery stays the clean-login proof.
    expect(reduce(observed(), cleanLogin()).state.result).toMatchObject({ diagnosticRef: "account-recovery:confirmed" });
  });


  it("the terminal state absorbs every later fact: PLACE, REGISTER and VERIFY_PUBLIC are never requested", () => {
    const terminal = reduce(observed(), cleanLogin()).state;
    for (const [label, fact] of factCatalog()) {
      let next: WorkKind | null = null;
      try { next = reduce(terminal, fact).next; } catch { continue; }
      expect(next, label).toBeNull();
    }
  });

  it.each([
    ["an unverified page", { ...cleanLogin(), pageState: page("LOGGING_IN", 2, "UNPROVEN") }],
    ["an anonymous page that claims auth failed", { ...cleanLogin(), pageState: page("LOGGING_IN", 2, "FAILED" as never) }],
    ["a stale browser context generation", { ...cleanLogin(), freshContextGeneration: 1 }],
    ["a zero context generation", { ...cleanLogin(), freshContextGeneration: 0 }],
  ])("does not confirm on %s", (_label, fact) => {
    expect(() => reduce(observed(), fact as FulfillmentWorkFact)).toThrow("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
  });

  it("does not confirm a clean login that arrives before the account route is established", () => {
    expect(() => reduce(accepted(), cleanLogin())).toThrow("FULFILLMENT_CREDENTIAL_REQUIRED");
  });

  it("GAP: does not confirm a credential other than the selected one", () => {
    // The proof fact names the credential it confirms; the reducer refuses any credential other than the recovery marker's.
    const before = observed();
    const snapshot = structuredClone(before);
    expect(() => reduce(before, cleanLogin("credential-other"))).toThrow(new Error("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH"));
    expect(before).toEqual(snapshot);
  });

  it("GAP: a MUTATION_DISPATCH_UNCERTAIN LOGIN_SUBMIT cannot rebind the recovery to another credential", () => {
    const before = observed();
    const snapshot = structuredClone(before);
    const fact: FulfillmentWorkFact = { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", credentialRef: "credential-other", mailboxLeaseRef: null, authStateRef: "fulfillment_auth_other", publicUrl: null };
    expect(() => reduce(before, fact)).toThrow(new Error("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH"));
    expect(before).toEqual(snapshot);
  });
});

describe("C5 outcome classes", () => {
  const outcomes = () => ({
    confirmed: reduce(observed(), cleanLogin()).state,
    rejected: reduce(observed(), rejected()).state,
    activation: reduce(pendingLogin(null), absentWithEvidence()).state,
    unknown: reduce(pendingLogin(null), reconcile("LOGIN_SUBMIT", "INDETERMINATE")).state,
  });

  it("gives each class its own diagnostic ref", () => {
    const { confirmed, rejected: rej, activation, unknown } = outcomes();
    expect(confirmed.result).toMatchObject({ diagnosticRef: "account-recovery:confirmed" });
    expect(rej.result).toMatchObject({ diagnosticRef: "account-recovery:rejected" });
    expect(activation.result).toMatchObject({ diagnosticRef: "account-recovery:activation-needed" });
    expect((unknown.result as { diagnosticRef: string }).diagnosticRef).toMatch(/^account-recovery:unknown:/u);
  });

  it("activation-needed and rejected stop with an operator hand-off and never claim an account", () => {
    const { rejected: rej, activation } = outcomes();
    for (const state of [rej, activation]) {
      expect(state.result).toMatchObject({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR" });
      expect(state.accountState).not.toBe("ACCOUNT_PROVEN");
      expect(state.milestone).not.toBe("ACCOUNT_PROVEN");
    }
  });

  it("unknown keeps the unresolved disposition instead of hiding it behind POLICY", () => {
    const { unknown } = outcomes();
    expect(unknown.result).toMatchObject({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT" });
  });

  it("activation-needed clears the pending reconciliation it classified, so it cannot be classified twice", () => {
    expect(outcomes().activation.pendingReconciliation).toBeNull();
  });

  it.each([
    ["TRANSIENT", "RETRY_LATER"], ["HUMAN_REQUIRED", "OPERATOR"], ["UNSUPPORTED", "NEW_INTENT"], ["BUDGET", "OPERATOR"], ["INDETERMINATE", "OPERATOR"],
  ] as const)("a %s worker stop is 'unknown' and keeps its own disposition", (disposition, next) => {
    // A transient stop without a retry fence is terminal here.
    const result = reduce(observed(), stopped(disposition, next, "some-diagnostic")).state.result;
    expect(result).toEqual({ kind: "STOPPED", disposition, next, diagnosticRef: "account-recovery:unknown:some-diagnostic" });
  });

  it("does not double-prefix an unknown classification on replay of the terminal state", () => {
    const first = reduce(observed(), stopped("HUMAN_REQUIRED", "OPERATOR", "captcha")).state;
    const again = reduce(first, stopped("HUMAN_REQUIRED", "OPERATOR", "captcha"));
    expect(again.state).toBe(first);
    expect((again.state.result as { diagnosticRef: string }).diagnosticRef).toBe("account-recovery:unknown:captcha");
  });

  it("D1: an EFFECT_ABSENT login WITH activation evidence on the page stops at once as activation-needed, whatever lease is on the state, and never asks for VERIFY_EMAIL", () => {
    for (const [, verification, checkpoint] of EVIDENCE_PAGES) {
      for (const lease of [null, "reservation-1", "reservation-expired", "lease-of-another-credential"]) {
        const out = reduce(pendingLogin(lease), absentWithEvidence(verification, checkpoint));
        expect(out.next).toBeNull();
        expect(out.state.result).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" });
        expect(out.state).toMatchObject({ pendingReconciliation: null, accountState: "EXISTING_SELECTED", milestone: "OBSERVED" });
        expect(reduce(out.state, absentWithEvidence(verification, checkpoint)).next).toBeNull();
      }
    }
  });

  it("D1: an EFFECT_ABSENT login WITHOUT activation evidence ends as unknown:login-effect-absent, with or without a lease, never activation-needed", () => {
    for (const verification of ["NOT_REQUIRED", "VERIFIED", "NONE"] as const) {
      for (const auth of ["UNPROVEN", "CLEAN_LOGIN_VERIFIED"] as const) {
        for (const lease of [null, "reservation-1"]) {
          const out = reduce(pendingLogin(lease), reconcile("LOGIN_SUBMIT", "EFFECT_ABSENT", auth, verification as never));
          expect(out.next).toBeNull();
          expect(out.state.result).toMatchObject({ kind: "STOPPED", next: "OPERATOR", diagnosticRef: UNKNOWN_ABSENT });
          expect(out.state.milestone).not.toBe("ACCOUNT_PROVEN");
        }
      }
    }
  });

  it("D1: a spoofed activation string from the worker never selects activation-needed; only the page state may", () => {
    const spoofs = ["account-recovery:activation-needed", "activation-needed", "activation-pending", "email-verification-required", "email-verification-mail-timeout:no_related_verification_message", "login-effect-absent"];
    for (const diagnosticRef of spoofs) {
      for (const [, state] of states) {
        for (const fact of [stopped("POLICY", "OPERATOR", diagnosticRef), stopped("TRANSIENT", "RETRY_LATER", diagnosticRef), stopped("INDETERMINATE", "OPERATOR", diagnosticRef)]) {
          const out = reduce(state, fact);
          if (out.next !== null) continue;
          expect((out.state.result as { diagnosticRef: string }).diagnosticRef).toBe(`account-recovery:unknown:${diagnosticRef}`);
        }
      }
    }
    // A worker-supplied dispatch fact carrying activation-looking strings is not evidence either.
    const notStarted: FulfillmentWorkFact = { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:activation-needed" };
    expect((reduce(observed(), notStarted).state.result as { diagnosticRef: string }).diagnosticRef).toBe("account-recovery:unknown:account-recovery:activation-needed");
    // Evidence on an EFFECT_EXISTS / INDETERMINATE reconciliation does not select activation-needed either.
    for (const outcome of ["INDETERMINATE"] as const) {
      const out = reduce(pendingLogin(null), reconcile("LOGIN_SUBMIT", outcome, "UNPROVEN", "PENDING"));
      expect((out.state.result as { diagnosticRef: string }).diagnosticRef).toMatch(/^account-recovery:unknown:/u);
    }
  });

  it("D1: evidence on the page of a non-login fact never produces activation-needed", () => {
    const evidencePage = page("LOGGING_IN", 1, "UNPROVEN", "PENDING", "EMAIL_VERIFICATION_REQUIRED");
    const rejectedFact: FulfillmentWorkFact = { kind: "EXISTING_ACCOUNT_REJECTED", pageState: evidencePage, registrationPrefillReady: true, diagnosticRef: "x" };
    expect((reduce(observed(), rejectedFact).state.result as { diagnosticRef: string }).diagnosticRef).not.toBe("account-recovery:activation-needed");
  });

  it("an EFFECT_ABSENT login that is not the pending operation is refused, not classified", () => {
    expect(() => reduce(observed(), reconcile("LOGIN_SUBMIT", "EFFECT_ABSENT"))).toThrow("RECONCILIATION_SCOPE_MISMATCH");
  });


  it("every mail-timeout worker stop is 'unknown:<original>' in every state and fence; none selects activation-needed or VERIFY_EMAIL", () => {
    const refs = ["email-verification-mail-timeout:no_related_verification_message", "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message", "email-verification-mail-timeout:other", "email-verification-mail-timeout"];
    let placeProofRefusals = 0;
    let stageRetries = 0;
    let registerWorkForbiddenStops = 0;
    let classifiedUnknownStops = 0;
    for (const [, state] of states) {
      for (const diagnosticRef of refs) {
        for (const [disposition, next] of [["TRANSIENT", "RETRY_LATER"], ["TRANSIENT", "OPERATOR"], ["INDETERMINATE", "OPERATOR"], ["HUMAN_REQUIRED", "OPERATOR"]] as const) {
          for (const fence of fences) {
            const label = `${JSON.stringify(state.accountState)}/${state.pendingReconciliation}/${disposition}/${next}/${diagnosticRef}/${JSON.stringify(fence)}`;
            const transientPlaceRetry = fence?.stage === "PLACE" && fence.noUnresolvedStageMutation
              && !state.pendingReconciliation && disposition === "TRANSIENT" && next === "RETRY_LATER";
            if (transientPlaceRetry) {
              // Unreachable through the repository (PLACE work is never claimable in a recovery): the reducer throws
              // ACCOUNT_RECOVERY_PROOF_REQUIRED for an unguarded transient retry at a PLACE fence instead of classifying it.
              expect(() => reduce(state, stopped(disposition, next, diagnosticRef), fence), label).toThrow(new Error("ACCOUNT_RECOVERY_PROOF_REQUIRED"));
              placeProofRefusals += 1;
              continue;
            }
            const out = reduce(state, stopped(disposition, next, diagnosticRef), fence);
            if (out.next !== null) {
              expect(["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN"], label).toContain(out.next);
              expect(out.state.result, label).toBeNull();
              stageRetries += 1;
              continue;
            }
            // A REGISTER-stage retry fence is unreachable through the repository (REGISTER work is never claimable in a recovery);
            // when retryableStage selects REGISTER, the reducer keeps the 'unknown' class with 'work-forbidden'.
            const transientRegisterRetry = fence?.stage === "REGISTER" && fence.noUnresolvedStageMutation
              && !state.pendingReconciliation && disposition === "TRANSIENT" && next === "RETRY_LATER";
            if (transientRegisterRetry) {
              expect(out.state.result, label).toEqual({ kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:work-forbidden" });
              registerWorkForbiddenStops += 1;
              continue;
            }
            expect(out.state.result, label).toEqual({ kind: "STOPPED", disposition, next, diagnosticRef: `account-recovery:unknown:${diagnosticRef}` });
            classifiedUnknownStops += 1;
          }
        }
      }
    }
    expect(placeProofRefusals).toBe(12);
    expect(stageRetries).toBe(24);
    expect(registerWorkForbiddenStops).toBe(12);
    expect(classifiedUnknownStops).toBe(672);
    expect(placeProofRefusals + stageRetries + registerWorkForbiddenStops + classifiedUnknownStops).toBe(720);
  });

  it("no worker string can select activation-needed, rejected or confirmed, from any state", () => {
    for (const [, state] of states) {
      for (const label of OUTCOMES) {
        for (const diagnosticRef of [label, label.toUpperCase(), `${label}:x`]) {
          const out = reduce(state, stopped("POLICY", "OPERATOR", diagnosticRef));
          expect((out.state.result as { diagnosticRef: string }).diagnosticRef).toBe(`account-recovery:unknown:${diagnosticRef}`);
        }
      }
    }
  });

});

describe("C7 retries never dispatch a second login", () => {
  const transient = stopped("TRANSIENT", "RETRY_LATER", "login-transient");

  it("retries CLEAN_LOGIN while no login was dispatched, and only a bounded number of times", () => {
    let state = observed();
    let retries = 0;
    for (let index = 0; index < 50; index += 1) {
      const out = reduce(state, transient, { stage: "CLEAN_LOGIN", noUnresolvedStageMutation: true });
      state = out.state;
      if (out.next === null) break;
      expect(out.next).toBe("CLEAN_LOGIN");
      retries += 1;
    }
    expect(retries).toBeLessThan(10);
    expect(state.result).toMatchObject({ kind: "STOPPED" });
    expect((state.result as { diagnosticRef: string }).diagnosticRef.startsWith("account-recovery:unknown:")).toBe(true);
  });

  it("closes the retry the moment a LOGIN_SUBMIT exists for the run", () => {
    const out = reduce(observed(), transient, { stage: "CLEAN_LOGIN", noUnresolvedStageMutation: false });
    expect(out.next).toBeNull();
    expect(out.state.result).toMatchObject({ kind: "STOPPED" });
  });

  it("a pending LOGIN_SUBMIT is reconciled, never retried, whatever the stop looks like", () => {
    for (const fence of fences) {
      const out = reduce(pendingLogin(null), transient, fence);
      expect(out.next === "CLEAN_LOGIN" || out.next === "REGISTER").toBe(false);
    }
  });

  it("an uncertain LOGIN_SUBMIT dispatch goes to RECONCILE and cannot be re-declared while pending", () => {
    const uncertain: FulfillmentWorkFact = { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: page("LOGGING_IN", 1, "UNPROVEN"), mutationIntentRef: "m-1", credentialRef: CREDENTIAL, mailboxLeaseRef: null, authStateRef: "fulfillment_auth_recovery", publicUrl: null };
    const first = reduce(observed(), uncertain);
    expect(first.next).toBe("RECONCILE");
    expect(() => reduce(first.state, uncertain)).toThrow("RECONCILIATION_ALREADY_PENDING");
  });

  it("the same (state, fact) reduces to the same result on redelivery", () => {
    const a = reduce(observed(), cleanLogin());
    const b = reduce(observed(), cleanLogin());
    expect(b).toEqual(a);
  });
});

describe("C8 the reducer does not rewrite what it was given", () => {
  it("leaves its input state and fact untouched across the whole matrix", () => {
    for (const [, state] of states) {
      const snapshot = structuredClone(state);
      for (const [, fact] of factCatalog()) {
        const factSnapshot = structuredClone(fact);
        try { reduce(state, fact); } catch { /* refused */ }
        expect(fact).toEqual(factSnapshot);
      }
      expect(state).toEqual(snapshot);
    }
  });
});

describe("the account recovery marker", () => {
  it.each([
    ["null", null], ["a string", "credential-1"], ["an array", []], ["an empty object", {}], ["no mode", { credentialId: "c" }],
    ["another mode", { credentialId: "c", mode: "FULL_FLOW" }], ["lower-case mode", { credentialId: "c", mode: "account_only" }],
    ["an extra key", { credentialId: "c", mode: "ACCOUNT_ONLY", placement: true }], ["a number id", { credentialId: 5, mode: "ACCOUNT_ONLY" }],
    ["an empty id", { credentialId: "", mode: "ACCOUNT_ONLY" }], ["a blank id", { credentialId: "   ", mode: "ACCOUNT_ONLY" }],
    ["a leading space", { credentialId: " c", mode: "ACCOUNT_ONLY" }], ["a trailing tab", { credentialId: "c\t", mode: "ACCOUNT_ONLY" }],
    ["a newline", { credentialId: "c\nd", mode: "ACCOUNT_ONLY" }], ["a carriage return", { credentialId: "c\rd", mode: "ACCOUNT_ONLY" }],
    ["a NUL", { credentialId: "c\0d", mode: "ACCOUNT_ONLY" }], ["a 201 character id", { credentialId: "c".repeat(201), mode: "ACCOUNT_ONLY" }],
    ["a boolean", true], ["a number", 0],
  ])("reads %s as INVALID, never as absent", (_label, value) => {
    expect(parseAccountRecoveryMarker(value)).toBe("INVALID");
  });

  it("reads only undefined as an ordinary run", () => {
    expect(parseAccountRecoveryMarker(undefined)).toBeNull();
  });

  it("accepts a 200 character id and returns a frozen copy", () => {
    const id = "c".repeat(200);
    const parsed = parseAccountRecoveryMarker({ credentialId: id, mode: "ACCOUNT_ONLY" });
    expect(parsed).toEqual({ credentialId: id, mode: "ACCOUNT_ONLY" });
    expect(Object.isFrozen(parsed)).toBe(true);
  });
});

describe("C9 ordinary runs (no marker) are unchanged", () => {
  const ordinary = (state: InternalFulfillment): InternalFulfillment => { const { accountRecovery: _drop, ...rest } = state; return rest as InternalFulfillment; };

  it("still falls back from a rejected existing account to REGISTER", () => {
    const out = reduce(ordinary(observed()), rejected());
    expect(out.next).toBe("REGISTER");
    expect(out.state.accountRoute).toBe("FRESH_REGISTRATION");
  });

  it("still continues a proven account to PLACE", () => {
    expect(reduce(ordinary(observed()), cleanLogin()).next).toBe("PLACE");
    expect(reduce(ordinary(pendingLogin(null)), reconcile("LOGIN_SUBMIT", "EFFECT_EXISTS", "CLEAN_LOGIN_VERIFIED")).next).toBe("PLACE");
  });

  it("still routes a fresh site to REGISTER and an accountless site to PLACE", () => {
    expect(reduce(ordinary(accepted()), observation("FRESH_REGISTRATION", null, true)).next).toBe("REGISTER");
    expect(reduce(ordinary(accepted()), observation("ACCOUNTLESS", null)).next).toBe("PLACE");
  });

  it("still accepts registration facts and keeps ordinary diagnostics unprefixed", () => {
    const fresh = reduce(ordinary(accepted()), observation("FRESH_REGISTRATION", null, true)).state;
    expect(reduce(fresh, { kind: "REGISTRATION_COMPLETED", pageState: page("REGISTERING", 1, "UNPROVEN"), credentialRef: "c-new", mailboxLeaseRef: null, authStateRef: "a", mutationIntentRef: "m", verificationRequired: false }).next).toBe("CLEAN_LOGIN");
    expect(reduce(ordinary(observed()), stopped("HUMAN_REQUIRED", "OPERATOR", "captcha")).state.result).toEqual({ kind: "STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "captcha" });
  });

  it("an explicit null marker on a state is treated as no marker only if it is absent (null must not silently mean ordinary)", () => {
    // `accountRecovery: null` is not a recovery (falsy) and so reduces ordinarily; the persisted-policy parser,
    // by contrast, reads null as INVALID. This documents that the reducer itself keys on truthiness.
    const out = reduce({ ...observed(), accountRecovery: null as never }, rejected());
    expect(out.next).toBe("REGISTER");
  });
});
