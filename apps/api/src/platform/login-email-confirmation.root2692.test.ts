import "reflect-metadata";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HTTP_CODE_METADATA } from "@nestjs/common/constants";
import {
  computeStructuredPageStateHashes, mailboxVerificationArtifactId, parseCanonicalStructuredPageState, parseLoginEmailConfirmationCapability, toSafeAccessibleName,
  type StructuredPageState,
} from "@veriflow/shared";
import { accountProofScope } from "./platform-account-proof";
import { acceptedEventId, assertFulfillmentMutationWorkScope, canonicalFact, loginEmailConfirmationArtifactEventId, loginEmailConfirmationClaimEventId, loginEmailConfirmationConsumedEventId, settledEventId } from "./placement-fulfillment-durable-internal";
import { applicableLoginEmailConfirmationCapability, bindLoginEmailConfirmationArtifactTx, closeUnreportedLoginEmailConfirmationTx, existingCredentialOfPolicy, loginEmailConfirmationSettlementTx } from "./platform-placement-fulfillment-durable";
import { clearLoginEmailConfirmationBindings, forgetLoginEmailConfirmationBinding, loginEmailConfirmationBinding, loginEmailConfirmationBindingCount, newLoginEmailConfirmationArtifactRef, rememberLoginEmailConfirmationBinding } from "./login-email-confirmation-binding-store";
import { LOGIN_EMAIL_CONFIRMATION_SUBMIT, loginEmailConfirmationSubmitShape, MutationAdmission, mutationSettlementReceiptRef, PrismaMutationAdmission, settleMutationDispatchTx } from "./platform-mutation-admission";
import { FulfillmentReducer, type FulfillmentAccountProofScope } from "./platform-placement-fulfillment-reducer";
import type { FulfillmentWorkFact, InternalFulfillment } from "./platform-placement-fulfillment-contract";
import { PlatformPlacementFulfillmentWorkerController } from "./platform-placement-fulfillment-worker.controller";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";

// Root2692 login-email-confirmation/v1. Synthetic values only; no database, mailbox, site or network.
const NOW = new Date("2026-11-08T12:00:00.000Z");
const CREDENTIAL = "credential-bound";
const CODE = "482913";
const capability = (over: Record<string, unknown> = {}) => ({ schema: "veriflow-login-email-confirmation-capability/v1", credentialRef: CREDENTIAL, siteHost: "site.test",
  mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: new Date(NOW.getTime() + 60_000).toISOString(), ...over });
const policy = (cap: unknown = capability()) => ({ executionScope: "FULL_FLOW", allowedEffects: "LIVE", existingAccountsByDomain: { "site.test": { credentialId: CREDENTIAL } }, loginEmailConfirmation: cap });

function codeState(over: Record<string, unknown> = {}): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const commitRef = `ev:${"c".repeat(64)}` as const;
  const ctl = (controlId: string, semanticRole: "EMAIL_VERIFICATION_CODE" | "UNKNOWN", button: boolean) => ({
    controlId, surfaceId: "verify-form", kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
    completion: button ? "UNKNOWN" : "EMPTY", capabilities: button ? ["CLICK"] : ["FILL"], validation: [] });
  const body: any = {
    schemaVersion: "structured-page-state/v1", observationId: "observation-code", capturedAt: NOW.toISOString(),
    site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/login/verify", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING", emailVerification: "CODE_AVAILABLE" },
    surfaces: [{ surfaceId: "verify-form", role: "VERIFICATION", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/login/verify", active: true, blockers: [],
      readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [commitRef] } }],
    controls: [ctl("code", "EMAIL_VERIFICATION_CODE", false), ctl("verify", "UNKNOWN", true)],
    actions: [
      { actionId: "fill-code", tool: "FILL", controlId: "code", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FILL:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
      { actionId: "submit-code", tool: "CLICK", controlId: "verify", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [evidenceRef, commitRef] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }, { ref: commitRef, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
    ...over,
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

describe("capability parse and apply", () => {
  it("applies only to the exact credential, the canonical origin's host and an unexpired instant", () => {
    expect(applicableLoginEmailConfirmationCapability(policy(), CREDENTIAL, "https://site.test", NOW)).toEqual(capability());
    expect(applicableLoginEmailConfirmationCapability(policy(), CREDENTIAL, "https://SITE.test", NOW)).toEqual(capability());
    expect(applicableLoginEmailConfirmationCapability(policy(), "credential-other", "https://site.test", NOW)).toBeNull();
    expect(applicableLoginEmailConfirmationCapability(policy(), null, "https://site.test", NOW)).toBeNull();
    expect(applicableLoginEmailConfirmationCapability(policy(), CREDENTIAL, "https://other.test", NOW)).toBeNull();
    expect(applicableLoginEmailConfirmationCapability(policy(), CREDENTIAL, "not a url", NOW)).toBeNull();
    expect(applicableLoginEmailConfirmationCapability(policy(), CREDENTIAL, "https://site.test", new Date(NOW.getTime() + 60_000))).toBeNull();
  });
  it.each([
    ["an extra key", { ...capability(), extra: 1 }], ["another schema", capability({ schema: "v2" })], ["two submits", capability({ maxConfirmationSubmits: 2 })],
    ["another mailbox source", capability({ mailboxSource: "REGISTRATION_RESERVATION" })], ["a bad host", capability({ siteHost: "Site.Test" })],
    ["a bad expiry", capability({ expiresAt: "soon" })], ["a bad credential ref", capability({ credentialRef: "bad ref!" })], ["nothing", null], ["an array", [capability()]],
  ])("is no capability at all for %s", (_label, cap) => {
    expect(parseLoginEmailConfirmationCapability(cap)).toBeNull();
    expect(applicableLoginEmailConfirmationCapability(policy(cap), CREDENTIAL, "https://site.test", NOW)).toBeNull();
  });
  it("reads the policy's one existing credential for the domain only", () => {
    expect(existingCredentialOfPolicy(policy(), "site.test")).toBe(CREDENTIAL);
    expect(existingCredentialOfPolicy(policy(), "other.test")).toBeNull();
    expect(existingCredentialOfPolicy({}, "site.test")).toBeNull();
  });
  it("a sibling loginEmailConfirmation key leaves the account-proof scope and its strict policy check unchanged", () => {
    const proof = { executionScope: "ACCOUNT_PROOF", allowedEffects: "LIVE", maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0,
      routeFence: { requiredRoute: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL" }, existingAccountsByDomain: { "site.test": { credentialId: CREDENTIAL } } };
    expect(accountProofScope({ ...proof, loginEmailConfirmation: capability() }, "site.test")).toEqual(accountProofScope(proof, "site.test"));
    expect(accountProofScope({ ...proof, loginEmailConfirmation: "garbage" }, "site.test")).toEqual({ credentialRef: CREDENTIAL });
    expect(() => accountProofScope({ ...proof, maxPlacementMutations: 1, loginEmailConfirmation: capability() }, "site.test")).toThrow("ACCOUNT_PROOF_POLICY_INVALID");
    expect(accountProofScope({ executionScope: "FULL_FLOW", loginEmailConfirmation: capability() }, "site.test")).toBeNull();
  });
});

describe("closed fact keys: the optional report", () => {
  const page = codeState();
  const discovery = (over: Record<string, unknown> = {}): any => ({ kind: "IDENTITY_DISCOVERY_OBSERVED", pageState: page, discoveryRef: `account-identity-discovery:${"c".repeat(64)}`,
    credentialRef: CREDENTIAL, mutationIntentRef: "mutation-login", freshContextGeneration: 2, outcome: "NONE", pages: [], ...over });
  const clean = (over: Record<string, unknown> = {}): any => ({ kind: "CLEAN_LOGIN_COMPLETED", pageState: page, accountProofRef: "proof", credentialRef: CREDENTIAL,
    authStateRef: "fulfillment_auth_synthetic01", mutationIntentRef: "mutation-login", freshContextGeneration: 2, ...over });
  const uncertain = (operation = "LOGIN_SUBMIT", over: Record<string, unknown> = {}): any => ({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation, pageState: page, mutationIntentRef: "mutation-login",
    credentialRef: CREDENTIAL, mailboxLeaseRef: null, authStateRef: null, publicUrl: null, ...over });
  const reports = [
    { state: "REQUIRED_NO_CAPABILITY" }, { state: "UNAVAILABLE", reason: "NO_FRESH_CODE" },
    { state: "NOT_DISPATCHED", mutationIntentRef: "confirmation-1", reason: "PAGE_CHANGED" }, { state: "SUBMITTED", mutationIntentRef: "confirmation-1", dispatch: "UNCERTAIN", codeFormCleared: false },
  ];
  it("accepts every finite report on the three carrier facts of a CLEAN_LOGIN work, rebuilt by the strict parser", () => {
    for (const report of reports) {
      for (const fact of [discovery({ loginEmailConfirmation: report }), clean({ loginEmailConfirmation: report }), uncertain("LOGIN_SUBMIT", { loginEmailConfirmation: report })]) {
        const parsed = canonicalFact(fact, "CLEAN_LOGIN") as any;
        expect(parsed.loginEmailConfirmation).toEqual(report);
        expect(Object.isFrozen(parsed.loginEmailConfirmation)).toBe(true);
      }
    }
    expect(canonicalFact(discovery(), "CLEAN_LOGIN")).not.toHaveProperty("loginEmailConfirmation");
  });
  it.each([
    ["a report carrying a code", discovery({ loginEmailConfirmation: { ...reports[3], code: CODE } }), "CLEAN_LOGIN"],
    ["an unknown state", clean({ loginEmailConfirmation: { state: "DONE" } }), "CLEAN_LOGIN"],
    ["an unknown reason", clean({ loginEmailConfirmation: { state: "UNAVAILABLE", reason: "SOMETHING" } }), "CLEAN_LOGIN"],
    ["a null report", clean({ loginEmailConfirmation: null }), "CLEAN_LOGIN"],
    ["another uncertain operation", uncertain("PLACEMENT_WRITE", { loginEmailConfirmation: reports[0] }), "CLEAN_LOGIN"],
    ["another fact kind", { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "x", loginEmailConfirmation: reports[0] }, "CLEAN_LOGIN"],
    ["another work kind", uncertain("LOGIN_SUBMIT", { loginEmailConfirmation: reports[0] }), "RECONCILE"],
  ] as const)("refuses %s as an invalid fact", (_label, fact, workKind) => {
    expect(() => canonicalFact(fact, workKind as never)).toThrow();
  });
  it("keeps the discovery fact's closed key set for every other key", () => {
    expect(() => canonicalFact(discovery({ loginEmailConfirmation: reports[0], authStateRef: "fulfillment_auth_synthetic01" }), "CLEAN_LOGIN")).toThrow("FULFILLMENT_IDENTITY_DISCOVERY_FACT_INVALID");
  });
});

describe("reducer: the discovery diagnostic states the e-mail-code page", () => {
  const reducer = new FulfillmentReducer();
  const PROOF: FulfillmentAccountProofScope = Object.freeze({ credentialRef: CREDENTIAL });
  const accepted = (): InternalFulfillment => ({ ref: "fulfillment:root2692" as never, intentRef: "placement-intent:root2692" as never, version: 0, milestone: "ACCEPTED",
    receiptId: "receipt:root2692-0", spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE", placementState: "NONE", credentialRef: null,
    authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null });
  const observed = () => reducer.reduce(accepted(), { kind: "OBSERVATION_COMPLETED", pageState: codeState({ session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" }, stage: "OBSERVING" }), accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: CREDENTIAL } as FulfillmentWorkFact, undefined, PROOF).state;
  const fact = (report?: unknown): FulfillmentWorkFact => ({ kind: "IDENTITY_DISCOVERY_OBSERVED", pageState: codeState(), discoveryRef: `account-identity-discovery:${"c".repeat(64)}`,
    credentialRef: CREDENTIAL, mutationIntentRef: "mutation-login", freshContextGeneration: 2, outcome: "CHALLENGE_STOP", pages: [], ...(report ? { loginEmailConfirmation: report } : {}) } as never);
  it.each([
    [undefined, "account-identity-discovery:challenge-stop"],
    [{ state: "REQUIRED_NO_CAPABILITY" }, "account-identity-discovery:email-code-required"],
    [{ state: "UNAVAILABLE", reason: "MAIL_AUTH_FAILED" }, "account-identity-discovery:email-code-unavailable"],
    [{ state: "NOT_DISPATCHED", mutationIntentRef: "c-1", reason: "CONSUME_REFUSED" }, "account-identity-discovery:email-code-not-dispatched"],
    [{ state: "SUBMITTED", mutationIntentRef: "c-1", dispatch: "CONFIRMED", codeFormCleared: true }, "account-identity-discovery:challenge-stop"],
  ])("report %j -> %s, always STOPPED unproven with no next stage", (report, diagnosticRef) => {
    const reduced = reducer.reduce(observed(), fact(report), undefined, PROOF);
    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toEqual({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef });
    expect(reduced.state).toMatchObject({ milestone: "OBSERVED", authStateRef: null });
  });
});

describe("admission shape and work scope", () => {
  it("binds LOGIN_EMAIL_CONFIRMATION_SUBMIT to the page's own EMAIL_VERIFICATION_SUBMIT of one VERIFICATION surface with one code input", () => {
    expect(loginEmailConfirmationSubmitShape(codeState(), "submit-code")).toBe(true);
    expect(loginEmailConfirmationSubmitShape(codeState(), "fill-code")).toBe(false);
    expect(loginEmailConfirmationSubmitShape(codeState({ stage: "PLACING" }), "submit-code")).toBe(false);
    // The worker's own observation: the code page inside the login flow, e-mail state not set, code already filled.
    const filled = codeState();
    const workerShape = codeState({ stage: "LOGGING_IN", session: { ...filled.session, emailVerification: "NOT_REQUIRED" },
      controls: filled.controls.map((control) => control.controlId === "code" ? { ...control, completion: "PRESENT" } : control) });
    expect(loginEmailConfirmationSubmitShape(workerShape, "submit-code")).toBe(true);
    expect(loginEmailConfirmationSubmitShape(codeState({ session: { ...filled.session, emailVerification: "VERIFIED" } }), "submit-code")).toBe(false);
    const linkSession = codeState().session;
    expect(loginEmailConfirmationSubmitShape(codeState({ session: { ...linkSession, emailVerification: "LINK_AVAILABLE" } }), "submit-code")).toBe(false);
    const state = codeState();
    expect(loginEmailConfirmationSubmitShape(codeState({ surfaces: [{ ...state.surfaces[0], role: "LOGIN" }] }), "submit-code")).toBe(false);
    expect(loginEmailConfirmationSubmitShape(codeState({ actions: state.actions.filter((action) => action.tool !== "FILL") }), "submit-code")).toBe(false);
    expect(loginEmailConfirmationSubmitShape(codeState({ controls: state.controls.map((control) => control.controlId === "verify" ? { ...control, disabled: true } : control) }), "submit-code")).toBe(false);
  });
  it("the action binding admits the new operation on the code page and keeps EMAIL_VERIFICATION_SUBMIT's own rules", () => {
    const state = codeState();
    const base = { runId: "run-1", fulfillmentRef: "f-1", cohortId: null, siteId: "site-1", targetLinkId: null, conveyorAttemptId: "attempt-1", logicalMutationOrdinal: 1, selectedActionId: "submit-code", currentState: state,
      dispatchEvidence: { eventId: "e", runId: "run-1", observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, origin: "https://site.test", contextGeneration: 2, observedAt: state.capturedAt },
      fence: { scope: "FULFILLMENT" as const, leaseId: "attempt-1", ownerId: "owner", generation: 1, policyVersion: "autonomous-vnext" }, now: NOW.toISOString() };
    expect(MutationAdmission.check({ ...base, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT })).toMatchObject({ allowed: true, selectedActionId: "submit-code" });
    expect(MutationAdmission.check({ ...base, operation: "EMAIL_VERIFICATION_SUBMIT" })).toMatchObject({ allowed: true });
    const loggingIn = codeState({ stage: "PLACING" });
    expect(MutationAdmission.check({ ...base, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, currentState: loggingIn,
      dispatchEvidence: { ...base.dispatchEvidence, executionStateHash: loggingIn.hashes.executionStateHash } })).toMatchObject({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
    const link = codeState({ session: { ...state.session, emailVerification: "LINK_AVAILABLE" } });
    expect(MutationAdmission.check({ ...base, operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, currentState: link,
      dispatchEvidence: { ...base.dispatchEvidence, executionStateHash: link.hashes.executionStateHash } })).toMatchObject({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
  });
  it("CLEAN_LOGIN alone owns the confirmation; VERIFY_EMAIL alone keeps EMAIL_VERIFICATION_SUBMIT", () => {
    const scope = (workKind: string, operation: string) => () => assertFulfillmentMutationWorkScope({ workKind: workKind as never, allowedEffects: "LIVE", operation: operation as never, conveyorStatus: "RUNNING" });
    expect(scope("CLEAN_LOGIN", LOGIN_EMAIL_CONFIRMATION_SUBMIT)).not.toThrow();
    expect(scope("VERIFY_EMAIL", "EMAIL_VERIFICATION_SUBMIT")).not.toThrow();
    expect(scope("VERIFY_EMAIL", LOGIN_EMAIL_CONFIRMATION_SUBMIT)).toThrow("FULFILLMENT_MUTATION_WORK_KIND_INVALID");
    expect(scope("CLEAN_LOGIN", "EMAIL_VERIFICATION_SUBMIT")).toThrow("FULFILLMENT_MUTATION_WORK_KIND_INVALID");
    expect(scope("PLACE", LOGIN_EMAIL_CONFIRMATION_SUBMIT)).toThrow("FULFILLMENT_MUTATION_WORK_KIND_INVALID");
  });
  it("refuses a confirmation admission without its artifact ref or binder before any database read", async () => {
    const $transaction = vi.fn();
    const admission = new PrismaMutationAdmission({ $transaction } as never, undefined, undefined, () => NOW);
    const input: any = { operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, workRef: "work-1", runId: "run-1", fulfillmentRef: "f-1", siteId: "site-1" };
    await expect(admission.admit(input, {})).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED");
    await expect(admission.admit(input, { bindLoginEmailConfirmationTx: vi.fn() })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED");
    await expect(admission.admit({ ...input, verificationArtifactRef: "a".repeat(24) }, {})).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED");
    expect($transaction).not.toHaveBeenCalled();
  });
});

/** A minimal transaction for the binder and the settlement rule: rows by id, a run with a version fence. */
function database() {
  const events = new Map<string, any>();
  const intents: any[] = [];
  const credentials: any[] = [{ id: CREDENTIAL, siteId: "site-1", emailAccountId: "mailbox-1" }];
  const run = { id: "run-1", siteId: "site-1", version: 3, status: "RUNNING", intentId: "i", cohortId: null, policyVersion: "p" };
  const attempt = { id: "attempt-1", conveyor: { policy: policy() } };
  events.set(acceptedEventId("f-1" as never), { id: acceptedEventId("f-1" as never), runId: "run-1", eventType: "FULFILLMENT_ACCEPTED",
    payload: { schemaVersion: "placement-fulfillment-durable/v1", intent: { domain: "site.test", canonicalOrigin: "https://site.test" } } });
  const tx: any = {
    $executeRaw: vi.fn(async () => 1),
    platformRun: { findUnique: async () => ({ ...run }), updateMany: async ({ where }: any) => { if (where.version !== run.version) return { count: 0 }; run.version += 1; return { count: 1 }; } },
    platformRunEvent: {
      findUnique: async ({ where }: any) => events.get(where.id) ?? null,
      findFirst: async ({ where }: any) => [...events.values()].find((event) => event.runId === where.runId && event.eventType === where.eventType
        && (!where.payload || event.payload?.[where.payload.path[0]] === where.payload.equals)) ?? null,
      create: async ({ data }: any) => { if (events.has(data.id)) throw Object.assign(new Error("unique"), { code: "P2002" }); events.set(data.id, data); return data; },
    },
    placementConveyorAttempt: { findUnique: async () => attempt },
    siteAccountCredential: { findUnique: async ({ where }: any) => credentials.find((row) => row.id === where.id) ?? null },
    placementMutationIntent: {
      findUnique: async ({ where }: any) => intents.find((row) => row.id === where.id) ?? null,
      findFirst: async ({ where }: any) => intents.find((row) => (!where.id || row.id === where.id) && (!where.runId || row.runId === where.runId) && (!where.fulfillmentRef || row.fulfillmentRef === where.fulfillmentRef)
        && (!where.operation || row.operation === where.operation) && (!where.status?.in || where.status.in.includes(row.status))) ?? null,
      findMany: async ({ where }: any) => intents.filter((row) => row.fulfillmentRef === where.fulfillmentRef && row.operation === where.operation),
      update: async ({ where, data }: any) => Object.assign(intents.find((row) => row.id === where.id), data),
    },
    budgetLedgerEntry: { updateMany: async () => ({ count: 1 }), findUnique: async () => null },
  };
  const login = { id: "mutation-login", runId: "run-1", fulfillmentRef: "f-1", siteId: "site-1", conveyorAttemptId: "attempt-1", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "DISPATCHED" };
  const confirmation = { id: "confirmation-1", runId: "run-1", fulfillmentRef: "f-1", siteId: "site-1", conveyorAttemptId: "attempt-1", operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT,
    sourceLane: "VNEXT", status: "PREPARED", dispatchedAt: null, dispatchReceiptRef: null, budgetReservationId: "budget-c-1" };
  intents.push(login, confirmation);
  // Root2722: a random reference with the value bound in process (as the wait records it).
  const artifactId = newLoginEmailConfirmationArtifactRef();
  rememberLoginEmailConfirmationBinding(artifactId, { code: CODE, runId: "run-1", workRef: "work-1", fulfillmentRef: "f-1", siteId: "site-1", credentialRef: CREDENTIAL,
    emailAccountId: "mailbox-1", loginMutationIntentRef: "mutation-login", expiresAtMs: NOW.getTime() + 60_000 }, NOW.getTime());
  events.set(loginEmailConfirmationArtifactEventId("work-1", artifactId), { id: loginEmailConfirmationArtifactEventId("work-1", artifactId), runId: "run-1", eventType: "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED",
    payload: { schemaVersion: "fulfillment-login-email-confirmation-artifact/v1", purpose: "LOGIN_EMAIL_CONFIRMATION", fulfillmentRef: "f-1", workRef: "work-1", artifactId, siteId: "site-1",
      credentialRef: CREDENTIAL, emailAccountId: "mailbox-1", loginMutationIntentRef: "mutation-login" } });
  return { tx, events, intents, credentials, attempt, artifactId, login, confirmation };
}

describe("binder: one claim of one issued artifact", () => {
  const bind = (db: ReturnType<typeof database>, over: Record<string, unknown> = {}) => bindLoginEmailConfirmationArtifactTx(db.tx, {
    runId: "run-1", workRef: "work-1", fulfillmentRef: "f-1", siteId: "site-1", conveyorAttemptId: "attempt-1", mutationIntentRef: "confirmation-1",
    verificationArtifactRef: db.artifactId, verificationValue: CODE, now: NOW, ...over });
  it("claims the issued artifact for the intent, binding run, work, fulfillment, site, credential and login, and never the code", async () => {
    const db = database();
    await bind(db);
    const claim = db.events.get(loginEmailConfirmationClaimEventId(db.artifactId));
    expect(claim).toMatchObject({ eventType: "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED", payload: { artifactId: db.artifactId, runId: "run-1", workRef: "work-1",
      fulfillmentRef: "f-1", siteId: "site-1", mutationIntentRef: "confirmation-1", loginMutationIntentRef: "mutation-login", credentialRef: CREDENTIAL, emailAccountId: "mailbox-1" } });
    expect(JSON.stringify([...db.events.values()])).not.toContain(CODE);
  });
  it.each([
    ["a reused artifact", (db: ReturnType<typeof database>) => { db.events.set(loginEmailConfirmationClaimEventId(db.artifactId), { id: "x", runId: "run-1", eventType: "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED" }); }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REUSED"],
    ["a second confirmation", (db: ReturnType<typeof database>) => { db.intents.push({ ...db.confirmation, id: "confirmation-0" }); }, {}, "LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED"],
    ["an expired capability", () => undefined, { now: new Date(NOW.getTime() + 60_000) }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID"],
    ["a capability for another credential", (db: ReturnType<typeof database>) => { db.attempt.conveyor.policy = policy(capability({ credentialRef: "credential-other" })); }, {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID"],
    ["a wrong value", () => undefined, { verificationValue: "000000" }, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH"],
    ["a longer value with the code as prefix", () => undefined, { verificationValue: `${CODE}1` }, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH"],
    ["a missing binding (restart or another instance)", (db: ReturnType<typeof database>) => { forgetLoginEmailConfirmationBinding(db.artifactId); }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING"],
    ["an expired binding", (db: ReturnType<typeof database>) => { rememberLoginEmailConfirmationBinding(db.artifactId, { ...loginEmailConfirmationBinding(db.artifactId, NOW.getTime())!, expiresAtMs: NOW.getTime() + 1 }, NOW.getTime()); }, { now: new Date(NOW.getTime() + 2) }, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING"],
    ["a binding for another work", (db: ReturnType<typeof database>) => { rememberLoginEmailConfirmationBinding(db.artifactId, { ...loginEmailConfirmationBinding(db.artifactId, NOW.getTime())!, workRef: "work-2" }, NOW.getTime()); }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISMATCH"],
    ["a binding for another credential", (db: ReturnType<typeof database>) => { rememberLoginEmailConfirmationBinding(db.artifactId, { ...loginEmailConfirmationBinding(db.artifactId, NOW.getTime())!, credentialRef: "credential-other" }, NOW.getTime()); }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISMATCH"],
    ["a binding for another login intent", (db: ReturnType<typeof database>) => { rememberLoginEmailConfirmationBinding(db.artifactId, { ...loginEmailConfirmationBinding(db.artifactId, NOW.getTime())!, loginMutationIntentRef: "mutation-other" }, NOW.getTime()); }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISMATCH"],
    ["another work's artifact", () => undefined, { workRef: "work-2" }, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED"],
    ["another fulfillment", () => undefined, { fulfillmentRef: "f-2" }, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED"],
    ["another site", () => undefined, { siteId: "site-2" }, "LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID"],
    ["another attempt", () => undefined, { conveyorAttemptId: "attempt-2" }, "LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID"],
    ["a registration (VERIFY_EMAIL) artifact purpose", (db: ReturnType<typeof database>) => { db.events.get(loginEmailConfirmationArtifactEventId("work-1", db.artifactId)).payload.purpose = "EMAIL_VERIFICATION"; }, {}, "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED"],
    ["a credential re-bound to another mailbox", (db: ReturnType<typeof database>) => { db.credentials[0].emailAccountId = "mailbox-2"; }, {}, "LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID"],
    ["a settled login", (db: ReturnType<typeof database>) => { db.login.status = "SETTLED"; }, {}, "LOGIN_EMAIL_CONFIRMATION_LOGIN_INTENT_UNBOUND"],
    ["a settled work", (db: ReturnType<typeof database>) => { db.events.set(settledEventId("work-1"), { id: settledEventId("work-1") }); }, {}, "LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED"],
  ] as const)("refuses %s and claims nothing", async (_label, mutate, over, code) => {
    const db = database();
    mutate(db as never);
    await expect(bind(db, over)).rejects.toThrow(code);
    expect(db.events.get(loginEmailConfirmationClaimEventId(db.artifactId))?.payload?.mutationIntentRef).toBeUndefined();
  });
});

describe("settlement rule and settleMutationDispatchTx for the confirmation intent", () => {
  const discovery = (report?: unknown): FulfillmentWorkFact => ({ kind: "IDENTITY_DISCOVERY_OBSERVED", pageState: codeState(), discoveryRef: `account-identity-discovery:${"c".repeat(64)}`,
    credentialRef: CREDENTIAL, mutationIntentRef: "mutation-login", freshContextGeneration: 2, outcome: "NONE", pages: [], ...(report ? { loginEmailConfirmation: report } : {}) } as never);
  const work = { ref: "work-1", fulfillmentRef: "f-1", kind: "CLEAN_LOGIN" } as never;
  const consumed = (db: ReturnType<typeof database>) => {
    db.events.set("claim", { id: "claim", runId: "run-1", eventType: "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED", payload: { mutationIntentRef: "confirmation-1", workRef: "work-1", fulfillmentRef: "f-1", artifactId: db.artifactId } });
    db.events.set(loginEmailConfirmationConsumedEventId("work-1", db.artifactId), { id: "consumed", runId: "run-1", eventType: "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED" });
  };
  const rule = (db: ReturnType<typeof database>, fact: FulfillmentWorkFact) => loginEmailConfirmationSettlementTx(db.tx, { run: { id: "run-1", siteId: "site-1" }, work, attemptId: "attempt-1", fact });
  it("maps CONFIRMED, UNCERTAIN and NOT_DISPATCHED to the existing dispatch settlement", async () => {
    const db = database();
    consumed(db);
    await expect(rule(db, discovery({ state: "SUBMITTED", mutationIntentRef: "confirmation-1", dispatch: "CONFIRMED", codeFormCleared: false })))
      .resolves.toMatchObject({ settlement: { mutationIntentRef: "confirmation-1", factKind: "IDENTITY_DISCOVERY_OBSERVED", dispatchOutcome: "CONFIRMED" } });
    await expect(rule(db, discovery({ state: "SUBMITTED", mutationIntentRef: "confirmation-1", dispatch: "UNCERTAIN", codeFormCleared: true })))
      .resolves.toMatchObject({ settlement: { factKind: "MUTATION_DISPATCH_UNCERTAIN", dispatchOutcome: "UNCERTAIN" } });
    await expect(rule(db, discovery({ state: "NOT_DISPATCHED", mutationIntentRef: "confirmation-1", reason: "CLAIM_DEADLINE" })))
      .resolves.toMatchObject({ settlement: { factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" } });
    db.confirmation.dispatchedAt = NOW as never;
    // Root2722: unbound, and the dispatched intent is settled by the lifecycle rule (never CANCELLED).
    await expect(rule(db, discovery({ state: "NOT_DISPATCHED", mutationIntentRef: "confirmation-1", reason: "CLAIM_DEADLINE" })))
      .resolves.toMatchObject({ settlement: { mutationIntentRef: "confirmation-1", dispatchOutcome: "UNCERTAIN" }, fact: { diagnosticRef: "login-email-confirmation-unbound" } });
  });
  it("stops unbound for a report naming the login intent itself, even with no confirmation admitted (it never settles the LOGIN_SUBMIT)", async () => {
    const db = database();
    db.intents.splice(1, 1);
    db.login.status = "PREPARED";
    await expect(rule(db, discovery({ state: "NOT_DISPATCHED", mutationIntentRef: "mutation-login", reason: "PAGE_CHANGED" })))
      .resolves.toMatchObject({ settlement: null, fact: { kind: "WORK_STOPPED", diagnosticRef: "login-email-confirmation-unbound" } });
  });
  it("leaves a fact without a report and without an admitted confirmation unchanged", async () => {
    const db = database();
    db.intents.splice(1, 1);
    const fact = discovery();
    await expect(rule(db, fact)).resolves.toEqual({ fact, settlement: null });
  });
  it("keeps an existing INDETERMINATE operator stop's diagnostic, and settles the active confirmation by the lifecycle rule (Root2722)", async () => {
    const db = database();
    const stop: FulfillmentWorkFact = { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "account-identity-discovery-unbound" };
    await expect(rule(db, stop)).resolves.toEqual({ fact: stop, settlement: { mutationIntentRef: "confirmation-1", factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" } });
    await expect(rule(db, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "x" } as never))
      .resolves.toMatchObject({ fact: { diagnosticRef: "login-email-confirmation-unbound" }, settlement: { dispatchOutcome: "NOT_DISPATCHED" } });
    consumed(db);
    await expect(rule(db, stop)).resolves.toMatchObject({ fact: stop, settlement: { factKind: "MUTATION_DISPATCH_UNCERTAIN", dispatchOutcome: "UNCERTAIN" } });
  });
  it("closeUnreportedLoginEmailConfirmationTx: CONSUMED -> RECONCILIATION_REQUIRED, none -> CANCELLED, and a second call changes nothing", async () => {
    for (const withConsume of [false, true]) {
      const db = database();
      if (withConsume) consumed(db);
      const first = await closeUnreportedLoginEmailConfirmationTx(db.tx, { runId: "run-1", fulfillmentRef: "f-1", now: NOW });
      expect(first).toEqual({ mutationIntentRef: "confirmation-1", status: withConsume ? "RECONCILIATION_REQUIRED" : "CANCELLED" });
      expect(db.confirmation.status).toBe(withConsume ? "RECONCILIATION_REQUIRED" : "CANCELLED");
      const snapshot = structuredClone(db.intents);
      await expect(closeUnreportedLoginEmailConfirmationTx(db.tx, { runId: "run-1", fulfillmentRef: "f-1", now: NOW })).resolves.toBeNull();
      expect(db.intents).toEqual(snapshot);
      expect(db.login.status).toBe("DISPATCHED");
    }
  });
  it.each([
    ["CLEAN_LOGIN_COMPLETED", "CONFIRMED", "SETTLED", "CLEAN_LOGIN_COMPLETED"],
    ["IDENTITY_DISCOVERY_OBSERVED", "CONFIRMED", "SETTLED", "IDENTITY_DISCOVERY_OBSERVED"],
    ["MUTATION_DISPATCH_UNCERTAIN", "UNCERTAIN", "RECONCILIATION_REQUIRED", "MUTATION_DISPATCH_UNCERTAIN"],
    ["MUTATION_DISPATCH_NOT_STARTED", "NOT_DISPATCHED", "CANCELLED", "MUTATION_DISPATCH_NOT_STARTED"],
  ] as const)("settleMutationDispatchTx: %s/%s -> %s", async (factKind, dispatchOutcome, status, code) => {
    const db = database();
    await settleMutationDispatchTx(db.tx, { mutationIntentRef: "confirmation-1", runId: "run-1", factKind, dispatchOutcome, now: NOW });
    expect(db.confirmation).toMatchObject({ status, reconciliationCode: code, settlementReceiptRef: status === "RECONCILIATION_REQUIRED" ? null : mutationSettlementReceiptRef("confirmation-1", factKind) });
  });
  it("settleMutationDispatchTx refuses another completion fact for the confirmation", async () => {
    const db = database();
    await expect(settleMutationDispatchTx(db.tx, { mutationIntentRef: "confirmation-1", runId: "run-1", factKind: "EMAIL_VERIFICATION_COMPLETED", dispatchOutcome: "CONFIRMED", now: NOW }))
      .rejects.toThrow("MUTATION_SETTLEMENT_FACT_SCOPE_MISMATCH");
  });
});

describe("service and controller wiring", () => {
  it("routes both endpoints with HTTP 200 and passes only the named body fields", async () => {
    const service = { waitLoginEmailConfirmation: vi.fn(async () => ({ kind: "UNAVAILABLE", reason: "NO_FRESH_CODE" })), consumeLoginEmailConfirmation: vi.fn(async () => ({ artifactRef: "a".repeat(24), claimed: true })),
      leaseLoginEmailConfirmation: vi.fn(async () => ({ kind: "READY", claimExpiresAt: NOW.toISOString() })) };
    const unused = {} as never;
    const controller = new PlatformPlacementFulfillmentWorkerController(unused, unused, unused, unused, unused, service as never);
    await controller.loginEmailConfirmationWait("work-1", { workerId: "w", loginMutationIntentRef: "m", timeoutMs: 6_000, extra: "dropped" } as never);
    expect(service.waitLoginEmailConfirmation).toHaveBeenCalledWith({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "m", timeoutMs: 6_000 });
    await controller.loginEmailConfirmationConsumed("work-1", { workerId: "w", artifactRef: "a".repeat(24) });
    expect(service.consumeLoginEmailConfirmation).toHaveBeenCalledWith({ workRef: "work-1", workerId: "w", artifactRef: "a".repeat(24) });
    await controller.loginEmailConfirmationLease("work-1", { workerId: "w", loginMutationIntentRef: "m", extra: "dropped" } as never);
    expect(service.leaseLoginEmailConfirmation).toHaveBeenCalledWith({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "m" });
    for (const handler of ["loginEmailConfirmationLease", "loginEmailConfirmationWait", "loginEmailConfirmationConsumed"]) {
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, (PlatformPlacementFulfillmentWorkerController.prototype as any)[handler])).toBe(200);
    }
  });
  it("refuses a wait the renewed claim cannot hold (409) and a missing mailbox backend, without polling", async () => {
    const ready = { kind: "READY", runId: "run-1", fulfillmentRef: "f-1", siteId: "site-1", siteHost: "site.test", credentialRef: CREDENTIAL, emailAccountId: "mailbox-1",
      recipient: "user@site.test", since: NOW, loginMutationIntentRef: "mutation-login", waitBudgetMs: 64_999,
      claimExpiresAt: new Date(NOW.getTime() + 64_999).toISOString(), capabilityExpiresAtMs: NOW.getTime() + 60_000, nowMs: NOW.getTime() };
    const repository = { loginEmailConfirmationWaitContext: vi.fn(async () => ready), recordLoginEmailConfirmationArtifactIssued: vi.fn() };
    const poll = vi.fn();
    const service = new PlatformFulfillmentEmailVerificationService(repository as never, {} as never, { pollLoginEmailConfirmation: poll } as never);
    await expect(service.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "mutation-login" })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE");
    repository.loginEmailConfirmationWaitContext.mockResolvedValue({ ...ready, waitBudgetMs: 180_000 });
    const without = new PlatformFulfillmentEmailVerificationService(repository as never, {} as never);
    await expect(without.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "mutation-login" })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_MAILBOX_BACKEND_UNAVAILABLE");
    expect(poll).not.toHaveBeenCalled();
    expect(repository.recordLoginEmailConfirmationArtifactIssued).not.toHaveBeenCalled();
  });
  const readyContext = () => ({ kind: "READY", runId: "run-1", fulfillmentRef: "f-1", siteId: "site-1", siteHost: "site.test", credentialRef: CREDENTIAL,
    emailAccountId: "mailbox-1", recipient: "user@site.test", since: NOW, loginMutationIntentRef: "mutation-login", waitBudgetMs: 180_000,
    claimExpiresAt: new Date(NOW.getTime() + 180_000).toISOString(), capabilityExpiresAtMs: NOW.getTime() + 60_000, nowMs: NOW.getTime() });
  it("answers a binding that changed during the poll with its reason, never the code, and forgets the value (Root2722)", async () => {
    clearLoginEmailConfirmationBindings();
    const repository = {
      loginEmailConfirmationWaitContext: vi.fn(async () => readyContext()),
      recordLoginEmailConfirmationArtifactIssued: vi.fn(async () => ({ kind: "UNAVAILABLE", reason: "CAPABILITY_INVALID" })),
    };
    const service = new PlatformFulfillmentEmailVerificationService(repository as never, {} as never, { pollLoginEmailConfirmation: vi.fn(async () => ({ kind: "CODE", code: CODE, receivedAt: NOW })) } as never);
    await expect(service.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "mutation-login", timeoutMs: 5_000 })).resolves.toEqual({ kind: "UNAVAILABLE", reason: "CAPABILITY_INVALID" });
    expect(loginEmailConfirmationBindingCount(NOW.getTime())).toBe(0);
    repository.recordLoginEmailConfirmationArtifactIssued.mockRejectedValueOnce(new Error("FULFILLMENT_EVENT_CONFLICT"));
    await expect(service.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "mutation-login", timeoutMs: 5_000 })).rejects.toThrow("FULFILLMENT_EVENT_CONFLICT");
    expect(loginEmailConfirmationBindingCount(NOW.getTime())).toBe(0);
  });
  it("binds the code in process until the earlier of the renewed claim end and the capability expiry, under a random reference", async () => {
    clearLoginEmailConfirmationBindings();
    const repository = {
      loginEmailConfirmationWaitContext: vi.fn(async () => readyContext()),
      recordLoginEmailConfirmationArtifactIssued: vi.fn(async (_w: string, _k: string, _i: unknown, artifactRef: string) => ({ kind: "ISSUED", artifactRef, recorded: true })),
    };
    const service = new PlatformFulfillmentEmailVerificationService(repository as never, {} as never, { pollLoginEmailConfirmation: vi.fn(async () => ({ kind: "CODE", code: CODE, receivedAt: NOW })) } as never);
    const answer = await service.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "w", loginMutationIntentRef: "mutation-login", timeoutMs: 5_000 });
    if (answer.kind !== "CODE") throw new Error("expected code");
    expect(answer.artifactRef).not.toBe(mailboxVerificationArtifactId("run-1", CODE));
    expect(loginEmailConfirmationBinding(answer.artifactRef, NOW.getTime())).toEqual({ code: CODE, runId: "run-1", workRef: "work-1", fulfillmentRef: "f-1", siteId: "site-1",
      credentialRef: CREDENTIAL, emailAccountId: "mailbox-1", loginMutationIntentRef: "mutation-login", expiresAtMs: NOW.getTime() + 60_000 });
    expect(loginEmailConfirmationBinding(answer.artifactRef, NOW.getTime() + 60_000)).toBeNull();
  });
});

describe("canonical trace", () => {
  it("leaves the login e-mail confirmation out of the replayable trace (a site challenge answer, not an adapter step)", async () => {
    const { durableCanonicalTrace } = await import("./placement-fulfillment-durable-internal");
    const findMany = vi.fn(async ({ where }: any) => where.eventType ? [] : [{ id: "confirmation-1", operation: LOGIN_EMAIL_CONFIRMATION_SUBMIT, observationId: "observation-code" }]);
    const tx: any = { placementMutationIntent: { findMany }, platformRunEvent: { findMany, findFirst: vi.fn() } };
    const steps = await durableCanonicalTrace(tx, "run-1", { evidenceId: "evidence-1" } as never);
    expect(steps.map((step) => step.semanticFamily)).toEqual(["PUBLIC_VERIFICATION"]);
    expect(tx.platformRunEvent.findFirst).not.toHaveBeenCalled();
  });
});
