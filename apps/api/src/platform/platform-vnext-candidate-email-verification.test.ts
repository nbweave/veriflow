import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { computeStructuredPageStateHashes, mailboxMagicLinkVerificationIdentity, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import { MutationAdmission, PrismaMutationAdmission, type ExecutionOperation } from "./platform-mutation-admission";
import type { BindEmailVerificationTx } from "./platform-email-verification-contract";
import { FulfillmentReducer } from "./platform-placement-fulfillment-reducer";
import { initialState } from "./placement-fulfillment-durable-internal";
import type { FulfillmentRef, InternalFulfillment, PlacementIntentRef } from "./platform-placement-fulfillment-contract";
import {
  AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
  AI_ADAPTER_CANDIDATE_SCHEMA_VERSION,
  completeVNextCandidateRoute,
  parseVNextAdapterCandidateDraft,
} from "./platform-vnext-adapter-candidate-contract";

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024 -- baseline guards around candidate-route e-mail confirmation.
 *
 * Adapted from the old lane's pin 5478864a2 ("pin why email verification cannot complete on the
 * candidate route") to 6bc1b50. The old pin asserted the CURRENT limitation (VNEXT_CANDIDATE_INTENTS
 * lacks EMAIL_VERIFICATION_SUBMIT; completeness ignores the extra action). Those facts are still true at
 * 6bc1b50 (platform-vnext-adapter-candidate-contract.ts:11, :121-133), but pinning a limitation would
 * break on any fix, so they are recorded in the evidence ledger instead. What stays here are "[guard]"
 * cases that pass on 6bc1b50 and must keep passing after the fix:
 *   - the exact candidate route the PostgreSQL repro seeds is a valid, complete, staged candidate, so the
 *     repro fails at admission and never at contract shape;
 *   - unchanged old routes: the KNOWN-adapter route admits a magic-link EMAIL_VERIFICATION_SUBMIT today;
 *   - refusals that must not be loosened: no verification for an ACCOUNTLESS candidate, no staged-plan
 *     fallback for REGISTRATION_SUBMIT, no verification submit outside a current pending-verification page,
 *     no stale evidence;
 *   - reducer links (2), (6), (7) and "missing mail never re-registers".
 * The failing "[repro]" cases live in platform-vnext-candidate-email-verification.postgres.test.ts (real
 * transactions) and apps/worker/src/fulfillment-live-browser-runtime.test.ts (fresh magic-link binding).
 */

const DOMAIN = "ec-repro.example.test";
const ORIGIN = `https://${DOMAIN}`;
const EVIDENCE_REF = `ev:${"e".repeat(64)}` as const;
const NOW = "2026-10-24T12:00:10.000Z";
/** Synthetic issued artifact id (24 lowercase hex) for the KNOWN-route guards. */
const KNOWN_ARTIFACT = "0a1b2c3d4e5f60718293a4b5";

const REGISTRATION_ROUTE = [
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
  { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
] as const;
const LOGIN_ROUTE = [
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "FIELD:LOGIN", evidenceReferenceId: "ref-login" },
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-login-password" },
  { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "COMMIT:LOGIN", evidenceReferenceId: "ref-login-submit" },
] as const;
const PLACEMENT_ROUTE = [
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "FIELD:WEBSITE", evidenceReferenceId: "ref-website" },
  { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "COMMIT:PLACEMENT", evidenceReferenceId: "ref-save" },
] as const;

describe("candidate-route e-mail confirmation guards (VERIFLOW-EMAIL-CONFIRMATION-20261024 baseline)", () => {
  describe("contract shape of the reproduced candidate", () => {
    it("[guard] the staged ACCOUNT_REQUIRED registration candidate the repro seeds parses (with and without the consent declaration) and its REGISTRATION route is complete", () => {
      for (const extra of [{}, { emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } }]) {
        const contract = candidateContract("ACCOUNT_REQUIRED", { register: `${ORIGIN}/register` }, { REGISTRATION: REGISTRATION_ROUTE }, extra);
        expect(parseVNextAdapterCandidateDraft(contract)).toMatchObject({ candidateRef: contract.candidateRef, candidateHash: contract.candidateHash, accountRoute: "ACCOUNT_REQUIRED", planningMode: "STAGED" });
      }
      expect(completeVNextCandidateRoute("REGISTRATION", REGISTRATION_ROUTE as never)).toBe(true);
    });
  });

  describe("mutation admission on the candidate and KNOWN routes", () => {
    it("[guard] KNOWN adapter route (old route; artifact binding added by D7): a magic-link EMAIL_VERIFICATION_SUBMIT for the presented artifact on a current pending-verification page is admitted and bound", async () => {
      // Decided (LEAD DECISIONS A4, D7): unlike the old lane's 105bea3c3 there is no re-certification refusal; KNOWN
      // keeps adapter-identity authority and today's action shapes. What changed on purpose, for owner sign-off: the
      // worker sends the issued artifact ref (and the transient value), the magic link must be the worker's action for
      // that artifact, and the binder claims the artifact inside the admission transaction. The value never enters
      // admission: it stays in the authority's binder closure, as here.
      const transientValue = `${ORIGIN}/verify?token=synthetic-known-route`;
      const state = boundMagicLinkState(KNOWN_ARTIFACT);
      const harness = admissionHarness({ route: "KNOWN", contract: knownAdapterContract() }, state);
      const bindEmailVerificationTx = vi.fn<BindEmailVerificationTx>(async () => { expect(transientValue).toContain("synthetic"); });
      const admitted = await harness.admission.admit({ ...admissionInput("EMAIL_VERIFICATION_SUBMIT", state, state.actions[0]!.actionId), verificationArtifactRef: KNOWN_ARTIFACT }, { bindEmailVerificationTx });
      expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" });
      expect(bindEmailVerificationTx).toHaveBeenCalledOnce();
      expect(bindEmailVerificationTx.mock.calls[0]![0]).toBe(harness.tx);
      expect(bindEmailVerificationTx.mock.calls[0]![1]).toEqual({ mutationIntentRef: admitted.id, shape: "MAGIC_LINK", route: "KNOWN" });
      expect(JSON.stringify(harness.created.mock.calls)).not.toContain(transientValue);
    });

    it("[guard] KNOWN adapter route (D7): an e-mail verification submit without an artifact ref is refused (EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED) and records no intent", async () => {
      for (const state of [magicLinkState(), boundMagicLinkState(KNOWN_ARTIFACT)]) {
        const harness = admissionHarness({ route: "KNOWN", contract: knownAdapterContract() }, state);
        const bindEmailVerificationTx = vi.fn<BindEmailVerificationTx>(async () => undefined);
        for (const options of [{ bindEmailVerificationTx }, {}]) {
          const refused = await harness.admission.admit(admissionInput("EMAIL_VERIFICATION_SUBMIT", state, state.actions[0]!.actionId), options).then(() => undefined, (error: unknown) => error);
          expect(refused).toBeInstanceOf(ConflictException);
          expect((refused as ConflictException).message).toBe("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
        }
        expect(harness.created).not.toHaveBeenCalled();
        expect(bindEmailVerificationTx).not.toHaveBeenCalled();
      }
    });

    it("[guard] KNOWN adapter route (unchanged old route): REGISTRATION-free placement admission is not affected", async () => {
      const state = placementState();
      const harness = admissionHarness({ route: "KNOWN", contract: knownAdapterContract() }, state);
      await expect(harness.admission.admit({ ...admissionInput("PLACEMENT_WRITE", state, "save-website"), targetLinkId: "target-one" }))
        .resolves.toMatchObject({ operation: "PLACEMENT_WRITE", status: "PREPARED" });
    });

    it("[guard] an ACCOUNTLESS candidate never admits an e-mail verification submit and records no intent", async () => {
      const contract = candidateContract("ACCOUNTLESS", { placement: `${ORIGIN}/profile` }, { PLACEMENT: PLACEMENT_ROUTE });
      const state = magicLinkState();
      const harness = admissionHarness({ route: "UNKNOWN", contract }, state);
      await expect(harness.admission.admit({ ...admissionInput("EMAIL_VERIFICATION_SUBMIT", state, state.actions[0]!.actionId), accountRoute: "ACCOUNTLESS" })).rejects.toThrow();
      expect(harness.created).not.toHaveBeenCalled();
    });

    it("[guard] the staged-plan fallback stays closed to REGISTRATION_SUBMIT even with an exact current plan (positive control: LOGIN_SUBMIT is admitted)", async () => {
      const contract = candidateContract("ACCOUNT_REQUIRED", { login: `${ORIGIN}/login` }, { LOGIN: LOGIN_ROUTE });
      const registration = registrationSubmitState();
      const refused = admissionHarness({ route: "UNKNOWN", contract }, registration, [stagedPlanEvent(registration, "REGISTRATION", "submit-registration")]);
      await expect(refused.admission.admit(admissionInput("REGISTRATION_SUBMIT", registration, "submit-registration"))).rejects.toThrow("VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED");
      expect(refused.created).not.toHaveBeenCalled();

      const login = loginSubmitState();
      const loginContract = candidateContract("ACCOUNT_REQUIRED", { register: `${ORIGIN}/register` }, { REGISTRATION: REGISTRATION_ROUTE });
      const admitted = admissionHarness({ route: "UNKNOWN", contract: loginContract }, login, [stagedPlanEvent(login, "LOGIN", "submit-login")]);
      await expect(admitted.admission.admit(admissionInput("LOGIN_SUBMIT", login, "submit-login"))).resolves.toMatchObject({ operation: "LOGIN_SUBMIT", status: "PREPARED" });
    });

    it.each([
      ["no verification is pending", { session: { ...magicLinkState().session, emailVerification: "NOT_REQUIRED" as const } }],
      ["the account is already verified", { session: { ...magicLinkState().session, emailVerification: "VERIFIED" as const } }],
      ["the page is a registration page", { stage: "REGISTERING" as const }],
    ])("[guard] refuses an e-mail verification submit when %s (OPERATION_SURFACE_NOT_READY)", (_label, override) => {
      const state = restate(magicLinkState(), override);
      expect(MutationAdmission.check(admissionInput("EMAIL_VERIFICATION_SUBMIT", state, state.actions[0]!.actionId)))
        .toMatchObject({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
    });

    it("[guard] refuses an e-mail verification submit whose observation is older than 60 s (CURRENT_DISPATCH_EVIDENCE_STALE)", () => {
      const state = restate(magicLinkState(), { capturedAt: new Date(Date.parse(NOW) - 5 * 60_000).toISOString() });
      expect(MutationAdmission.check(admissionInput("EMAIL_VERIFICATION_SUBMIT", state, state.actions[0]!.actionId)))
        .toMatchObject({ allowed: false, code: "CURRENT_DISPATCH_EVIDENCE_STALE" });
    });
  });

  describe("durable reducer links (2), (6), (7)", () => {
    const reducer = new FulfillmentReducer();

    it("[guard] a registration that mailed a confirmation requires verification, a completed verification hands off to clean login, and clean login proves the account", () => {
      const registered = reducer.reduce(observedFreshRegistration(), {
        kind: "REGISTRATION_COMPLETED", pageState: pendingEmailPage(2), credentialRef: "credential-1", mailboxLeaseRef: "reservation-1",
        authStateRef: `fulfillment_auth_${"a".repeat(40)}`, mutationIntentRef: "intent-registration", verificationRequired: true,
      });
      expect(registered.next).toBe("VERIFY_EMAIL");
      expect(registered.state).toMatchObject({ accountState: "VERIFICATION_REQUIRED", credentialRef: "credential-1", mailboxLeaseRef: "reservation-1" });

      const verified = reducer.reduce(registered.state, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedPage(3), mutationIntentRef: "intent-verification", artifactRef: "a".repeat(24) });
      expect(verified.next).toBe("CLEAN_LOGIN");
      expect(verified.state).toMatchObject({ accountState: "VERIFIED", credentialRef: "credential-1", result: null });

      const proven = reducer.reduce(verified.state, {
        kind: "CLEAN_LOGIN_COMPLETED", pageState: restate(verifiedPage(4), { stage: "LOGGING_IN", session: { contextGeneration: 4, mode: "AUTHENTICATED_READONLY", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED" } }),
        accountProofRef: "account-proof-1", credentialRef: "credential-1", authStateRef: `fulfillment_auth_${"b".repeat(40)}`, mutationIntentRef: "intent-login", freshContextGeneration: 4,
      });
      expect(proven.next).toBe("PLACE");
      expect(proven.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN" });
    });

    it.each([
      "email-verification-mail-timeout:no_related_verification_message",
      "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
      "email-verification-mail-timeout",
    ])("[guard] a confirmation mail that has not arrived (%s) never schedules REGISTER in the same fulfillment", (diagnosticRef) => {
      const registered = reducer.reduce(observedFreshRegistration(), {
        kind: "REGISTRATION_COMPLETED", pageState: pendingEmailPage(2), credentialRef: "credential-1", mailboxLeaseRef: "reservation-1",
        authStateRef: `fulfillment_auth_${"a".repeat(40)}`, mutationIntentRef: "intent-registration", verificationRequired: true,
      });
      let state = registered.state;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const stopped = reducer.reduce(state, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef, pageState: pendingEmailPage(2) });
        expect(stopped.next).not.toBe("REGISTER");
        state = stopped.state;
        if (!stopped.next || stopped.state.result) break;
      }
    });
  });
});

function candidateContract(
  accountRoute: "ACCOUNTLESS" | "ACCOUNT_REQUIRED",
  entrypoints: Partial<Record<"register" | "login" | "placement", string>>,
  routes: Partial<Record<"REGISTRATION" | "LOGIN" | "PLACEMENT", ReadonlyArray<unknown>>>,
  extra: Record<string, unknown> = {},
) {
  const body = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain: DOMAIN, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute, executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-ec-repro", manifestHash: hex("manifest"), snapshotHash: hex("snapshot"), aggregatePackageHash: hex("aggregate"),
      packages: [{ id: "package-ec-repro", packageHash: hex("package") }], promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints, routes, ...extra,
    unresolvedStages: accountRoute === "ACCOUNTLESS" ? ["PUBLIC_VERIFICATION"] : ["PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${digest({ ...body, candidateHash })}` };
}

function knownAdapterContract() {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain: DOMAIN, candidateRef: "candidate:known", publicEvidenceId: "evidence:known",
    entrypoints: { login: `${ORIGIN}/login`, placement: `${ORIGIN}/profile` },
    routes: {
      LOGIN: LOGIN_ROUTE.map(({ evidenceReferenceId: _ref, ...action }) => action),
      PLACEMENT: PLACEMENT_ROUTE.map(({ evidenceReferenceId: _ref, ...action }) => action),
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

/** Minimal transaction double for PrismaMutationAdmission (same shape as the productionAdmission
 * helper in platform-mutation-admission.test.ts), routed through a KNOWN adapter or a candidate draft. */
function admissionHarness(route: { route: "KNOWN" | "UNKNOWN"; contract: Record<string, unknown> }, persisted: StructuredPageState, planEvents: unknown[] = []) {
  const candidate = route.route === "UNKNOWN"
    ? { id: "candidate-one", siteId: "site-one", status: "CANARY_ELIGIBLE", candidateRef: route.contract.candidateRef, contract: route.contract }
    : null;
  const created = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "intent-one", ...data }));
  const permission = { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date(Date.parse(NOW) + 3_600_000) };
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: {
      findFirst: vi.fn(async (query: { where: { id?: string } }) => query.where.id ? { id: "event-one", payload: persisted } : { id: "event-one" }),
      findMany: vi.fn(async () => planEvents),
    },
    placementConveyorAttempt: { findFirst: vi.fn(async () => ({
      id: "attempt-one", siteId: "site-one", domain: DOMAIN, permissionEvidenceId: "permission-one", route: route.route,
      blockerDetail: route.route === "UNKNOWN" ? { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: route.contract.candidateRef, candidateHash: route.contract.candidateHash } : { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
      adapterVersionId: route.route === "KNOWN" ? "version-one" : null,
      adapterVersion: route.route === "KNOWN" ? {
        id: "version-one", adapterId: "adapter-one", contract: route.contract,
        adapter: { id: "adapter-one", type: "exact", status: "production" },
        bindings: [{ domain: DOMAIN, adapterId: "adapter-one", adapterVersionId: "version-one" }],
        vnextApproval: { revokedAt: null, domain: DOMAIN, contractHash: route.contract.contractHash,
          candidateRef: route.contract.candidateRef, publicEvidenceId: route.contract.publicEvidenceId },
      } : null,
      conveyor: { policy: {}, targetLinkId: "target-one", targetLink: { projectId: "project-one" } },
    })) },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => candidate) },
    site: { findUnique: vi.fn(async () => ({ id: "site-one", domain: DOMAIN, url: ORIGIN, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" })) },
    targetLink: { findUnique: vi.fn(async () => ({ id: "target-one", url: "https://target.example.test/landing", anchor: "Target", description: null, linkFormat: "plain_url" })) },
    sitePermissionEvidence: { findUnique: vi.fn(async () => permission), findFirst: vi.fn(async () => permission) },
    placementMutationIntent: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null), create: created },
  };
  const prisma = { $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => callback(tx)) };
  return { admission: new PrismaMutationAdmission(prisma as never, undefined, undefined, () => new Date(NOW)), created, tx };
}

function admissionInput(operation: ExecutionOperation, state: StructuredPageState, selectedActionId: string) {
  return {
    operation, workRef: "work-one", accountRoute: "ACCOUNT_REQUIRED" as const, runId: "run-one", fulfillmentRef: "fulfillment-one", cohortId: null,
    siteId: "site-one", targetLinkId: null as string | null, conveyorAttemptId: "attempt-one", logicalMutationOrdinal: 1, selectedActionId, currentState: state,
    dispatchEvidence: { eventId: "event-one", runId: "run-one", observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, origin: ORIGIN, contextGeneration: state.session.contextGeneration, observedAt: state.capturedAt },
    fence: { scope: "FULFILLMENT" as const, leaseId: "attempt-one", ownerId: "worker-one", generation: 7, policyVersion: "lease/v1" },
    now: NOW,
  };
}

function stagedPlanEvent(state: StructuredPageState, planType: "LOGIN" | "REGISTRATION", actionId: string) {
  return { payload: {
    schemaVersion: "adapter-research-plan/v1", workRef: "work-one", fulfillmentRef: "fulfillment-one", sourceState: state,
    planned: { source: "DETERMINISTIC", plan: {
      schemaVersion: "typed-execution-plan/v1", planId: `plan-${planType.toLowerCase()}`, generation: 1, goal: "VERIFIED_PUBLIC",
      basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
      planType, nodes: [{ nodeId: "submit-node", kind: "BROWSER_ACTION", actionId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
      edges: [], exits: [{ from: "submit-node", outcome: "REPLAN", when: ["DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN"] }],
      limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
    }, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } },
  } };
}

function baseState(body: Partial<Omit<StructuredPageState, "hashes">>): StructuredPageState {
  const value: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: "observation-ec-repro", capturedAt: "2026-10-24T12:00:00.000Z",
    site: { siteId: "site-one", canonicalHost: DOMAIN, location: { scheme: "https", origin: ORIGIN, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
    ...body,
  };
  return { ...value, hashes: computeStructuredPageStateHashes(value, null) };
}

function restate(state: StructuredPageState, override: Partial<Omit<StructuredPageState, "hashes">>) {
  const { hashes: _hashes, ...body } = state;
  return baseState({ ...body, ...override });
}

/** The worker's magic-link binding (apps/worker/src/browser-structured-page-state.ts:402-443). */
function magicLinkState() {
  const evidenceRef = `ev:${"9".repeat(64)}` as const;
  return baseState({
    actions: [{
      actionId: "magic-link-ec-repro", tool: "NAVIGATE", controlId: null, navigationRef: evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: "mailbox-magic-link-verification", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [evidenceRef],
    }],
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }, { ref: evidenceRef, class: "HISTORICAL_HINT", digest: `sha256:${"9".repeat(64)}` }],
  });
}

/** The worker's magic-link action for an issued artifact, built from the shared identity exactly as
 * bindWorkerMagicLinkVerificationAction builds it (the identity admission recomputes from the ref). */
function boundMagicLinkState(artifactId: string) {
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  return baseState({
    actions: [{
      actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: "mailbox-magic-link-verification", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef],
    }],
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }, { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  });
}

function formState(stage: StructuredPageState["stage"], role: "REGISTRATION" | "LOGIN" | "PLACEMENT", fields: Array<["EMAIL" | "PASSWORD" | "LOGIN_IDENTIFIER" | "WEBSITE", string]>, submit: { actionId: string; intent: "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE" }, session: StructuredPageState["session"]) {
  const surfaceId = `${role.toLowerCase()}-form`;
  const control = (controlId: string, semanticRole: string, button: boolean) => ({
    controlId, surfaceId, kind: button ? "BUTTON" as const : "INPUT" as const, ariaRole: button ? "button" as const : "textbox" as const, accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole: semanticRole as never,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}` as const, required: !button, disabled: false,
    completion: button ? "UNKNOWN" as const : "PRESENT" as const, capabilities: button ? ["CLICK" as const] : ["FILL" as const], validation: [],
  });
  return baseState({
    stage, page: { kind: role === "PLACEMENT" ? "PROFILE" : role, frameworkHints: [], dialogs: [] }, session,
    site: { siteId: "site-one", canonicalHost: DOMAIN, location: { scheme: "https", origin: ORIGIN, path: `/${role.toLowerCase()}`, pathClass: role === "REGISTRATION" ? "REGISTER" : role === "LOGIN" ? "LOGIN" : "SETTINGS", queryKeys: [] } },
    surfaces: [{ surfaceId, role, formFingerprint: `sha256:${"c".repeat(64)}`, method: "POST", actionPath: `/${role.toLowerCase()}`, active: true, blockers: [], readiness: { required: fields.length, satisfied: fields.length, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE_REF] } }],
    controls: [...fields.map(([valueRef, controlId]) => control(controlId, valueRef, false)), control(`${submit.actionId}-control`, "UNKNOWN", true)],
    actions: [
      ...fields.map(([valueRef, controlId]) => ({ actionId: `fill-${controlId}`, tool: "FILL" as const, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: `FIELD:${valueRef}`, derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [EVIDENCE_REF] })),
      { actionId: submit.actionId, tool: "CLICK" as const, controlId: `${submit.actionId}-control`, navigationRef: null, navigation: null, valueRef: null, semanticFamily: `COMMIT:${role}`, derivedIntent: submit.intent, evidenceRefs: [EVIDENCE_REF] },
    ],
    progress: { businessCheckpoint: role === "REGISTRATION" ? "REGISTRATION_PREFILL_READY" : "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
  });
}

function registrationSubmitState() {
  return formState("REGISTERING", "REGISTRATION", [["EMAIL", "email"], ["PASSWORD", "password"]], { actionId: "submit-registration", intent: "REGISTRATION_SUBMIT" },
    { contextGeneration: 2, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" });
}

function loginSubmitState() {
  return formState("LOGGING_IN", "LOGIN", [["LOGIN_IDENTIFIER", "login"], ["PASSWORD", "password"]], { actionId: "submit-login", intent: "LOGIN_SUBMIT" },
    { contextGeneration: 4, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "VERIFIED" });
}

function placementState() {
  return formState("PLACING", "PLACEMENT", [["WEBSITE", "website"]], { actionId: "save-website", intent: "PLACEMENT_WRITE" },
    { contextGeneration: 5, mode: "AUTHENTICATED_READONLY", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED" });
}

function pendingEmailPage(contextGeneration: number) {
  return baseState({ stage: "REGISTERING", session: { contextGeneration, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "PENDING" }, progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" } });
}

function verifiedPage(contextGeneration: number) {
  return baseState({ session: { contextGeneration, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "VERIFIED" }, progress: { businessCheckpoint: "EMAIL_VERIFIED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" } });
}

function observedFreshRegistration(): InternalFulfillment {
  const initial = initialState("fulfillment:ec-repro" as FulfillmentRef, "intent:ec-repro" as PlacementIntentRef);
  const observed = new FulfillmentReducer().reduce(initial, {
    kind: "OBSERVATION_COMPLETED", pageState: registrationSubmitState(), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null,
  });
  expect(observed.next).toBe("REGISTER");
  return observed.state;
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function hex(value: string) { return createHash("sha256").update(`ec-repro|${value}`).digest("hex"); }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
