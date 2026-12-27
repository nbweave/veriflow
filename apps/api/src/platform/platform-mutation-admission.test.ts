import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  compileVNextTypedApiContract,
  computeStructuredPageStateHashes,
  EMAIL_VERIFICATION_TERMINAL_CODES,
  mailboxMagicLinkVerificationIdentity,
  toSafeAccessibleName,
  type EmailVerificationTerminalCode,
  type StructuredPageState,
} from "@veriflow/shared";
import {
  buildTargetLinkRef,
  assertTypedApiMutationState,
  canonicalStructuredPageStateHashes,
  InMemoryMutationAdmission,
  MutationAdmission,
  PrismaMutationAdmission,
  exactStagedCandidatePlannedActionTx,
  settleMutationDispatchTx,
  settleMutationReconciliationTx,
  type MutationAdmissionInput,
} from "./platform-mutation-admission";
import { stableSerialize } from "./platform-domain";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, VNEXT_CANDIDATE_INTENTS } from "./platform-vnext-adapter-candidate-contract";
import type { BindEmailVerificationTx } from "./platform-email-verification-contract";
import { createMutationAuthorityMemoryStore } from "./testing/mutation-authority-memory-store";
import { activationCapabilityDeclared } from "./platform-mutation-admission";

const EVIDENCE_REF = `ev:${"e".repeat(64)}` as const;
const TARGET_LINK = { id: "target-one", url: "https://target.example.test/landing", anchor: "Target", description: null, linkFormat: "plain_url" };
const TARGET_REF = buildTargetLinkRef(TARGET_LINK);

function state(overrides: Partial<StructuredPageState> = {}): StructuredPageState {
  return {
    schemaVersion: "structured-page-state/v1",
    observationId: "observation-one",
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-one", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/settings", pathClass: "SETTINGS", queryKeys: [] } },
    stage: "PLACING",
    page: { kind: "PROFILE", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 4, mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED" },
    surfaces: [{ surfaceId: "profile-form", role: "PLACEMENT", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/settings", active: true, blockers: [], readiness: { required: 1, satisfied: 1, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE_REF] } }],
    controls: [{
      controlId: "save",
      surfaceId: "profile-form",
      kind: "BUTTON",
      ariaRole: "button",
      accessibleName: null,
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "PROFILE_SAVE",
      labelHash: `sha256:${"f".repeat(64)}`,
      required: false,
      disabled: false,
      completion: "UNKNOWN",
      capabilities: ["CLICK"],
      validation: [],
    }],
    actions: [{ actionId: "save", tool: "CLICK", controlId: "save", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "PROFILE_SAVE", derivedIntent: "PLACEMENT_WRITE", evidenceRefs: [EVIDENCE_REF] }],
    blockers: [],
    progress: { businessCheckpoint: "PLACEMENT_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
    hashes: { executionStateHash: `sha256:${"c".repeat(64)}`, semanticStateHash: `sha256:${"d".repeat(64)}`, familyFingerprint: null },
    ...overrides,
  };
}

function input() {
  const current = state();
  return {
    operation: "PLACEMENT_WRITE" as const,
    workRef: "work-one",
    runId: "run-one",
    fulfillmentRef: "fulfillment-one",
    cohortId: "cohort-one",
    siteId: "site-one",
    targetLinkId: "target-one",
    conveyorAttemptId: "attempt-one",
    logicalMutationOrdinal: 1,
    selectedActionId: "save",
    currentState: current,
    dispatchEvidence: {
      eventId: "event-one",
      runId: "run-one",
      observationId: current.observationId,
      executionStateHash: current.hashes.executionStateHash,
      origin: "https://example.test",
      contextGeneration: 4,
      observedAt: current.capturedAt,
    },
    permission: { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date("2026-08-17T13:00:00.000Z") },
    grant: { id: "grant-one", fulfillmentRef: "fulfillment-one", runId: "run-one", cohortId: "cohort-one", siteId: "site-one", targetLinkId: "target-one", targetRef: TARGET_REF, operations: ["PLACEMENT_WRITE"] as const, allowedOrigins: ["https://example.test"], releaseSha: "1".repeat(40), policyVersion: "execution-grant/v1", maxBudgetUsd: 0.26, maxMutations: 1 as const, expiresAt: "2026-08-17T12:05:00.000Z", status: "AVAILABLE" as const },
    budget: { id: "budget-one", intentRef: "fulfillment-one", runId: "run-one", cohortId: "cohort-one", budgetScopeRef: "cohort-one", operation: "PLACEMENT_WRITE", provider: "browser", ordinal: 1, policyVersion: "execution-grant/v1", reservationKey: "budget-one", status: "RESERVED" as const, budgetLimitUsd: 1.15, budgetScopeLimitUsd: 1.25, reservedUsd: 0.02, committedUsd: 0, inputTokens: 0, outputTokens: 0, reservationDisposition: "CREATED" as const, writerId: "platform-budget-ledger" as const, sourceLane: "VNEXT" as const },
    fence: { scope: "FULFILLMENT" as const, leaseId: "attempt-one", ownerId: "worker-one", generation: 7, policyVersion: "lease/v1" },
    releaseSha: "1".repeat(40),
    now: "2026-08-17T12:00:10.000Z",
  };
}

describe("MutationAdmission", () => {
  it("admits a missing staged candidate route only from the exact durable current-work plan", async () => {
    const current = canonicalState(state());
    const planned = {
      source: "DETERMINISTIC",
      plan: {
        schemaVersion: "typed-execution-plan/v1", planId: "plan-staged-placement", generation: 1, goal: "VERIFIED_PUBLIC",
        basedOn: { observationId: current.observationId, executionStateHash: current.hashes.executionStateHash, semanticStateHash: current.hashes.semanticStateHash },
        planType: "PLACEMENT", nodes: [{ nodeId: "save-node", kind: "BROWSER_ACTION", actionId: "save", preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: current.hashes.semanticStateHash } }],
        edges: [], exits: [{ from: "save-node", outcome: "REPLAN", when: ["DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN"] }],
        limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
      },
      metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    const event = { payload: { schemaVersion: "adapter-research-plan/v1", workRef: "work-one", fulfillmentRef: "fulfillment-one", sourceState: current, planned } };
    const tx = { platformRunEvent: { findMany: vi.fn(async () => [event]) } };

    await expect(exactStagedCandidatePlannedActionTx(tx as never, {
      runId: "run-one", workRef: "work-one", fulfillmentRef: "fulfillment-one", planType: "PLACEMENT", currentState: current, selectedActionId: "save",
    })).resolves.toBe(true);
    await expect(exactStagedCandidatePlannedActionTx(tx as never, {
      runId: "run-one", workRef: "other-work", fulfillmentRef: "fulfillment-one", planType: "PLACEMENT", currentState: current, selectedActionId: "save",
    })).resolves.toBe(false);
  });

  it("binds typed API admission to the exact frozen method, path, semantic family, and evidence", () => {
    const contract = compileVNextTypedApiContract({
      exactDomain: "example.test", apiOrigin: "https://api.example.test", capabilityEvidenceRef: EVIDENCE_REF,
      operations: {
        registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [typedField("short_name", "ACCOUNT_SLUG"), typedField("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
        accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
        placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedField("title", "PLACEMENT_TITLE"), typedField("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
        placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedLiteral("offset", "0"), typedLiteral("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
      },
    });
    const current = state({
      surfaces: [{ ...state().surfaces[0]!, method: "POST", actionPath: "/createPage", commit: { kind: "OWNED_JS_ACTION", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE_REF] } }],
      actions: [{ ...state().actions[0]!, semanticFamily: "TYPED_API:PLACEMENT", evidenceRefs: [EVIDENCE_REF] }],
    });

    expect(() => assertTypedApiMutationState({ kind: "TYPED_API", contract }, { state: current, operation: "PLACEMENT_WRITE", selectedActionId: "save" })).not.toThrow();
    expect(() => assertTypedApiMutationState({ kind: "TYPED_API", contract }, { state: { ...current, surfaces: [{ ...current.surfaces[0]!, actionPath: "/other" }] }, operation: "PLACEMENT_WRITE", selectedActionId: "save" })).toThrow("VNEXT_TYPED_API_OPERATION_NOT_ADMITTED");
  });

  it("admits only current exact dispatch evidence and writes one durable typed intent", async () => {
    const admission = new InMemoryMutationAdmission();
    const first = await admission.admit(input());
    expect(first).toMatchObject({ operation: "PLACEMENT_WRITE", status: "PREPARED", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", contextGeneration: 4 });
    await expect(admission.admit(input())).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
  });

  it("never treats historical evidence as current mutation authority", () => {
    const value = input();
    expect(MutationAdmission.check({ ...value, currentState: undefined as never, historicalEvidenceRefs: ["manifest:old", "placement:old"] })).toMatchObject({ allowed: false, code: "CURRENT_STRUCTURED_STATE_REQUIRED" });
    expect(MutationAdmission.check({ ...value, dispatchEvidence: { ...value.dispatchEvidence, executionStateHash: `sha256:${"e".repeat(64)}` }, historicalEvidenceRefs: ["manifest:old"] })).toMatchObject({ allowed: false, code: "CURRENT_DISPATCH_EVIDENCE_MISMATCH" });
  });

  it("admits anonymous placement only when the exact account route is ACCOUNTLESS", () => {
    const value = input();
    const anonymous = state({
      session: { contextGeneration: 4, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    });
    const scoped = {
      ...value,
      currentState: anonymous,
      dispatchEvidence: {
        ...value.dispatchEvidence,
        observationId: anonymous.observationId,
        executionStateHash: anonymous.hashes.executionStateHash,
        contextGeneration: anonymous.session.contextGeneration,
        observedAt: anonymous.capturedAt,
      },
    };

    expect(MutationAdmission.check(scoped)).toMatchObject({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
    expect(MutationAdmission.check({ ...scoped, accountRoute: "ACCOUNTLESS" })).toMatchObject({ allowed: true, code: "ADMITTED" });
  });

  it("binds mutation authority to the exact observed origin instead of a www-collapsed host", () => {
    const value = input();
    const wwwState = state({
      site: {
        ...value.currentState.site,
        location: { ...value.currentState.site.location, origin: "https://www.example.test" },
      },
    });

    expect(MutationAdmission.check({
      ...value,
      currentState: wwwState,
      dispatchEvidence: {
        ...value.dispatchEvidence,
        observationId: wwwState.observationId,
        executionStateHash: wwwState.hashes.executionStateHash,
        contextGeneration: wwwState.session.contextGeneration,
        observedAt: wwwState.capturedAt,
        origin: "https://example.test",
      },
      grant: { ...value.grant, allowedOrigins: ["https://example.test"] },
    })).toMatchObject({ allowed: false, code: "CURRENT_DISPATCH_EVIDENCE_MISMATCH" });

    expect(MutationAdmission.check({
      ...value,
      currentState: wwwState,
      dispatchEvidence: {
        ...value.dispatchEvidence,
        observationId: wwwState.observationId,
        executionStateHash: wwwState.hashes.executionStateHash,
        contextGeneration: wwwState.session.contextGeneration,
        observedAt: wwwState.capturedAt,
        origin: "https://www.example.test",
      },
      grant: { ...value.grant, allowedOrigins: ["https://www.example.test"] },
    })).toMatchObject({ allowed: true, code: "ADMITTED" });
  });

  it("binds admission to one exact current action and its active owning surface", async () => {
    const current = state({
      actions: [
        ...state().actions,
        { ...state().actions[0]!, actionId: "other-save", controlId: "other-save" },
      ],
      controls: [
        ...state().controls,
        { ...state().controls[0]!, controlId: "other-save" },
      ],
    });
    const value = {
      ...input(),
      currentState: current,
      dispatchEvidence: {
        ...input().dispatchEvidence,
        observationId: current.observationId,
        executionStateHash: current.hashes.executionStateHash,
        contextGeneration: current.session.contextGeneration,
        observedAt: current.capturedAt,
      },
    };
    const admission = new InMemoryMutationAdmission();
    const intent = await admission.admit(value);

    expect(intent.subjectRef).toMatch(/^sps-action:[a-f0-9]{64}$/u);
    await expect(admission.admit({ ...value, selectedActionId: "other-save" }))
      .rejects.toThrow("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    expect(MutationAdmission.check({ ...value, selectedActionId: "missing-action" }))
      .toMatchObject({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
  });

  it("rejects mutation authority outside the exact candidate runtime scope", async () => {
    // The process-wide candidate canary authority (VNEXT_CANDIDATE_CANARY_AUTHORITY_*) and the caller's execution grant
    // were retired with the execution-grant subsystem (migration 20260903100000_remove_execution_grants), and with them
    // MUTATION_EXECUTION_AUTHORITY_SCOPE_MISMATCH, which no source emits any more. The candidate runtime scope is now the
    // attempt's recorded route (blockerDetail candidateId/candidateRef/candidateHash) resolved, inside the admission
    // transaction, to that exact CANARY_ELIGIBLE draft of the same site, exact domain and account route; anything else
    // is VNEXT_CANDIDATE_ROUTE_INVALID (assertVNextApprovalFence). The retired configuration and a caller grant are still
    // passed below: they are inert, and a grant naming the exact candidate does not widen the scope either.
    const value = input();
    const config = new ConfigService({
      VERIFLOW_BUILD_SHA: value.releaseSha,
      VNEXT_CANDIDATE_CANARY_AUTHORITY_ID: "authority-selected",
      VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS: String(Math.floor(Date.now() / 1_000) + 1_800),
    });
    const persisted = evRegistrationFormState();
    const exact = evCandidateContract("ACCOUNT_REQUIRED");
    const other = evCandidateContract("ACCOUNT_REQUIRED", { shapes: ["OTP"] });
    const otherDomain = evCandidateContract("ACCOUNT_REQUIRED", undefined, "other-domain.example.test");
    const accountless = evCandidateContract("ACCOUNTLESS");
    const world = () => authorityWorld({ persisted, route: { kind: "CANDIDATE", contract: exact }, now: EV_NOW, eventId: "event-ev", config, flags: { enabled: () => true } });
    const registration = (executionAuthorityRef?: string) => ({
      ...evInput(persisted, "submit-registration", { operation: "REGISTRATION_SUBMIT", verificationArtifactRef: undefined }),
      ...(executionAuthorityRef ? { grant: { ...value.grant, executionAuthorityRef } } : {}),
    });
    const routeDetail = (patch: Record<string, unknown>) => ({ routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: exact.candidateRef, candidateHash: exact.candidateHash, ...patch });
    type World = ReturnType<typeof world>;
    const recordRoute = (patch: Record<string, unknown>) => (target: World) => target.store.patch("placementConveyorAttempt", "attempt-one", { blockerDetail: routeDetail(patch) });
    const replaceDraft = (contract: { candidateRef: string; candidateHash: string }) => (target: World) => {
      target.store.patch("vNextAdapterCandidateDraft", "candidate-one", { contract, candidateRef: contract.candidateRef });
      recordRoute({ candidateRef: contract.candidateRef, candidateHash: contract.candidateHash })(target);
    };

    // Control: the exact recorded candidate admits, without any caller grant.
    const control = world();
    await expect(control.admission.admit(registration())).resolves.toMatchObject({ operation: "REGISTRATION_SUBMIT", status: "PREPARED" });

    const outOfScope: ReadonlyArray<readonly [string, (target: World) => void]> = [
      ["the recorded candidate id names no draft", recordRoute({ candidateId: "candidate-missing" })],
      ["the draft is no longer CANARY_ELIGIBLE", (target) => target.store.patch("vNextAdapterCandidateDraft", "candidate-one", { status: "REJECTED" })],
      ["the draft belongs to another site", (target) => target.store.patch("vNextAdapterCandidateDraft", "candidate-one", { siteId: "site-other" })],
      ["the attempt recorded another candidate", recordRoute({ candidateRef: other.candidateRef, candidateHash: other.candidateHash })],
      ["the draft row is filed under another candidate ref", (target) => target.store.patch("vNextAdapterCandidateDraft", "candidate-one", { candidateRef: other.candidateRef })],
      ["the attempt recorded another candidate hash", recordRoute({ candidateHash: other.candidateHash })],
      ["the draft row carries another candidate's contract", (target) => target.store.patch("vNextAdapterCandidateDraft", "candidate-one", { contract: other })],
      ["the draft was generated for another exact domain", replaceDraft(otherDomain)],
      ["the draft serves another account route", replaceDraft(accountless)],
      ["the attempt route is not a candidate route", (target) => target.store.patch("placementConveyorAttempt", "attempt-one", { blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" } })],
    ];
    for (const [label, leaveScope] of outOfScope) {
      for (const executionAuthorityRef of [`candidate-draft:other-candidate:${"a".repeat(64)}`, `candidate-draft:candidate-one:${exact.candidateHash}`]) {
        const target = world();
        leaveScope(target);
        expect(await outcome(target.admission.admit(registration(executionAuthorityRef))), label).toBe("VNEXT_CANDIDATE_ROUTE_INVALID");
        expect(target.store.client.placementMutationIntent.create, label).not.toHaveBeenCalled();
        expect(target.store.rows("placementMutationIntent"), label).toEqual([]);
      }
    }
  });

  it("rejects an ownerless LIVE attempt at the final mutation fence", async () => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);

    await expect(productionAdmission(value, persisted, {}, undefined, {}, {}, true, undefined, undefined, true).admit(value))
      .rejects.toThrow("LEASE_FENCE_MISMATCH");
  });

  it("uses the exact persisted state, not caller-injected ready actions with copied ids and hashes", async () => {
    const ready = canonicalState(state());
    const persisted = canonicalState({
      ...ready,
      surfaces: ready.surfaces.map((surface) => ({
        ...surface,
        readiness: { ...surface.readiness, commitAvailable: false },
        commit: { kind: "NONE" as const },
      })),
      actions: [],
    });
    const forged = { ...persisted, surfaces: ready.surfaces, actions: ready.actions } as StructuredPageState;
    const value = productionInput(persisted, forged);
    const admission = productionAdmission(value, persisted);

    await expect(admission.admit(value)).rejects.toThrow("OPERATION_SURFACE_NOT_READY");
  });

  it("strictly parses persisted state and recomputes canonical integrity before admission", async () => {
    const persisted = canonicalState(state());
    const tampered = {
      ...persisted,
      blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [EVIDENCE_REF] }],
    } as StructuredPageState;
    const value = productionInput(persisted, persisted);
    const admission = productionAdmission(value, tampered);

    await expect(admission.admit(value)).rejects.toThrow("CURRENT_DISPATCH_EVIDENCE_MISMATCH");
  });

  it("rejects unknown fields in the persisted state instead of accepting a schema-shaped payload", async () => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);
    const admission = productionAdmission(value, { ...persisted, attackerReady: true } as never);

    await expect(admission.admit(value)).rejects.toThrow("CURRENT_DISPATCH_EVIDENCE_MISMATCH");
  });

  it("admits a current approved exact adapter without a retired per-execution operator grant", async () => {
    const world = knownPlacementWorld();
    await expect(world.admission.admit(world.value)).resolves.toMatchObject({ status: "PREPARED" });
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
    expect(world.store.rows("placementMutationIntent")[0]).toMatchObject({ executionGrantId: null });
  });

  it("admits an approved exact adapter while process-wide mutation gates are off", async () => {
    const persisted = canonicalState(state());
    const base = productionInput(persisted, persisted);
    const value = { ...base, grant: { ...base.grant, executionAuthorityRef: "adapter-version:version-one" } };

    await expect(productionAdmission(
      value,
      persisted,
      {},
      new Date("2026-08-17T12:00:10.000Z"),
      {},
      {},
      true,
      { ...approvedVnext(), processWideGates: false },
    ).admit(value)).resolves.toMatchObject({ status: "PREPARED" });
  });

  // These used to be skipped because only claim/planning checked the current adapter. The mutation admission
  // transaction must refuse changed authority before preparing an intent, using the same canonical fence.
  it.each([
    ["adapter is no longer executable", "adapter", { status: "degraded" }],
    ["exact binding moved to another version", "adapterPlatformBinding", { adapterVersionId: "version-two" }],
    ["approval was revoked", "vNextAdapterApproval", { revokedAt: new Date("2026-08-17T12:00:09.000Z") }],
  ] as const)("rejects mutation when %s after route selection", async (_label, model, change) => {
    const world = knownPlacementWorld();
    const original = structuredClone(world.store.rows(model)[0]!);
    if (model === "adapterPlatformBinding") world.store.seed("adapterVersion", {
      id: "version-two", adapterId: "adapter-one", version: 2, contract: vnextSemanticContract(),
    });
    await world.store.client[model].update({ where: { id: original.id }, data: change });
    const rowsBefore = structuredClone(world.store.rows("placementMutationIntent"));
    await expect(world.admission.admit(world.value)).rejects.toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
    expect(world.store.rows("placementMutationIntent")).toEqual(rowsBefore);
    expect(world.store.client.placementMutationIntent.create).not.toHaveBeenCalled();
    // Repairing the authority makes this identical observation admissible; the earlier refusal left no intent.
    await world.store.client[model].update({ where: { id: original.id }, data: original });
    await expect(world.admission.admit(world.value)).resolves.toMatchObject({ status: "PREPARED" });
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
  });

  it("never admits UNKNOWN or non-VNext routes to registration, login or placement mutation", async () => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);

    await expect(productionAdmission(value, persisted).admit(value))
      .rejects.toThrow("VNEXT_CANDIDATE_ROUTE_INVALID");
  });

  it("does not let the caller erase a persisted blocker while copying the persisted hash", async () => {
    const clean = canonicalState(state());
    const persisted = canonicalState({
      ...clean,
      blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [EVIDENCE_REF] }],
    });
    const forged = { ...persisted, blockers: [] } as StructuredPageState;
    const value = productionInput(persisted, forged);
    const admission = productionAdmission(value, persisted);

    await expect(admission.admit(value)).rejects.toThrow("BLOCKING_CHALLENGE");
  });

  it.each([
    ["automation revoked", { automationAllowed: false }],
    ["cooldown active", { disabledUntil: new Date("2026-08-17T12:10:00.000Z") }],
    ["unsafe status", { status: "archived" }],
  ] as const)("re-loads Site and rejects %s", async (_label, override) => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);
    const admission = productionAdmission(value, persisted, override);

    await expect(admission.admit(value)).rejects.toThrow("SITE_MUTATION_POLICY_NOT_ADMITTED");
  });

  it.each([
    ["captcha capability", { requiresCaptcha: true }],
    ["proxy capability", { requiresProxy: true }],
  ] as const)("does not confuse %s with a mutation policy prohibition", async (_label, override) => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);
    const admission = productionAdmission(value, persisted, override, undefined, {}, {}, true, approvedVnext());

    await expect(admission.admit(value)).resolves.toMatchObject({ operation: "PLACEMENT_WRITE" });
  });

  it("uses its trusted clock and ignores a caller-backdated now", async () => {
    const persisted = canonicalState(state());
    const value = { ...productionInput(persisted, persisted), now: "2020-01-01T00:00:00.000Z" };
    const admission = productionAdmission(value, persisted, {}, new Date("2026-08-17T12:02:00.000Z"));

    await expect(admission.admit(value)).rejects.toThrow("CURRENT_DISPATCH_EVIDENCE_STALE");
  });

  it.each([
    ["revoked", { revokedAt: new Date("2026-08-17T11:00:00.000Z") }],
    ["expired", { validUntil: new Date("2026-08-17T12:00:00.000Z") }],
    ["missing scope", { scope: ["automation:execute"] }],
    ["wrong site", { siteId: "another-site" }],
  ] as const)("uses the persisted %s permission state, not the caller snapshot", async (_label, permissionOverride) => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);
    const admission = productionAdmission(value, persisted, {}, new Date("2026-08-17T12:00:10.000Z"), permissionOverride);

    await expect(admission.admit(value)).rejects.toThrow("PERMISSION_EVIDENCE_REQUIRED");
  });

  it.each([
    ["CAPTCHA", "BLOCKING_CHALLENGE"],
    ["MFA", "BLOCKING_CHALLENGE"],
    ["PHONE", "BLOCKING_CHALLENGE"],
    ["PAYMENT", "BLOCKING_CHALLENGE"],
  ] as const)("fails closed for %s", (blocker, code) => {
    const value = input();
    expect(MutationAdmission.check({ ...value, currentState: state({ blockers: [{ code: blocker, scope: "PAGE", evidenceRefs: [] }] }) })).toMatchObject({ allowed: false, code });
  });

  it("rejects stale fences, inactive permission and a wrong target at admission, and a missing or foreign reservation at settlement", async () => {
    const value = input();
    expect(MutationAdmission.check({ ...value, fence: { ...value.fence, generation: 6 }, expectedFenceGeneration: 7 })).toMatchObject({ allowed: false, code: "LEASE_FENCE_MISMATCH" });
    // MutationAdmission.check deliberately ignores the caller's permission, grant and budget snapshots (MutationAdmissionInput:
    // "retained only for source compatibility"), so the original check() assertions for them cannot hold. Each property is
    // asserted where it is enforced now, against persisted rows in the faithful memory store, with the caller still
    // presenting its valid snapshots (they are not sufficient):
    //   permission: null                  -> the persisted permission is inactive        -> PERMISSION_EVIDENCE_REQUIRED
    //   targetLinkId: "other"             -> the caller names another target than the
    //                                        conveyor's: the fenced attempt lookup is
    //                                        scoped to the conveyor's target             -> LEASE_FENCE_MISMATCH
    //                                     -> a placement without any target              -> MUTATION_TARGET_SCOPE_INVALID
    //   budget: null                      -> the intent's recorded reservation is
    //                                        missing when its dispatch fact settles      -> MUTATION_BUDGET_SETTLEMENT_CONFLICT
    //   budget: { runId: "run-other" }    -> the reservation is bound to another
    //                                        mutation intent                             -> MUTATION_BUDGET_SETTLEMENT_CONFLICT
    // The over-budget assertion (reservedUsd .27 > grant maxBudgetUsd .26) has no current guard: see the skipped case below.

    // Control: in this world the exact current input admits.
    const control = knownPlacementWorld();
    await expect(control.admission.admit(control.value)).resolves.toMatchObject({ operation: "PLACEMENT_WRITE", status: "PREPARED", targetRef: TARGET_REF });

    type World = ReturnType<typeof knownPlacementWorld>;
    type Input = MutationAdmissionInput;
    const unchanged = (current: Input) => current;
    const withoutRecordedPermission = (permission: Record<string, unknown>) => (world: World) => {
      world.store.patch("placementConveyorAttempt", "attempt-one", { permissionEvidenceId: null });
      world.store.patch("sitePermissionEvidence", "permission-one", permission);
    };
    const admissionRefusals: ReadonlyArray<readonly [string, string, (world: World) => void, (current: Input) => Input]> = [
      ["a self-consistent caller fence one generation behind the persisted lease", "LEASE_FENCE_MISMATCH", () => undefined,
        (current) => ({ ...current, fence: { ...current.fence, generation: 6 }, expectedFenceGeneration: 6 })],
      ["no recorded permission and the site's only evidence is revoked", "PERMISSION_EVIDENCE_REQUIRED",
        withoutRecordedPermission({ revokedAt: new Date("2026-08-17T11:59:00.000Z") }), unchanged],
      ["no recorded permission and the site's only evidence expired", "PERMISSION_EVIDENCE_REQUIRED",
        withoutRecordedPermission({ validUntil: new Date("2026-08-17T12:00:09.000Z") }), unchanged],
      ["a caller naming another target than the conveyor's", "LEASE_FENCE_MISMATCH", () => undefined, (current) => ({ ...current, targetLinkId: "target-other" })],
      ["a placement without a target link", "MUTATION_TARGET_SCOPE_INVALID", () => undefined, (current) => ({ ...current, targetLinkId: null })],
    ];
    for (const [label, code, change, present] of admissionRefusals) {
      const world = knownPlacementWorld();
      change(world);
      expect(await outcome(world.admission.admit(present({ ...world.value, permission: value.permission }))), label).toBe(code);
      expect(world.store.rows("placementMutationIntent"), label).toEqual([]);
    }

    const prepared: PreparedIntentFixture = {
      id: "intent-one", runId: "run-one", conveyorAttemptId: "attempt-one", fulfillmentRef: "fulfillment-one", operation: "PLACEMENT_WRITE", status: "PREPARED",
      budgetReservationId: "budget-one", executionGrantId: null, reconciledAt: null, dispatchedAt: null, dispatchReceiptRef: null,
    };
    const reservationRefusals: ReadonlyArray<readonly [string, Record<string, unknown> | null, Record<string, unknown>]> = [
      ["the intent's recorded reservation is missing", null, {}],
      ["the intent's recorded reservation is bound to another mutation intent", { mutationIntentId: "intent-other" }, {}],
      ["an unbound intent whose reservation key is held for another mutation intent",
        { id: "budget-held", reservationKey: `mutation-budget:${createHash("sha256").update(prepared.id).digest("hex")}`, mutationIntentId: "intent-other" }, { budgetReservationId: null }],
    ];
    for (const [label, reservation, intentOverrides] of reservationRefusals) {
      const world = preparedIntentWorld(prepared, reservation, intentOverrides);
      const reservationsBefore = world.store.rows("budgetLedgerEntry");
      expect(await outcome(world.store.client.$transaction((tx) => settleMutationDispatchTx(tx as never, {
        mutationIntentRef: prepared.id,
        runId: prepared.runId,
        factKind: "PLACEMENT_COMPLETED",
        dispatchOutcome: "CONFIRMED",
        now: new Date("2026-08-17T12:10:00.000Z"),
      }))), label).toBe("MUTATION_BUDGET_SETTLEMENT_CONFLICT");
      expect(world.store.row("placementMutationIntent", prepared.id), label).toMatchObject({ status: "PREPARED", dispatchedAt: null, dispatchReceiptRef: null, settlementReceiptRef: null });
      expect(world.store.rows("budgetLedgerEntry"), label).toEqual(reservationsBefore);
    }
  });

  // Kept skipped: the over-budget assertion of the case above, verbatim. It has no current guard. The execution grant
  // and its maxBudgetUsd were removed (migration 20260903100000_remove_execution_grants), MutationAdmission.check ignores
  // the caller's budget snapshot by design, admission records budgetReservationId: null, and the reservation that
  // settlement creates or commits is a zero-cost non-provider authority (ensureAutonomousMutationBudgetReservationTx,
  // budgetLimitUsd/reservedUsd 0) whose amounts no code compares. Unskipping fails: check() answers ADMITTED.
  it.skip("rejects a budget reservation larger than its execution grant's maxBudgetUsd", () => {
    const value = input();
    expect(MutationAdmission.check({ ...value, budget: { ...value.budget, reservedUsd: .27 } })).toMatchObject({ allowed: false, code: "BUDGET_RESERVATION_SCOPE_MISMATCH" });
  });

  it.each([
    ["REGISTRATION_SUBMIT", "REGISTRATION", "REGISTERING", "UNPROVEN", "NOT_REQUIRED"],
    ["EMAIL_VERIFICATION_SUBMIT", null, "VERIFYING_EMAIL", "PENDING", "CODE_AVAILABLE"],
    ["LOGIN_SUBMIT", "LOGIN", "LOGGING_IN", "UNPROVEN", "VERIFIED"],
    ["PLACEMENT_WRITE", "PLACEMENT", "PLACING", "CLEAN_LOGIN_VERIFIED", "VERIFIED"],
  ] as const)("admits each supported operation from its current state for %s", (operation, surfaceRole, stage, auth, emailVerification) => {
    const value = input();
    const current = state({
      stage,
      session: { ...value.currentState.session, auth, emailVerification },
      surfaces: surfaceRole ? [{ ...value.currentState.surfaces[0]!, role: surfaceRole }] : [],
      controls: surfaceRole ? value.currentState.controls : [],
      actions: [{
        ...value.currentState.actions[0]!,
        derivedIntent: operation,
        ...(surfaceRole ? {} : {
          tool: "NAVIGATE" as const,
          controlId: null,
          navigationRef: EVIDENCE_REF,
          navigation: { semanticLabel: toSafeAccessibleName("Verify")!, path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, sameOrigin: true as const },
        }),
      }],
    });
    const scoped = {
      ...value,
      operation,
      currentState: current,
      dispatchEvidence: {
        ...value.dispatchEvidence,
        observationId: current.observationId,
        executionStateHash: current.hashes.executionStateHash,
        contextGeneration: current.session.contextGeneration,
        observedAt: current.capturedAt,
      },
      grant: {
        ...value.grant,
        operations: [operation] as readonly [typeof operation],
        targetRef: operation === "PLACEMENT_WRITE" ? value.grant.targetRef : null,
      },
      budget: { ...value.budget, operation },
    };
    expect(MutationAdmission.check(scoped)).toMatchObject({ allowed: true, code: "ADMITTED" });
    expect(MutationAdmission.check({ ...scoped, grant: { ...scoped.grant, operations: ["PLACEMENT_WRITE"] as const } })).toMatchObject({ allowed: true, code: "ADMITTED" });
  });


  // cap1 on the pending-submit path (canary 2026-09-27): a registration submit is admitted once; a second one for the
  // same fulfillment is refused while the first is unresolved; and while the submit is still disabled (pending), with
  // commitAvailable false, the current state is never admissible at all.
  it("admits one registration submit, refuses a second, and never admits a pending (disabled) submit", async () => {
    const value = input();
    const current = state({
      stage: "REGISTERING",
      session: { ...value.currentState.session, auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
      surfaces: [{ ...value.currentState.surfaces[0]!, role: "REGISTRATION" }],
      controls: value.currentState.controls,
      actions: [{ ...value.currentState.actions[0]!, derivedIntent: "REGISTRATION_SUBMIT" }],
    });
    const scopedFor = (currentState: StructuredPageState) => ({
      ...value,
      operation: "REGISTRATION_SUBMIT" as const,
      currentState,
      dispatchEvidence: {
        ...value.dispatchEvidence,
        observationId: currentState.observationId,
        executionStateHash: currentState.hashes.executionStateHash,
        contextGeneration: currentState.session.contextGeneration,
        observedAt: currentState.capturedAt,
      },
      grant: { ...value.grant, operations: ["REGISTRATION_SUBMIT"] as const, targetRef: null },
      budget: { ...value.budget, operation: "REGISTRATION_SUBMIT" as const },
    });
    const admission = new InMemoryMutationAdmission();
    await expect(admission.admit(scopedFor(current))).resolves.toMatchObject({ operation: "REGISTRATION_SUBMIT", status: "PREPARED" });
    // The same request again is the duplicate branch; a fresh observation reaches the per-fulfillment cap itself.
    await expect(admission.admit(scopedFor(current))).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    const fresh = state({ ...current, observationId: "observation-two", capturedAt: "2026-08-17T12:00:05.000Z", hashes: { ...current.hashes, executionStateHash: `sha256:${"e".repeat(64)}` } });
    expect(fresh.hashes.executionStateHash).not.toBe(current.hashes.executionStateHash);
    await expect(admission.admit(scopedFor(fresh))).rejects.toThrow("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    await expect(admission.admit({ ...scopedFor(fresh), logicalMutationOrdinal: 2 })).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    await expect(new InMemoryMutationAdmission().admit({ ...scopedFor(fresh), logicalMutationOrdinal: 2 })).rejects.toThrow("OPERATION_MUTATION_LIMIT_EXCEEDED");

    const pending = state({
      ...current,
      surfaces: [{ ...current.surfaces[0]!, readiness: { ...current.surfaces[0]!.readiness, commitAvailable: false } }],
      controls: current.controls.map((control) => ({ ...control, disabled: true, capabilities: [] })),
    });
    expect(MutationAdmission.check(scopedFor(pending))).toEqual({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
    await expect(new InMemoryMutationAdmission().admit(scopedFor(pending))).rejects.toThrow("OPERATION_SURFACE_NOT_READY");
    // A forged submit action on a disabled control is refused on its own, with the surface still reporting a commit.
    const disabledOnly = state({ ...current, controls: current.controls.map((control) => ({ ...control, disabled: true, capabilities: [] })) });
    expect(MutationAdmission.check(scopedFor(disabledOnly))).toEqual({ allowed: false, code: "OPERATION_SURFACE_NOT_READY" });
    await expect(new InMemoryMutationAdmission().admit(scopedFor(disabledOnly))).rejects.toThrow("OPERATION_SURFACE_NOT_READY");
  });

  it("quarantines a second logical mutation after an unresolved dispatch", async () => {
    const admission = new InMemoryMutationAdmission();
    const first = await admission.admit(input());
    await admission.mark(first.id, "RECONCILIATION_REQUIRED");
    await expect(admission.admit({ ...input(), logicalMutationOrdinal: 2 })).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
  });
});

describe("mutation authority settlement", () => {
  const now = new Date("2026-08-17T12:10:00.000Z");
  const intent = {
    id: "intent-one",
    runId: "run-one",
    conveyorAttemptId: "attempt-one",
    fulfillmentRef: "fulfillment-one",
    operation: "PLACEMENT_WRITE",
    status: "PREPARED",
    budgetReservationId: "budget-one",
    executionGrantId: "grant-one",
    reconciledAt: null,
    dispatchedAt: null,
    dispatchReceiptRef: null,
  };
  const orphanGrant = (overrides: Record<string, any> = {}) => {
    const approval = {
      fulfillmentRef: "fulfillment-one",
      runId: "run-terminal",
      cohortId: "cohort-one",
      mutationIntentId: null,
      siteId: "site-one",
      targetLinkId: "target-one",
      domain: "example.com",
      operation: "PLACEMENT_WRITE",
      policyRevision: "execution-grant/v1",
      releaseSha: "a0d9a138f075f451c00a29c9ce6d4fd5b12b4aa8",
      maxMutations: 1,
      scope: {
        operations: ["PLACEMENT_WRITE"],
        allowedOrigins: ["https://example.com"],
        targetRef: "https://target.example",
      },
      writerId: "platform-execution-grant",
      sourceLane: "VNEXT",
      ...(overrides.approval ?? {}),
    };
    return {
      id: "grant-consumption-orphan",
      approvalId: "grant-orphan",
      executionKey: "mutation:key",
      writerId: "platform-mutation-admission",
      sourceLane: "VNEXT",
      intentId: "fulfillment-one",
      runId: "run-terminal",
      cohortId: "cohort-one",
      policyVersion: "execution-grant/v1",
      ...overrides,
      approval,
    };
  };
  const linkedIntent = (overrides: Record<string, unknown> = {}) => ({
    ...intent,
    id: "intent-by-grant",
    idempotencyKey: "mutation:key",
    runId: "run-terminal",
    conveyorAttemptId: "attempt-terminal",
    fulfillmentRef: "fulfillment-one",
    siteId: "site-one",
    targetLinkId: "target-one",
    mutationClass: "PLACEMENT_WRITE",
    operation: "PLACEMENT_WRITE",
    logicalMutationOrdinal: 1,
    targetRef: "https://target.example",
    cohortId: "cohort-one",
    writerId: "platform-mutation-admission",
    sourceLane: "VNEXT",
    policyVersion: "execution-grant/v1",
    leaseGeneration: 1,
    leaseOwner: "worker-one",
    ...overrides,
  });
  const currentReceipt = (prefix: "dispatch" | "settlement" | "reconcile", value: string) =>
    `${prefix}:${createHash("sha256").update(value).digest("hex")}`;
  const legacyReceipt = (prefix: "dispatch" | "settlement" | "reconcile", value: string) => {
    const separator = value.lastIndexOf(":");
    const payload = prefix === "dispatch"
      ? { mutationIntentRef: value }
      : prefix === "settlement"
        ? { mutationIntentRef: value.slice(0, separator), kind: value.slice(separator + 1) }
        : { mutationIntentRef: value.slice(0, separator), outcome: value.slice(separator + 1) };
    return `${prefix}:${createHash("sha256").update(stableSerialize(payload)).digest("hex").slice(0, 48)}`;
  };
  const typedExecutor = compileVNextTypedApiContract({
    exactDomain: "example.com",
    apiOrigin: "https://api.example.com",
    capabilityEvidenceRef: EVIDENCE_REF,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/register", encoding: "FORM_URLENCODED", fields: [typedField("slug", "ACCOUNT_SLUG"), typedField("name", "DISPLAY_NAME")], responseSecretPath: ["result", "token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/account", encoding: "FORM_URLENCODED", fields: [typedField("token", "API_CREDENTIAL")], responseProofPath: ["result", "slug"] },
      placement: { operationId: "placement", method: "POST", path: "/place", encoding: "FORM_URLENCODED", fields: [typedField("token", "API_CREDENTIAL"), typedField("title", "PLACEMENT_TITLE"), typedField("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/list", encoding: "FORM_URLENCODED", fields: [typedField("token", "API_CREDENTIAL"), typedLiteral("offset", "0"), typedLiteral("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
  const typedAdapterBody = {
    schemaVersion: "vnext-semantic-adapter/v1" as const,
    exactDomain: "example.com",
    accountRoute: "ACCOUNT_REQUIRED" as const,
    executor: { kind: "TYPED_API" as const, contract: typedExecutor },
    candidateRef: "candidate-one",
    publicEvidenceId: "evidence-one",
    entrypoints: { register: "https://api.example.com/register", placement: "https://api.example.com/place" },
    routes: {
      REGISTRATION: [{ tool: "CLICK" as const, derivedIntent: "REGISTRATION_SUBMIT" as const, valueRef: null, semanticFamily: "TYPED_API:REGISTRATION" }],
      PLACEMENT: [{ tool: "FILL" as const, derivedIntent: "NON_MUTATING_CONTROL" as const, valueRef: "WEBSITE" as const, semanticFamily: "TYPED_API:TARGET_URL" }, { tool: "CLICK" as const, derivedIntent: "PLACEMENT_WRITE" as const, valueRef: null, semanticFamily: "TYPED_API:PLACEMENT" }],
    },
  };
  const typedAdapterContract = {
    ...typedAdapterBody,
    contractHash: `sha256:${createHash("sha256").update(stableSerialize(typedAdapterBody)).digest("hex")}`,
  };
  const typedCandidateBody = {
    schemaVersion: "vnext-adapter-candidate-draft/v1" as const,
    exactDomain: "example.com",
    state: "STATIC_VALIDATED" as const,
    routability: "UNKNOWN" as const,
    certification: "NOT_ELIGIBLE" as const,
    accountRoute: "ACCOUNT_REQUIRED" as const,
    executor: { kind: "TYPED_API" as const, evidenceReferenceId: "ref-typed-api", contract: typedExecutor },
    source: { acceptedEvidenceManifestId: "manifest-one", manifestHash: "a".repeat(64), snapshotHash: "b".repeat(64), aggregatePackageHash: "c".repeat(64), packages: [{ id: "package-one", packageHash: "d".repeat(64) }], promptVersion: "accepted-evidence-vnext-candidate-v1" as const, attemptOrdinal: 1 },
    entrypoints: { register: "https://api.example.com/register", placement: "https://api.example.com/place" },
    routes: {
      REGISTRATION: [{ tool: "CLICK" as const, derivedIntent: "REGISTRATION_SUBMIT" as const, valueRef: null, semanticFamily: "TYPED_API:REGISTRATION", evidenceReferenceId: "ref-register" }],
      PLACEMENT: [{ tool: "FILL" as const, derivedIntent: "NON_MUTATING_CONTROL" as const, valueRef: "WEBSITE" as const, semanticFamily: "TYPED_API:TARGET_URL", evidenceReferenceId: "ref-target" }, { tool: "CLICK" as const, derivedIntent: "PLACEMENT_WRITE" as const, valueRef: null, semanticFamily: "TYPED_API:PLACEMENT", evidenceReferenceId: "ref-place" }],
    },
    unresolvedStages: ["PUBLIC_VERIFICATION" as const],
    proof: { accountProven: false as const, placementPersisted: false as const, publicEvidenceId: null },
    repair: { used: 0 as const, max: 1 as const },
  };
  const typedCandidateHash = `sha256:${createHash("sha256").update(stableSerialize(typedCandidateBody)).digest("hex")}`;
  const typedCandidateContract = {
    ...typedCandidateBody,
    candidateRef: `adapter-candidate-draft:${createHash("sha256").update(stableSerialize({ ...typedCandidateBody, candidateHash: typedCandidateHash })).digest("hex")}`,
    candidateHash: typedCandidateHash,
  };
  const terminalOwner = {
    id: "attempt-terminal",
    siteId: "site-one",
    domain: "example.com",
    route: "UNKNOWN",
    status: "TERMINAL",
    leaseGeneration: 1,
    adapterVersionId: null,
    adapterVersion: null,
    vnextCandidateCanaryAuthority: null,
    conveyor: { targetLinkId: "target-one" },
    platformRun: {
      siteId: "site-one",
      intentId: "attempt-terminal",
      cohortId: "cohort-one",
      policyVersion: "execution-grant/v1",
      sourceLane: "VNEXT",
    },
  };

  // Cases below that consume one-shot authority run on the faithful memory store (preparedIntentWorld) instead of
  // authorityTx, so their state can be read back. Their original call assertions on the intent and the budget are kept
  // verbatim. Each also asserted `tx.registrationExecutionApprovalConsumption.updateMany(... status: "CONSUMED" ...)`.
  // That one-shot grant table was dropped by migration 20260903100000_remove_execution_grants and no source writes it.
  // The one-shot authority is now the intent itself: its unique (fulfillmentRef, operation, logicalMutationOrdinal)
  // identity, its terminal or open status, and the reservation bound to it. Each case asserts that state in place of
  // the dropped call.
  const settle = (world: ReturnType<typeof preparedIntentWorld>, fact: Pick<Parameters<typeof settleMutationDispatchTx>[1], "factKind" | "dispatchOutcome">, at: Date) =>
    world.store.client.$transaction((tx) => settleMutationDispatchTx(tx as never, { mutationIntentRef: intent.id, runId: intent.runId, ...fact, now: at }));
  const later = new Date(now.getTime() + 60_000);

  it("atomically consumes one-shot authority and commits its budget on a typed dispatch fact", async () => {
    const world = preparedIntentWorld(intent);
    const tx = world.store.client;

    await settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "PLACEMENT_COMPLETED",
      dispatchOutcome: "CONFIRMED",
      now,
    });

    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SETTLED", reconciledAt: now }),
    }));
    expect(tx.budgetLedgerEntry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "COMMITTED", mutationIntentId: intent.id }),
    }));
    // In place of the dropped grant-consumption call (see above): the authority is consumed in the stored rows.
    const committed = [expect.objectContaining({ id: "budget-one", status: "COMMITTED", mutationIntentId: intent.id, committedAt: now, releasedAt: null })];
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({
      status: "SETTLED", budgetReservationId: "budget-one", dispatchedAt: now, reconciledAt: now, reconciliationCode: "PLACEMENT_COMPLETED",
      dispatchReceiptRef: currentReceipt("dispatch", intent.id), settlementReceiptRef: currentReceipt("settlement", `${intent.id}:PLACEMENT_COMPLETED`),
    });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    // A replay of the same typed fact neither settles again nor commits again.
    await settle(world, { factKind: "PLACEMENT_COMPLETED", dispatchOutcome: "CONFIRMED" }, later);
    expect(tx.placementMutationIntent.update).toHaveBeenCalledOnce();
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    // A late not-dispatched claim cannot release the committed budget or erase the dispatch.
    await expect(settle(world, { factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" }, later)).rejects.toThrow("MUTATION_NOT_DISPATCHED_PROOF_CONFLICT");
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({ status: "SETTLED", dispatchedAt: now });
    // The consumed identity is not admitted again from the worker's next observation (control: admissible without it).
    await expect(world.admission.admit(nextPlacementObservation(world))).rejects.toThrow("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
    await expectNextPlacementObservationAdmissible();
  });

  it("keeps a confirmed placement open when persistence still requires read-only reconciliation", async () => {
    const world = preparedIntentWorld(intent);
    const tx = world.store.client;

    await settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "PLACEMENT_COMPLETED",
      dispatchOutcome: "CONFIRMED",
      requiresReconciliation: true,
      now,
    });

    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "RECONCILIATION_REQUIRED",
        dispatchedAt: now,
        reconciledAt: null,
        settlementReceiptRef: null,
      }),
    }));
    expect(tx.budgetLedgerEntry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "COMMITTED", mutationIntentId: intent.id }),
    }));
    // In place of the dropped grant-consumption call (see above): the authority is spent and stays open.
    const committed = [expect.objectContaining({ id: "budget-one", status: "COMMITTED", mutationIntentId: intent.id, committedAt: now, releasedAt: null })];
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchedAt: now, dispatchReceiptRef: currentReceipt("dispatch", intent.id), reconciledAt: null, settlementReceiptRef: null,
    });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    // While open it holds every further mutation of the operation, and a late not-dispatched claim cannot cancel it.
    const next = nextPlacementObservation(world);
    await expect(world.admission.admit({ ...next, logicalMutationOrdinal: 2 })).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    await expect(settle(world, { factKind: "MUTATION_DISPATCH_NOT_STARTED", dispatchOutcome: "NOT_DISPATCHED" }, later)).rejects.toThrow("MUTATION_INTENT_SETTLEMENT_CONFLICT");
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    // Only the read-only reconciliation closes it, without touching the committed budget; closed, the operation stays one-shot.
    await world.store.client.$transaction((client) => settleMutationReconciliationTx(client as never, { runId: intent.runId, operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS", now: later }));
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: later, settlementReceiptRef: currentReceipt("reconcile", `${intent.id}:EFFECT_EXISTS`),
    });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(committed);
    await expect(world.admission.admit({ ...next, logicalMutationOrdinal: 2 })).rejects.toThrow("OPERATION_MUTATION_LIMIT_EXCEEDED");
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
  });

  it("repairs the historical confirmed placement state only when its placement still requires reconciliation", async () => {
    const dispatchedAt = new Date("2026-08-17T12:09:00.000Z");
    const legacy = {
      ...intent,
      status: "SETTLED",
      dispatchedAt,
      dispatchReceiptRef: `dispatch:${createHash("sha256").update(intent.id).digest("hex")}`,
      settlementReceiptRef: `settlement:${createHash("sha256").update(`${intent.id}:PLACEMENT_COMPLETED`).digest("hex")}`,
      reconciliationCode: "PLACEMENT_COMPLETED",
      reconciledAt: dispatchedAt,
    };
    const tx = authorityTx(legacy);
    tx.placementAttempt.findFirst.mockResolvedValue({ id: "placement-one" });

    await expect(settleMutationReconciliationTx(tx as never, {
      runId: intent.runId,
      operation: "PLACEMENT_WRITE",
      outcome: "EFFECT_EXISTS",
      now,
    })).resolves.toMatchObject({ id: intent.id });

    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now }),
    }));
  });

  it("rejects reconciliation of an unrelated settled placement", async () => {
    const dispatchedAt = new Date("2026-08-17T12:09:00.000Z");
    const tx = authorityTx({
      ...intent,
      status: "SETTLED",
      dispatchedAt,
      dispatchReceiptRef: "dispatch:existing",
      settlementReceiptRef: "settlement:existing",
      reconciliationCode: "PLACEMENT_COMPLETED",
      reconciledAt: dispatchedAt,
    });

    await expect(settleMutationReconciliationTx(tx as never, {
      runId: intent.runId,
      operation: "PLACEMENT_WRITE",
      outcome: "EFFECT_EXISTS",
      now,
    })).rejects.toThrow("RECONCILIATION_MUTATION_INTENT_REQUIRED");
    expect(tx.placementMutationIntent.update).not.toHaveBeenCalled();
  });

  it("accepts an exact replay of an already settled reconciliation receipt", async () => {
    const settled = {
      ...intent,
      status: "SETTLED",
      settlementReceiptRef: `reconcile:${createHash("sha256").update(`${intent.id}:EFFECT_EXISTS`).digest("hex")}`,
      reconciliationCode: "EFFECT_EXISTS",
      reconciledAt: now,
    };
    const tx = authorityTx(settled);

    await expect(settleMutationReconciliationTx(tx as never, {
      runId: intent.runId,
      operation: "PLACEMENT_WRITE",
      outcome: "EFFECT_EXISTS",
      now,
    })).resolves.toMatchObject({ id: intent.id });
    expect(tx.placementMutationIntent.update).not.toHaveBeenCalled();
  });

  it("backfills one zero-cost budget reservation for autonomous mutation intents created before budget binding", async () => {
    const tx = authorityTx({ ...intent, operation: "REGISTRATION_SUBMIT", budgetReservationId: null as never });
    tx.budgetLedgerEntry.findUnique.mockResolvedValueOnce(null);

    await settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "REGISTRATION_COMPLETED",
      dispatchOutcome: "CONFIRMED",
      now,
    });

    expect(tx.budgetLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        mutationIntentId: intent.id,
        operation: "REGISTRATION_SUBMIT",
        provider: "browser",
        status: "RESERVED",
        writerId: "platform-budget-ledger",
        sourceLane: "VNEXT",
      }),
    }));
    expect(tx.budgetLedgerEntry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "budget-created" }),
      data: expect.objectContaining({ status: "COMMITTED", mutationIntentId: intent.id }),
    }));
    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ budgetReservationId: "budget-created", status: "SETTLED" }),
    }));
  });

  it("settles a previously dispatched intent without erasing its first dispatch evidence", async () => {
    const dispatchedAt = new Date("2026-08-17T12:09:00.000Z");
    const tx = authorityTx({ ...intent, status: "DISPATCHED", dispatchedAt, dispatchReceiptRef: "dispatch:original" });

    await settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "PLACEMENT_COMPLETED",
      dispatchOutcome: "CONFIRMED",
      now,
    });

    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SETTLED", dispatchedAt, dispatchReceiptRef: "dispatch:original" }),
    }));
  });

  it("cancels a prepared intent and releases its budget when dispatch is proven absent", async () => {
    const world = preparedIntentWorld(intent);
    const tx = world.store.client;

    await settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "MUTATION_DISPATCH_NOT_STARTED",
      dispatchOutcome: "NOT_DISPATCHED",
      now,
    });

    expect(tx.placementMutationIntent.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "CANCELLED",
        dispatchedAt: null,
        dispatchReceiptRef: null,
        reconciledAt: now,
      }),
    }));
    expect(tx.budgetLedgerEntry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "RELEASED",
        releasedAt: now,
        usageReceipt: expect.objectContaining({ kind: "MUTATION_DISPATCH_PROVEN_ABSENT", fact: "MUTATION_DISPATCH_NOT_STARTED", costCategory: "other" }),
      }),
    }));
    // In place of the dropped grant-consumption call (see above): even unspent, the authority is consumed.
    const released = [expect.objectContaining({ id: "budget-one", status: "RELEASED", mutationIntentId: intent.id, releasedAt: now, committedAt: null })];
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({
      status: "CANCELLED", dispatchedAt: null, dispatchReceiptRef: null, reconciledAt: now, reconciliationCode: "MUTATION_DISPATCH_NOT_STARTED",
      settlementReceiptRef: currentReceipt("settlement", `${intent.id}:MUTATION_DISPATCH_NOT_STARTED`),
    });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(released);
    // A late confirmed fact can neither revive the cancelled intent nor commit its released budget.
    await expect(settle(world, { factKind: "PLACEMENT_COMPLETED", dispatchOutcome: "CONFIRMED" }, later)).rejects.toThrow("MUTATION_INTENT_SETTLEMENT_CONFLICT");
    expect(world.store.row("placementMutationIntent", intent.id)).toMatchObject({ status: "CANCELLED", dispatchedAt: null });
    expect(world.store.rows("budgetLedgerEntry")).toEqual(released);
    // The cancelled identity stays consumed for the worker's next observation (control: admissible without it). OV-R3a
    // (offline-verification file) covers the same unique-key branch from a scripted CANCELLED row; here the row is the
    // one this cancellation wrote, and the observation is a new one.
    await expect(world.admission.admit(nextPlacementObservation(world))).rejects.toThrow("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
    await expectNextPlacementObservationAdmissible();
  });

  it("refuses to erase dispatch evidence with a late not-dispatched claim", async () => {
    const tx = authorityTx({ ...intent, status: "DISPATCHED", dispatchedAt: now, dispatchReceiptRef: "dispatch:existing" });

    await expect(settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "MUTATION_DISPATCH_NOT_STARTED",
      dispatchOutcome: "NOT_DISPATCHED",
      now,
    })).rejects.toThrow("MUTATION_NOT_DISPATCHED_PROOF_CONFLICT");
    expect(tx.budgetLedgerEntry.updateMany).not.toHaveBeenCalled();
  });

  for (const mismatch of [
    { factKind: "REGISTRATION_COMPLETED", dispatchOutcome: "CONFIRMED" as const },
    { factKind: "PLACEMENT_COMPLETED", dispatchOutcome: "UNCERTAIN" as const },
    { factKind: "PLACEMENT_COMPLETED", dispatchOutcome: "NOT_DISPATCHED" as const },
  ]) {
    it(`rejects ${mismatch.dispatchOutcome.toLowerCase()} settlement when the fact is outside the operation scope`, async () => {
      const tx = authorityTx(intent);

      await expect(settleMutationDispatchTx(tx as never, {
        mutationIntentRef: intent.id,
        runId: intent.runId,
        ...mismatch,
        now,
      })).rejects.toThrow("MUTATION_SETTLEMENT_FACT_SCOPE_MISMATCH");
      expect(tx.budgetLedgerEntry.updateMany).not.toHaveBeenCalled();
      expect(tx.registrationExecutionApprovalConsumption.updateMany).not.toHaveBeenCalled();
    });
  }

  it("rolls back settlement when linked budget authority cannot reach the same terminal state", async () => {
    const tx = authorityTx(intent);
    tx.budgetLedgerEntry.updateMany.mockResolvedValue({ count: 0 });
    tx.budgetLedgerEntry.findUnique.mockResolvedValue({ status: "RELEASED", mutationIntentId: intent.id });

    await expect(settleMutationDispatchTx(tx as never, {
      mutationIntentRef: intent.id,
      runId: intent.runId,
      factKind: "PLACEMENT_COMPLETED",
      dispatchOutcome: "CONFIRMED",
      now,
    })).rejects.toThrow("MUTATION_BUDGET_SETTLEMENT_CONFLICT");
    expect(tx.registrationExecutionApprovalConsumption.updateMany).not.toHaveBeenCalled();
    expect(tx.placementMutationIntent.update).not.toHaveBeenCalled();
  });

});

function authorityTx(currentIntent: {
  id: string;
  runId: string;
  conveyorAttemptId: string;
  fulfillmentRef: string;
  operation: string;
  status: string;
  budgetReservationId: string;
  executionGrantId: string;
  reconciledAt: Date | null;
  dispatchedAt?: Date | null;
  dispatchReceiptRef?: string | null;
  settlementReceiptRef?: string | null;
  reconciliationCode?: string | null;
  siteId?: string;
  targetLinkId?: string | null;
  sourceLane?: string;
  conveyorAttempt?: { status: "RUNNING" | "TERMINAL" };
} | null) {
  return {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: {
      findMany: vi.fn(async () => [{
        id: "work-one",
        runId: "run-terminal",
        eventType: "FULFILLMENT_WORK_REQUESTED",
        writerId: "platform-placement-fulfillment-durable",
        sourceLane: "VNEXT",
        payload: {
          schemaVersion: "fulfillment-work/v1",
          work: { ref: "work-one", fulfillmentRef: "fulfillment-one", kind: "PLACE", generation: 1 },
        },
      }]),
      findFirst: vi.fn(async () => ({
        runId: "run-terminal",
        writerId: "platform-placement-fulfillment-durable",
        sourceLane: "VNEXT",
        payload: {
          schemaVersion: "fulfillment-work-claim/v1",
          workRef: "work-one",
          generation: 1,
          leaseOwner: "worker-one",
          leaseGeneration: 1,
        },
      })),
    },
    placementMutationIntent: {
      findMany: vi.fn(async (_query?: unknown) => currentIntent ? [{
        ...currentIntent,
        conveyorAttempt: currentIntent.conveyorAttempt ?? { status: "RUNNING" },
      }] : []),
      findFirst: vi.fn(async (_query?: unknown) => currentIntent),
      findUnique: vi.fn(async () => currentIntent),
      update: vi.fn(async () => currentIntent),
    },
    budgetLedgerEntry: {
      findMany: vi.fn(async () => [] as Array<{ id: string; intentRef: string; operation: string }>),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => currentIntent ? { status: "COMMITTED", mutationIntentId: currentIntent.id } : null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "budget-created", ...data })),
    },
    registrationExecutionApprovalConsumption: {
      findMany: vi.fn(async () => [] as Array<{ id: string; approvalId: string; runId: string | null; approval: { runId: string | null } }>),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => currentIntent ? { status: "CONSUMED", mutationIntentId: currentIntent.id } : null),
    },
    placementConveyorAttempt: {
      findUnique: vi.fn(async () => null as Record<string, unknown> | null),
    },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => null) },
    placementAttempt: {
      findFirst: vi.fn(async () => null as Record<string, unknown> | null),
    },
    siteAccountCredential: {
      findMany: vi.fn(async () => [] as Array<Record<string, unknown>>),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
}

function canonicalState(value: StructuredPageState): StructuredPageState {
  return { ...value, hashes: canonicalStructuredPageStateHashes(value) };
}

function productionInput(persisted: StructuredPageState, caller: StructuredPageState) {
  const value = input();
  return {
    ...value,
    currentState: caller,
    dispatchEvidence: {
      ...value.dispatchEvidence,
      observationId: persisted.observationId,
      executionStateHash: persisted.hashes.executionStateHash,
      contextGeneration: persisted.session.contextGeneration,
      observedAt: persisted.capturedAt,
    },
  };
}

function productionAdmission(
  value: ReturnType<typeof productionInput>,
  persisted: StructuredPageState,
  siteOverride: Record<string, unknown> = {},
  now = new Date("2026-08-17T12:00:10.000Z"),
  permissionOverride: Record<string, unknown> = {},
  targetOverride: Record<string, unknown> = {},
  proxyLease = true,
  vnext?: {
    contract: unknown;
    approval: Record<string, unknown> | null;
    adapterStatus?: string;
    bindingVersionId?: string | null;
    processWideGates?: boolean;
  },
  projectQuota?: { projectId: string; requiredLinks: number; placementPolicy: "strict_only"; canonicalAccepted: number },
  ownerless = false,
) {
  const effectiveProject = projectQuota ?? { projectId: "project-one", requiredLinks: 20, placementPolicy: "strict_only" as const, canonicalAccepted: 0 };
  const executionAuthorityRef = (value.grant as typeof value.grant & { executionAuthorityRef?: string }).executionAuthorityRef;
  const site = {
    id: value.siteId,
    domain: persisted.site.canonicalHost,
    url: `https://${persisted.site.canonicalHost}`,
    status: "active",
    automationAllowed: true,
    requiresCaptcha: false,
    requiresProxy: false,
    disabledUntil: null,
    permissionSource: "public-registration-reviewed: current terms and operator review",
    humanGateProvenance: [],
    ...siteOverride,
  };
  const approval = {
    id: value.grant.id,
    fulfillmentRef: value.grant.fulfillmentRef,
    runId: value.grant.runId,
    cohortId: value.grant.cohortId,
    siteId: value.grant.siteId,
    targetLinkId: value.grant.targetLinkId,
    operation: value.grant.operations[0],
    releaseSha: value.grant.releaseSha,
    policyRevision: value.grant.policyVersion,
    maxMutations: value.grant.maxMutations,
    maxBudgetUsd: value.grant.maxBudgetUsd,
    scope: { operations: value.grant.operations, allowedOrigins: value.grant.allowedOrigins, targetRef: value.grant.targetRef, ...(executionAuthorityRef ? { executionAuthorityRef } : {}) },
    expiresAt: new Date(value.grant.expiresAt),
    writerId: "platform-execution-grant",
    sourceLane: "VNEXT",
    consumption: null,
  };
  const budget = { ...value.budget, mutationIntentId: null };
  const event = { id: value.dispatchEvidence.eventId, payload: persisted };
  const created = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "intent-one", ...data }));
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: { findFirst: vi.fn(async (query: { where: { id?: string } }) => query.where.id ? event : { id: event.id }) },
    sitePermissionEvidence: { findUnique: vi.fn(async () => ({ ...value.permission, ...permissionOverride })), findFirst: vi.fn(async () => ({ ...value.permission, ...permissionOverride })) },
    registrationExecutionApproval: { findUnique: vi.fn(async () => approval) },
    budgetLedgerEntry: {
      findUnique: vi.fn(async () => budget),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    placementConveyorAttempt: {
      findUnique: vi.fn(async () => ({
        conveyor: {
          projectRun: ownerless ? null : {
            projectId: effectiveProject.projectId,
            project: { requiredLinks: effectiveProject.requiredLinks, placementPolicy: effectiveProject.placementPolicy },
          },
        },
      })),
      findFirst: vi.fn(async (query: { where?: { conveyor?: { projectRun?: unknown } } }) => ownerless && query.where?.conveyor?.projectRun ? null : ({
        id: value.conveyorAttemptId, domain: persisted.site.canonicalHost,
        permissionEvidenceId: value.permission.id,
        route: vnext ? "KNOWN" : "UNKNOWN",
        adapterVersionId: vnext ? "version-one" : null,
        adapterVersion: vnext ? {
          id: "version-one", adapterId: "adapter-one", contract: vnext.contract, vnextApproval: vnext.approval,
          adapter: { id: "adapter-one", type: "exact", status: vnext.adapterStatus ?? "canary" },
          bindings: [{ domain: persisted.site.canonicalHost, adapterId: "adapter-one", adapterVersionId: vnext.bindingVersionId ?? "version-one" }],
        } : null,
      })),
    },
    adapterVersion: { findUnique: vi.fn(async () => vnext ? {
      contract: vnext.contract,
      vnextApproval: vnext.approval,
      adapter: { id: "adapter-one", type: "exact", status: vnext.adapterStatus ?? "canary" },
      bindings: [{ adapterId: "adapter-one", adapterVersionId: vnext.bindingVersionId ?? "version-one" }],
    } : null) },
    site: { findUnique: vi.fn(async () => site) },
    targetLink: { findUnique: vi.fn(async () => ({ ...TARGET_LINK, ...targetOverride })) },
    placementMutationIntent: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async (query: { orderBy?: unknown }) => query.orderBy ? null : null),
      create: created,
    },
    registrationExecutionApprovalConsumption: { create: vi.fn(async () => ({ id: "consumption-one" })) },
    resourceLease: { findFirst: vi.fn(async () => proxyLease ? { id: "proxy-lease-1" } : null) },
    placement: { findMany: vi.fn(async () => []) },
    placementEvidence: {
      findMany: vi.fn(async () => Array.from({ length: effectiveProject.canonicalAccepted }, (_, index) => ({
        id: `canonical-evidence-${index}`,
        placementConveyorAttempts: [{ conveyor: { targetLink: { projectId: effectiveProject.projectId } } }],
      }))),
    },
  };
  const prisma = { $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => callback(tx)) };
  return Reflect.construct(PrismaMutationAdmission, [
    prisma,
    new ConfigService({ VERIFLOW_BUILD_SHA: value.releaseSha }),
    { enabled: (flag: string) => vnext?.processWideGates === false ? flag === "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED" : true },
    () => now,
  ]) as PrismaMutationAdmission;
}

function vnextSemanticContract() {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1" as const,
    exactDomain: "example.test",
    candidateRef: "candidate:one",
    publicEvidenceId: "evidence:one",
    entrypoints: { login: "https://example.test/login", placement: "https://example.test/profile" },
    routes: {
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-submit" },
      ],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function approvedVnext() {
  const contract = vnextSemanticContract();
  return {
    contract,
    approval: {
      revokedAt: null,
      domain: contract.exactDomain,
      contractHash: contract.contractHash,
      candidateRef: contract.candidateRef,
      publicEvidenceId: contract.publicEvidenceId,
    },
  };
}

/**
 * One coherent admission world in the faithful memory store (testing/mutation-authority-memory-store.ts): a RUNNING
 * vnext project run and conveyor for target-one, its leased RUNNING attempt (worker-one, generation 7) on the exact
 * KNOWN adapter version or candidate draft, the active site with its permission evidence, both target links, and the
 * run's latest STRUCTURED_PAGE_STATE. Unlike productionAdmission/evAdmission, every query admission sends is evaluated
 * against these rows, so a refusal below comes from what the code asked for, not from a scripted answer.
 */
function authorityWorld(options: {
  persisted: StructuredPageState;
  route: { kind: "KNOWN"; contract: unknown } | { kind: "CANDIDATE"; contract: { candidateRef: string; candidateHash: string } };
  now: Date;
  eventId?: string;
  config?: ConfigService;
  flags?: unknown;
}) {
  const store = createMutationAuthorityMemoryStore();
  const { persisted, route } = options;
  const domain = persisted.site.canonicalHost;
  const at = (minutes: number) => new Date(options.now.getTime() + minutes * 60_000);
  let clock = options.now;
  let sequence = 0;
  store.seed("project", { id: "project-one", status: "running" });
  store.seed("projectRun", { id: "project-run-one", projectId: "project-one", status: "running", executionOwner: "vnext", executionAdmittedAt: at(-60) });
  store.seed("targetLink", { ...TARGET_LINK, projectId: "project-one" });
  store.seed("targetLink", { id: "target-other", url: "https://other-target.example.test/landing", anchor: "Other", description: null, linkFormat: "plain_url", projectId: "project-one" });
  store.seed("placementConveyor", { id: "conveyor-one", targetLinkId: TARGET_LINK.id, projectRunId: "project-run-one", status: "RUNNING", policy: {} });
  store.seed("site", { id: "site-one", domain, url: `https://${domain}`, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" });
  store.seed("sitePermissionEvidence", { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: at(60), createdAt: at(-60) });
  if (route.kind === "KNOWN") {
    const contract = route.contract as ReturnType<typeof vnextSemanticContract>;
    store.seed("adapter", { id: "adapter-one", type: "exact", status: "canary" });
    store.seed("adapterVersion", { id: "version-one", adapterId: "adapter-one", version: 1, contract });
    store.seed("adapterPlatformBinding", { id: "binding-one", domain, adapterId: "adapter-one", adapterVersionId: "version-one" });
    store.seed("vNextAdapterApproval", { id: "approval-one", adapterVersionId: "version-one", revokedAt: null,
      domain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId });
  } else store.seed("vNextAdapterCandidateDraft", { id: "candidate-one", siteId: "site-one", status: "CANARY_ELIGIBLE", candidateRef: route.contract.candidateRef, contract: route.contract });
  store.seed("placementConveyorAttempt", {
    id: "attempt-one", conveyorId: "conveyor-one", platformRunId: "run-one", siteId: "site-one", domain, status: "RUNNING",
    leaseOwner: "worker-one", leaseGeneration: 7, leaseExpiresAt: at(30), permissionEvidenceId: "permission-one",
    route: route.kind === "KNOWN" ? "KNOWN" : "UNKNOWN",
    blockerDetail: route.kind === "KNOWN"
      ? { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }
      : { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: route.contract.candidateRef, candidateHash: route.contract.candidateHash },
    adapterVersionId: route.kind === "KNOWN" ? "version-one" : null,
  });
  const observe = (observed: StructuredPageState, eventId: string) =>
    store.seed("platformRunEvent", { id: eventId, runId: "run-one", eventType: "STRUCTURED_PAGE_STATE", sequence: ++sequence, payload: observed });
  observe(persisted, options.eventId ?? "event-one");
  return {
    store,
    admission: new PrismaMutationAdmission(store.client as never, options.config, options.flags as never, () => clock),
    /** The worker's next observation becomes the run's latest STRUCTURED_PAGE_STATE and the trusted clock moves to `now`. */
    observeNext(observed: StructuredPageState, eventId: string, now: Date) {
      observe(observed, eventId);
      clock = now;
    },
  };
}

/** The exact refusal message of an admission or settlement, or ADMITTED: when it resolves (so a looped row is named). */
function outcome(promise: Promise<unknown>) {
  return promise.then((value) => `ADMITTED:${JSON.stringify(value).slice(0, 80)}`, (error: unknown) => error instanceof Error ? error.message : String(error));
}

/** The KNOWN-adapter placement world in which productionInput(persisted, persisted) is admissible. */
function knownPlacementWorld() {
  const persisted = canonicalState(state());
  return { ...authorityWorld({ persisted, route: { kind: "KNOWN", contract: vnextSemanticContract() }, now: new Date("2026-08-17T12:00:10.000Z") }), value: productionInput(persisted, persisted) };
}

/** The worker's next observation of the same placement page, 20 minutes after the world's first one. */
function nextPlacementObservation(world: ReturnType<typeof knownPlacementWorld>) {
  const next = canonicalState(state({ observationId: "observation-two", capturedAt: "2026-08-17T12:20:00.000Z" }));
  world.observeNext(next, "event-two", new Date("2026-08-17T12:20:05.000Z"));
  const value = productionInput(next, next);
  return { ...value, dispatchEvidence: { ...value.dispatchEvidence, eventId: "event-two" } };
}

/** Control for the identity refusals: without a prior intent, the very same next observation is admitted. */
async function expectNextPlacementObservationAdmissible() {
  const fresh = knownPlacementWorld();
  await expect(fresh.admission.admit(nextPlacementObservation(fresh))).resolves.toMatchObject({ status: "PREPARED", observationId: "observation-two" });
}

type PreparedIntentFixture = {
  id: string; runId: string; conveyorAttemptId: string; fulfillmentRef: string; operation: string; status: string;
  budgetReservationId: string | null; executionGrantId: string | null; reconciledAt: Date | null; dispatchedAt?: Date | null; dispatchReceiptRef?: string | null;
};

/**
 * A settlement premise stored as admission writes it: the PREPARED intent fixture (with the columns admission fills,
 * identity taken from the world's admissible observation) in a KNOWN placement world, and, unless null, its reservation
 * `budget-one` RESERVED and unbound. Admission and settlement then read and write the same rows.
 */
function preparedIntentWorld(fixture: PreparedIntentFixture, reservation: Record<string, unknown> | null = {}, intentOverrides: Record<string, unknown> = {}) {
  const world = knownPlacementWorld();
  const decision = MutationAdmission.check(world.value);
  if (!decision.allowed) throw new Error(`fixture world is not admissible: ${decision.code}`);
  world.store.seed("placementMutationIntent", {
    ...fixture,
    idempotencyKey: `mutation:${createHash("sha256").update(`${fixture.fulfillmentRef}:${fixture.operation}:1`).digest("hex")}`,
    siteId: "site-one", targetLinkId: TARGET_LINK.id, mutationGeneration: 1, leaseGeneration: 7, leaseOwner: "worker-one", mutationClass: fixture.operation,
    logicalMutationOrdinal: 1, observationId: decision.observationId, currentEvidenceHash: decision.currentEvidenceHash, contextGeneration: decision.contextGeneration,
    subjectRef: decision.subjectRef, targetRef: TARGET_REF, cohortId: "cohort-one", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext",
    ...intentOverrides,
  });
  if (reservation) {
    world.store.seed("budgetLedgerEntry", {
      id: "budget-one", intentRef: fixture.fulfillmentRef, runId: fixture.runId, cohortId: "cohort-one", budgetScopeRef: "cohort-one", operation: fixture.operation,
      provider: "browser", ordinal: 1, policyVersion: "autonomous-vnext", reservationKey: "budget-one", status: "RESERVED", budgetLimitUsd: 0, budgetScopeLimitUsd: 0,
      reservedUsd: 0, reservedAt: new Date("2026-08-17T12:00:10.000Z"), writerId: "platform-budget-ledger", sourceLane: "VNEXT", ...reservation,
    });
  }
  return world;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

function typedField(name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") {
  return { name, source: { kind: "VALUE_REF" as const, valueRef } };
}

function typedLiteral(name: string, value: "0" | "50") {
  return { name, source: { kind: "LITERAL" as const, value } };
}

describe("unchanged candidate vocabulary and staged fallback (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  // The two lines exactly as they stand at base 6bc1b50 (platform-vnext-adapter-candidate-contract.ts:11 and
  // platform-mutation-admission.ts:716). E-mail verification is admitted only by its own declared-shape branch; the
  // candidate vocabulary and the staged-plan fallback must never widen to carry it.
  const BASE_VNEXT_CANDIDATE_INTENTS_LINE = 'export const VNEXT_CANDIDATE_INTENTS = ["NAVIGATION", "NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"] as const;';
  const BASE_STAGED_FALLBACK_LINE = '        && ["LOGIN_SUBMIT", "PLACEMENT_WRITE"].includes(candidateContext.operation)';
  const sourceLines = (file: string) => readFileSync(resolve(__dirname, file), "utf8").split("\n");

  it("keeps VNEXT_CANDIDATE_INTENTS byte-identical to base", () => {
    expect(sourceLines("platform-vnext-adapter-candidate-contract.ts").filter((line) => line.includes("VNEXT_CANDIDATE_INTENTS ="))).toEqual([BASE_VNEXT_CANDIDATE_INTENTS_LINE]);
    expect(VNEXT_CANDIDATE_INTENTS).toEqual(["NAVIGATION", "NON_MUTATING_CONTROL", "REGISTRATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE"]);
  });

  it("keeps the staged-fallback operation list byte-identical to base, and it is the only operation list the candidate fence consults", () => {
    expect(sourceLines("platform-mutation-admission.ts").filter((line) => line.includes(".includes(candidateContext.operation)"))).toEqual([BASE_STAGED_FALLBACK_LINE]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// E-mail verification admission (VERIFLOW-EMAIL-CONFIRMATION-20261024; design section 4.2; LEAD DECISIONS A4, D6,
// D7, D8, D10). Synthetic fixture identities only. The binder is a fake: the real one (P2B) is reached only through
// the admission option, inside the admission transaction, after the intent row exists. The transaction double
// commits the rows a callback created only when the callback resolves, so a refusal visibly rolls them back.
// ---------------------------------------------------------------------------------------------------------------

const EV_DOMAIN = "ev-admission.example.test";
const EV_ORIGIN = `https://${EV_DOMAIN}`;
const EV_NOW = new Date("2026-10-24T12:00:10.000Z");
const EV_ARTIFACT = "0123456789abcdef01234567";
const EV_OTHER_ARTIFACT = "fedcba9876543210fedcba98";
const EV_DOM_REF = `ev:${"e".repeat(64)}` as const;
const EV_COMMIT_REF = `ev:${"c".repeat(64)}` as const;
const EV_MAGIC_ACTION_ID = mailboxMagicLinkVerificationIdentity(EV_ARTIFACT).actionId;

type EvBody = Omit<StructuredPageState, "hashes">;
type EvPatch = (body: EvBody) => EvBody;
type EvControl = StructuredPageState["controls"][number];
type EvAction = StructuredPageState["actions"][number];
type EvRoute = { kind: "CANDIDATE" | "KNOWN"; contract: Record<string, unknown> };

function evState(body: EvBody): StructuredPageState {
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

/** The fresh anchor page the worker re-observes before it binds the link (fixed to "/", D15). */
function evBaseBody(): EvBody {
  return {
    schemaVersion: "structured-page-state/v1", observationId: "observation-ev", capturedAt: "2026-10-24T12:00:00.000Z",
    site: { siteId: "site-one", canonicalHost: EV_DOMAIN, location: { scheme: "https", origin: EV_ORIGIN, path: "/", pathClass: "ROOT", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: EV_DOM_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
  };
}

/** The worker's synthesized magic-link action (browser-structured-page-state.ts bindWorkerMagicLinkVerificationAction). */
function evMagicLinkBody(artifactId = EV_ARTIFACT): EvBody {
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  const body = evBaseBody();
  return {
    ...body,
    actions: [{
      actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: "mailbox-magic-link-verification", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef],
    }],
    evidence: [...body.evidence, { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
}

function evControl(controlId: string, semanticRole: EvControl["semanticRole"], button: boolean, overrides: Partial<EvControl> = {}): EvControl {
  return {
    controlId, surfaceId: "verify-form", kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
    completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [], ...overrides,
  };
}

/** A completed code on the one verification form, with its submit (the worker's OTP page after the fill). */
function evOtpBody(): EvBody {
  const body = evBaseBody();
  return {
    ...body,
    session: { ...body.session, emailVerification: "CODE_AVAILABLE" },
    surfaces: [{ surfaceId: "verify-form", role: "VERIFICATION", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/verify-email", active: true, blockers: [], readiness: { required: 1, satisfied: 1, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EV_COMMIT_REF] } }],
    controls: [evControl("code", "EMAIL_VERIFICATION_CODE", false), evControl("verify", "UNKNOWN", true)],
    actions: [
      { actionId: "fill-code", tool: "FILL", controlId: "code", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FILL:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EV_DOM_REF] },
      { actionId: "submit-code", tool: "CLICK", controlId: "verify", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [EV_DOM_REF, EV_COMMIT_REF] },
    ],
    evidence: [...body.evidence, { ref: EV_COMMIT_REF, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
}

function evEmptyOtpBody(): EvBody {
  const body = evOtpBody();
  return { ...body, surfaces: body.surfaces.map(surface => ({ ...surface, readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false } })), controls: body.controls.map(control => control.semanticRole === "EMAIL_VERIFICATION_CODE" ? { ...control, completion: "EMPTY" as const } : control) };
}

const evSession = (emailVerification: StructuredPageState["session"]["emailVerification"]): EvPatch => (body) => ({ ...body, session: { ...body.session, emailVerification } });
const evMapEv = (patch: Partial<EvAction>): EvPatch => (body) => ({ ...body, actions: body.actions.map((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT" ? { ...action, ...patch } as EvAction : action) });
const evMapControl = (controlId: string, patch: Partial<EvControl>): EvPatch => (body) => ({ ...body, controls: body.controls.map((item) => item.controlId === controlId ? { ...item, ...patch } : item) });
const evMapSurface = (patch: Partial<StructuredPageState["surfaces"][number]>): EvPatch => (body) => ({ ...body, surfaces: body.surfaces.map((item) => ({ ...item, ...patch })) });
const evStage = (value: StructuredPageState["stage"]): EvPatch => (body) => ({ ...body, stage: value });
const evSecondVerification: EvPatch = (body) => ({ ...body, actions: [...body.actions, { actionId: "other-verify", tool: "NAVIGATE", controlId: null, navigationRef: EV_DOM_REF, navigation: { semanticLabel: toSafeAccessibleName("Verify")!, path: "/verify", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true }, valueRef: null, semanticFamily: "NAVIGATION:VERIFY", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [EV_DOM_REF] }] });

/** A form page for the non-verification operations, on the same synthetic site. */
function evFormState(stage: StructuredPageState["stage"], role: "REGISTRATION" | "LOGIN" | "PLACEMENT", fields: Array<["EMAIL" | "PASSWORD" | "LOGIN_IDENTIFIER" | "WEBSITE", string]>, submit: { actionId: string; intent: "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE" }, session: StructuredPageState["session"]) {
  const surfaceId = `${role.toLowerCase()}-form`;
  const control = (controlId: string, semanticRole: string, button: boolean) => evControl(controlId, semanticRole as EvControl["semanticRole"], button, { surfaceId });
  const body = evBaseBody();
  return evState({
    ...body, stage, page: { kind: role === "PLACEMENT" ? "PROFILE" : role, frameworkHints: [], dialogs: [] }, session,
    site: { ...body.site, location: { scheme: "https", origin: EV_ORIGIN, path: `/${role.toLowerCase()}`, pathClass: role === "REGISTRATION" ? "REGISTER" : role === "LOGIN" ? "LOGIN" : "SETTINGS", queryKeys: [] } },
    surfaces: [{ surfaceId, role, formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: `/${role.toLowerCase()}`, active: true, blockers: [], readiness: { required: fields.length, satisfied: fields.length, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EV_DOM_REF] } }],
    controls: [...fields.map(([valueRef, controlId]) => control(controlId, valueRef, false)), control(`${submit.actionId}-control`, "UNKNOWN", true)],
    actions: [
      ...fields.map(([valueRef, controlId]) => ({ actionId: `fill-${controlId}`, tool: "FILL" as const, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: `FIELD:${valueRef}`, derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [EV_DOM_REF] })),
      { actionId: submit.actionId, tool: "CLICK" as const, controlId: `${submit.actionId}-control`, navigationRef: null, navigation: null, valueRef: null, semanticFamily: `COMMIT:${role}`, derivedIntent: submit.intent, evidenceRefs: [EV_DOM_REF] },
    ],
    progress: { businessCheckpoint: role === "REGISTRATION" ? "REGISTRATION_PREFILL_READY" : "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
  });
}

/** The anonymous registration form a candidate's REGISTRATION route admits (as in "other operations are unchanged"). */
function evRegistrationFormState() {
  return evFormState("REGISTERING", "REGISTRATION", [["EMAIL", "email"], ["PASSWORD", "password"]], { actionId: "submit-registration", intent: "REGISTRATION_SUBMIT" },
    { contextGeneration: 2, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" });
}

const EV_REGISTRATION_ROUTE = [
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
  { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
] as const;
const EV_PLACEMENT_ROUTE = [
  { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "FIELD:WEBSITE", evidenceReferenceId: "ref-website" },
  { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "COMMIT:PLACEMENT", evidenceReferenceId: "ref-save" },
] as const;

/** A staged, approved candidate draft (CANARY_ELIGIBLE). ACCOUNT_REQUIRED carries only its REGISTRATION route. */
function evCandidateContract(accountRoute: "ACCOUNT_REQUIRED" | "ACCOUNTLESS", emailVerification?: { shapes: string[] }, domain = EV_DOMAIN) {
  const origin = `https://${domain}`;
  const body = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain: domain, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute, executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-ev", manifestHash: evHex("manifest"), snapshotHash: evHex("snapshot"), aggregatePackageHash: evHex("aggregate"),
      packages: [{ id: "package-ev", packageHash: evHex("package") }], promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: accountRoute === "ACCOUNT_REQUIRED" ? { register: `${origin}/register` } : { placement: `${origin}/profile` },
    routes: accountRoute === "ACCOUNT_REQUIRED" ? { REGISTRATION: EV_REGISTRATION_ROUTE } : { PLACEMENT: EV_PLACEMENT_ROUTE },
    ...(emailVerification ? { emailVerification } : {}),
    unresolvedStages: accountRoute === "ACCOUNTLESS" ? ["PUBLIC_VERIFICATION"] : ["PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${evDigest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${evDigest({ ...body, candidateHash })}` };
}

/** A compiled KNOWN adapter (adapter-identity authority). */
function evKnownContract(accountRoute: "ACCOUNT_REQUIRED" | "ACCOUNTLESS" = "ACCOUNT_REQUIRED") {
  const placement = [
    { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
    { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-submit" },
  ];
  const body = accountRoute === "ACCOUNT_REQUIRED"
    ? {
      schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain: EV_DOMAIN, candidateRef: "candidate:ev", publicEvidenceId: "evidence:ev",
      entrypoints: { login: `${EV_ORIGIN}/login`, placement: `${EV_ORIGIN}/profile` },
      routes: {
        LOGIN: [
          { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
          { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
          { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
        ],
        PLACEMENT: placement,
      },
    }
    : {
      schemaVersion: "vnext-semantic-adapter/v1" as const, exactDomain: EV_DOMAIN, accountRoute: "ACCOUNTLESS" as const, executor: { kind: "SEMANTIC_BROWSER" as const },
      candidateRef: "candidate:ev", publicEvidenceId: "evidence:ev", entrypoints: { placement: `${EV_ORIGIN}/profile` }, routes: { PLACEMENT: placement },
    };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function evDigest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function evHex(value: string) { return createHash("sha256").update(`ev-admission|${value}`).digest("hex"); }

function evAdmission(route: EvRoute, persisted: StructuredPageState, options: { planEvents?: unknown[] } = {}) {
  const calls: string[] = [];
  const committed: Array<Record<string, unknown>> = [];
  let staged: Array<Record<string, unknown>> = [];
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: `intent-ev-${committed.length + staged.length + 1}`, ...data };
    staged.push(row);
    calls.push("create");
    return row;
  });
  const permission = { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date(EV_NOW.getTime() + 3_600_000) };
  const unresolved = new Set(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"]);
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: {
      findFirst: vi.fn(async (query: { where: { id?: string } }) => query.where.id ? { id: "event-ev", payload: persisted } : { id: "event-ev" }),
      findMany: vi.fn(async () => options.planEvents ?? []),
    },
    placementConveyorAttempt: { findFirst: vi.fn(async () => ({
      id: "attempt-one", siteId: "site-one", domain: EV_DOMAIN, permissionEvidenceId: "permission-one", route: route.kind === "KNOWN" ? "KNOWN" : "UNKNOWN",
      blockerDetail: route.kind === "CANDIDATE"
        ? { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: route.contract.candidateRef, candidateHash: route.contract.candidateHash }
        : { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
      adapterVersionId: route.kind === "KNOWN" ? "version-one" : null,
      adapterVersion: route.kind === "KNOWN" ? {
        id: "version-one", adapterId: "adapter-one", contract: route.contract,
        adapter: { id: "adapter-one", type: "exact", status: "production" },
        bindings: [{ domain: EV_DOMAIN, adapterId: "adapter-one", adapterVersionId: "version-one" }],
        vnextApproval: { revokedAt: null, domain: EV_DOMAIN, contractHash: route.contract.contractHash,
          candidateRef: route.contract.candidateRef, publicEvidenceId: route.contract.publicEvidenceId },
      } : null,
      conveyor: { policy: {}, targetLinkId: "target-one", targetLink: { projectId: "project-one" } },
    })) },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => route.kind === "CANDIDATE"
      ? { id: "candidate-one", siteId: "site-one", status: "CANARY_ELIGIBLE", candidateRef: route.contract.candidateRef, contract: route.contract }
      : null) },
    site: { findUnique: vi.fn(async () => ({ id: "site-one", domain: EV_DOMAIN, url: EV_ORIGIN, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" })) },
    targetLink: { findUnique: vi.fn(async () => TARGET_LINK) },
    sitePermissionEvidence: { findUnique: vi.fn(async () => permission), findFirst: vi.fn(async () => permission) },
    placementMutationIntent: {
      findUnique: vi.fn(async (query: { where: { fulfillmentRef_operation_logicalMutationOrdinal: { fulfillmentRef: string; operation: string; logicalMutationOrdinal: number } } }) => {
        const key = query.where.fulfillmentRef_operation_logicalMutationOrdinal;
        return committed.find((row) => row.fulfillmentRef === key.fulfillmentRef && row.operation === key.operation && row.logicalMutationOrdinal === key.logicalMutationOrdinal) ?? null;
      }),
      findFirst: vi.fn(async (query: { where: { fulfillmentRef?: string; operation?: string }; orderBy?: unknown }) => query.orderBy ? null
        : committed.find((row) => row.fulfillmentRef === query.where.fulfillmentRef && row.operation === query.where.operation && unresolved.has(String(row.status))) ?? null),
      create,
    },
  };
  const prisma = { $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => {
    staged = [];
    const result = await callback(tx);
    committed.push(...staged);
    staged = [];
    return result;
  }) };
  return { admission: new PrismaMutationAdmission(prisma as never, undefined, undefined, () => EV_NOW), tx, prisma, create, calls, committed };
}

function evInput(persisted: StructuredPageState, selectedActionId: string, overrides: Partial<MutationAdmissionInput> = {}): MutationAdmissionInput {
  return {
    operation: "EMAIL_VERIFICATION_SUBMIT", workRef: "work-ev", accountRoute: "ACCOUNT_REQUIRED", runId: "run-one", fulfillmentRef: "fulfillment-ev", cohortId: null,
    siteId: "site-one", targetLinkId: null, conveyorAttemptId: "attempt-one", logicalMutationOrdinal: 1, selectedActionId, currentState: persisted,
    dispatchEvidence: { eventId: "event-ev", runId: "run-one", observationId: persisted.observationId, executionStateHash: persisted.hashes.executionStateHash, origin: EV_ORIGIN, contextGeneration: persisted.session.contextGeneration, observedAt: persisted.capturedAt },
    fence: { scope: "FULFILLMENT", leaseId: "attempt-one", ownerId: "worker-one", generation: 7, policyVersion: "lease/v1" },
    now: EV_NOW.toISOString(),
    verificationArtifactRef: EV_ARTIFACT,
    ...overrides,
  };
}

/** A fake binder that records its position among the transaction's writes, and optionally refuses. */
function evBinder(calls: string[], refusal?: Error) {
  return vi.fn<BindEmailVerificationTx>(async () => {
    calls.push("bind");
    if (refusal) throw refusal;
  });
}

async function expectEvConflict(promise: Promise<unknown>, code: EmailVerificationTerminalCode) {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ConflictException);
  expect((error as ConflictException).getStatus()).toBe(409);
  expect((error as ConflictException).message).toBe(code);
  expect(EMAIL_VERIFICATION_TERMINAL_CODES).toContain(code);
}

const EV_CANDIDATE_SHAPE_INVALID_ROWS: ReadonlyArray<readonly [label: string, base: () => EvBody, patch: EvPatch | null, selected: string, ref: string]> = [
  // Accepted by MutationAdmission.check (today's operationActionBinding), refused by the strict CANDIDATE shape.
  ["a magic link presented with another artifact", evMagicLinkBody, null, EV_MAGIC_ACTION_ID, EV_OTHER_ARTIFACT],
  ["a magic link whose navigationRef is not the artifact's", evMagicLinkBody, evMapEv({ navigationRef: EV_DOM_REF }), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link while the session is only PENDING", evMagicLinkBody, evSession("PENDING"), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link announced as a code", evMagicLinkBody, evSession("CODE_AVAILABLE"), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link of another family", evMagicLinkBody, evMapEv({ semanticFamily: "NAVIGATION:VERIFY" }), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link to a real, token-bearing path", evMagicLinkBody, (body) => ({ ...body, actions: body.actions.map((action) => action.navigation ? { ...action, navigation: { ...action.navigation, path: "/verify" } } : action) }), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link with an extra evidence ref", evMagicLinkBody, evMapEv({ evidenceRefs: [mailboxMagicLinkVerificationIdentity(EV_ARTIFACT).evidenceRef, EV_DOM_REF] }), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link whose evidence digest is not the artifact's", evMagicLinkBody, (body) => ({ ...body, evidence: body.evidence.map((item) => item.class === "HISTORICAL_HINT" ? { ...item, digest: `sha256:${"0".repeat(64)}` } : item) }), EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a magic link next to a second verification action", evMagicLinkBody, evSecondVerification, EV_MAGIC_ACTION_ID, EV_ARTIFACT],
  ["a code submit next to a second verification action", evEmptyOtpBody, evSecondVerification, "submit-code", EV_ARTIFACT],
  ["a code submit while the session announces a link", evEmptyOtpBody, evSession("LINK_AVAILABLE"), "submit-code", EV_ARTIFACT],
  ["a code submit on a non-verification surface", evEmptyOtpBody, evMapSurface({ role: "UNKNOWN" }), "submit-code", EV_ARTIFACT],
  ["a code submit already filled before admission", evOtpBody, null, "submit-code", EV_ARTIFACT],
  ["a code submit with a second code field", evEmptyOtpBody, (body) => ({ ...body, controls: [...body.controls, evControl("code-2", "EMAIL_VERIFICATION_CODE", false)] }), "submit-code", EV_ARTIFACT],
  ["a code submit outside any surface", evEmptyOtpBody, evMapControl("verify", { surfaceId: null }), "submit-code", EV_ARTIFACT],
];

const EV_SURFACE_NOT_READY_ROWS: ReadonlyArray<readonly [label: string, base: () => EvBody, patch: EvPatch | null, selected: string]> = [
  // Refused earlier by MutationAdmission.check exactly as at base (plain Error; LEAD DECISIONS D10 keeps it).
  ["a magic link once verified", evMagicLinkBody, evSession("VERIFIED"), EV_MAGIC_ACTION_ID],
  ["a magic link when no verification is required", evMagicLinkBody, evSession("NOT_REQUIRED"), EV_MAGIC_ACTION_ID],
  ["a magic link outside VERIFYING_EMAIL", evMagicLinkBody, evStage("REGISTERING"), EV_MAGIC_ACTION_ID],
  ["a selection that is not the verification action", evMagicLinkBody, null, "other-action"],
  ["a code submit on a disabled control", evOtpBody, evMapControl("verify", { disabled: true }), "submit-code"],
];

describe("e-mail verification admission (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  describe("candidate route: declared, not routed", () => {
    it.each([
      ["MAGIC_LINK"],
      ["MAGIC_LINK", "OTP"],
    ])("admits the worker's magic link for a candidate that declared %j, and binds it inside the admission transaction after the intent row exists", async (...shapes) => {
      const persisted = evState(evMagicLinkBody());
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", { shapes }) }, persisted);
      const binder = evBinder(harness.calls);

      const intent = await harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder });

      expect(intent).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED", observationId: persisted.observationId, fulfillmentRef: "fulfillment-ev" });
      expect(binder).toHaveBeenCalledOnce();
      expect(binder.mock.calls[0]![0]).toBe(harness.tx);
      expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape: "MAGIC_LINK", route: "CANDIDATE" });
      expect(harness.calls).toEqual(["create", "bind"]);
      expect(harness.committed).toEqual([intent]);
      // No route membership and no staged-plan fallback: the declaration is the only authority.
      expect(harness.tx.platformRunEvent.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ["an old draft without a declaration", undefined],
      ["a draft that declared only OTP", { shapes: ["OTP"] }],
    ])("refuses the magic link for %s with VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED before any intent, even with an exact staged plan for the action", async (_label, declaration) => {
      const persisted = evState(evMagicLinkBody());
      const planEvents = [{ payload: { schemaVersion: "adapter-research-plan/v1", workRef: "work-ev", fulfillmentRef: "fulfillment-ev", sourceState: persisted, planned: { source: "DETERMINISTIC", plan: {
        schemaVersion: "typed-execution-plan/v1", planId: "plan-ev", generation: 1, goal: "VERIFIED_PUBLIC",
        basedOn: { observationId: persisted.observationId, executionStateHash: persisted.hashes.executionStateHash, semanticStateHash: persisted.hashes.semanticStateHash },
        planType: "REGISTRATION", nodes: [{ nodeId: "verify-node", kind: "BROWSER_ACTION", actionId: EV_MAGIC_ACTION_ID, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: persisted.hashes.semanticStateHash } }],
        edges: [], exits: [{ from: "verify-node", outcome: "REPLAN", when: ["DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN"] }],
        limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
      }, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } } } }];
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", declaration) }, persisted, { planEvents });
      const binder = evBinder(harness.calls);

      await expectEvConflict(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
      expect(harness.committed).toEqual([]);
      expect(harness.tx.platformRunEvent.findMany).not.toHaveBeenCalled();
    });

    it.each([["MAGIC_LINK", "OTP"], ["OTP"]])("admits the actual empty OTP native form when declared %j", async (...shapes) => {
      const persisted = evState(evEmptyOtpBody());
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", { shapes }) }, persisted);
      const binder = evBinder(harness.calls);
      await expect(harness.admission.admit(evInput(persisted, "submit-code"), { bindEmailVerificationTx: binder })).resolves.toMatchObject({ status: "PREPARED" });
      expect(binder.mock.calls[0]![1]).toMatchObject({ route: "CANDIDATE", shape: "OTP" });
      expect(persisted.surfaces[0]!.readiness).toEqual({ required: 1, satisfied: 0, blocking: 1, commitAvailable: false });
    });

    it.each([undefined, { shapes: ["MAGIC_LINK"] }])("refuses an empty code submit without its OTP declaration %#", async declaration => {
      const persisted = evState(evEmptyOtpBody());
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", declaration) }, persisted);
      const binder = evBinder(harness.calls);
      await expectEvConflict(harness.admission.admit(evInput(persisted, "submit-code"), { bindEmailVerificationTx: binder }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
    });

    it.each(EV_CANDIDATE_SHAPE_INVALID_ROWS)("refuses %s with EMAIL_VERIFICATION_SHAPE_INVALID before any intent", async (_label, base, patch, selected, ref) => {
      const persisted = evState(patch ? patch(base()) : base());
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", { shapes: ["MAGIC_LINK", "OTP"] }) }, persisted);
      const binder = evBinder(harness.calls);

      await expectEvConflict(harness.admission.admit(evInput(persisted, selected, { verificationArtifactRef: ref }), { bindEmailVerificationTx: binder }), "EMAIL_VERIFICATION_SHAPE_INVALID");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
    });

    it.each(EV_SURFACE_NOT_READY_ROWS)("keeps the base refusal OPERATION_SURFACE_NOT_READY (a plain Error, D10) for %s", async (_label, base, patch, selected) => {
      const persisted = evState(patch ? patch(base()) : base());
      const harness = evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", { shapes: ["MAGIC_LINK", "OTP"] }) }, persisted);
      const binder = evBinder(harness.calls);

      const error = await harness.admission.admit(evInput(persisted, selected), { bindEmailVerificationTx: binder }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ConflictException);
      expect((error as Error).message).toBe("OPERATION_SURFACE_NOT_READY");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
    });
  });

  describe("KNOWN route: adapter identity and today's shapes, plus the artifact binding (old-route change for owner sign-off, D7)", () => {
    it.each([
      ["the worker's magic link", evMagicLinkBody, null, EV_MAGIC_ACTION_ID, "MAGIC_LINK"],
      ["a magic link while the session is only PENDING (today's KNOWN rule)", evMagicLinkBody, evSession("PENDING"), EV_MAGIC_ACTION_ID, "MAGIC_LINK"],
      ["a completed code submit on the verification form", evOtpBody, null, "submit-code", "OTP"],
      ["a code submit on a non-verification surface (no new surface requirement, A4)", evOtpBody, evMapSurface({ role: "UNKNOWN" }), "submit-code", "OTP"],
      ["a code submit outside any surface (today's KNOWN rule)", evOtpBody, evMapControl("verify", { surfaceId: null }), "submit-code", "OTP"],
    ] as const)("admits %s with the binding: ref required, binder called in the transaction after the intent row", async (_label, base, patch, selected, shape) => {
      const persisted = evState(patch ? patch(base()) : base());
      const harness = evAdmission({ kind: "KNOWN", contract: evKnownContract() }, persisted);
      const binder = evBinder(harness.calls);

      const intent = await harness.admission.admit(evInput(persisted, selected), { bindEmailVerificationTx: binder });

      expect(intent).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" });
      expect(binder).toHaveBeenCalledOnce();
      expect(binder.mock.calls[0]![0]).toBe(harness.tx);
      expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape, route: "KNOWN" });
      expect(harness.calls).toEqual(["create", "bind"]);
      expect(harness.committed).toEqual([intent]);
    });

    it.each([
      ["another artifact's ref", EV_OTHER_ARTIFACT],
    ])("refuses a KNOWN magic link presented with %s: EMAIL_VERIFICATION_SHAPE_INVALID (new on KNOWN)", async (_label, ref) => {
      const persisted = evState(evMagicLinkBody());
      const harness = evAdmission({ kind: "KNOWN", contract: evKnownContract() }, persisted);
      const binder = evBinder(harness.calls);

      await expectEvConflict(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID, { verificationArtifactRef: ref }), { bindEmailVerificationTx: binder }), "EMAIL_VERIFICATION_SHAPE_INVALID");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
    });
  });

  describe("admission entry: the artifact ref and the binder are required on every route", () => {
    const routes = (): Array<[string, EvRoute]> => [
      ["CANDIDATE", { kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", { shapes: ["MAGIC_LINK"] }) }],
      ["KNOWN", { kind: "KNOWN", contract: evKnownContract() }],
    ];

    it.each(["CANDIDATE", "KNOWN"])("refuses EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED on the %s route without a ref, with a malformed ref, or without a binder, before any transaction", async (name) => {
      const route = routes().find(([label]) => label === name)![1];
      const persisted = evState(evMagicLinkBody());
      for (const [ref, withBinder] of [[undefined, true], ["", true], [EV_ARTIFACT.toUpperCase(), true], [`${EV_ARTIFACT}0`, true], [EV_ARTIFACT, false]] as const) {
        const harness = evAdmission(route, persisted);
        const binder = evBinder(harness.calls);
        const value = evInput(persisted, EV_MAGIC_ACTION_ID, { verificationArtifactRef: ref });
        await expectEvConflict(harness.admission.admit(value, withBinder ? { bindEmailVerificationTx: binder } : {}), "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
        await expectEvConflict(harness.admission.admit(value), "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
        expect(harness.prisma.$transaction).not.toHaveBeenCalled();
        expect(binder).not.toHaveBeenCalled();
      }
    });

    it.each([
      ["observed more than 60 s ago", (body: EvBody) => ({ ...body, capturedAt: "2026-10-24T11:58:00.000Z" }), {}, "CURRENT_DISPATCH_EVIDENCE_STALE"],
      ["presented with another observation than the persisted one", (body: EvBody) => body, { observationId: "observation-other" }, "CURRENT_DISPATCH_EVIDENCE_MISMATCH"],
      ["behind a CAPTCHA blocker", (body: EvBody) => ({ ...body, blockers: [{ code: "CAPTCHA" as const, scope: "PAGE" as const, evidenceRefs: [] }] }), {}, "BLOCKING_CHALLENGE"],
    ] as const)("keeps the base plain-Error refusal first for a magic link %s, even with a ref and a binder (D10): nothing is created or bound", async (_label, patch, evidence, code) => {
      for (const route of routes()) {
        const persisted = evState(patch(evMagicLinkBody()));
        const harness = evAdmission(route[1], persisted);
        const binder = evBinder(harness.calls);
        const value = evInput(persisted, EV_MAGIC_ACTION_ID);
        const error = await harness.admission.admit({ ...value, dispatchEvidence: { ...value.dispatchEvidence, ...evidence } }, { bindEmailVerificationTx: binder }).then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ConflictException);
        expect((error as Error).message).toBe(code);
        expect(harness.create).not.toHaveBeenCalled();
        expect(binder).not.toHaveBeenCalled();
      }
    });

    it.each(["CANDIDATE", "KNOWN"])("rolls the intent back with the transaction when the binder refuses on the %s route: no PREPARED intent remains", async (name) => {
      const route = routes().find(([label]) => label === name)![1];
      const persisted = evState(evMagicLinkBody());
      for (const refusal of [new ConflictException("EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED"), new Error("synthetic-binder-failure")]) {
        const harness = evAdmission(route, persisted);
        const binder = evBinder(harness.calls, refusal);

        await expect(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder })).rejects.toBe(refusal);
        expect(harness.calls).toEqual(["create", "bind"]);
        expect(binder.mock.calls[0]![0]).toBe(harness.tx);
        expect(harness.committed).toEqual([]);
      }
    });

    it.each([
      ["an ACCOUNTLESS candidate", { kind: "CANDIDATE" as const, contract: evCandidateContract("ACCOUNTLESS") }],
      ["an ACCOUNTLESS KNOWN adapter", { kind: "KNOWN" as const, contract: evKnownContract("ACCOUNTLESS") }],
    ])("refuses any e-mail verification on %s with EMAIL_VERIFICATION_OWNERSHIP_INVALID before any intent", async (_label, route) => {
      for (const [body, selected] of [[evMagicLinkBody(), EV_MAGIC_ACTION_ID], [evOtpBody(), "submit-code"]] as const) {
        const persisted = evState(body);
        const harness = evAdmission(route, persisted);
        const binder = evBinder(harness.calls);

        await expectEvConflict(harness.admission.admit(evInput(persisted, selected, { accountRoute: "ACCOUNTLESS" }), { bindEmailVerificationTx: binder }), "EMAIL_VERIFICATION_OWNERSHIP_INVALID");
        expect(harness.create).not.toHaveBeenCalled();
        expect(binder).not.toHaveBeenCalled();
      }
    });
  });

  describe("other operations are unchanged", () => {
    const registration = () => evFormState("REGISTERING", "REGISTRATION", [["EMAIL", "email"], ["PASSWORD", "password"]], { actionId: "submit-registration", intent: "REGISTRATION_SUBMIT" },
      { contextGeneration: 2, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" });
    const login = () => evFormState("LOGGING_IN", "LOGIN", [["LOGIN_IDENTIFIER", "login"], ["PASSWORD", "password"]], { actionId: "submit-login", intent: "LOGIN_SUBMIT" },
      { contextGeneration: 4, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "VERIFIED" });
    const placement = () => evFormState("PLACING", "PLACEMENT", [["WEBSITE", "website"]], { actionId: "save-website", intent: "PLACEMENT_WRITE" },
      { contextGeneration: 5, mode: "AUTHENTICATED_READONLY", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED" });
    const stagedPlan = (persisted: StructuredPageState, planType: "LOGIN" | "REGISTRATION", actionId: string) => ({ payload: {
      schemaVersion: "adapter-research-plan/v1", workRef: "work-ev", fulfillmentRef: "fulfillment-ev", sourceState: persisted,
      planned: { source: "DETERMINISTIC", plan: {
        schemaVersion: "typed-execution-plan/v1", planId: `plan-${planType.toLowerCase()}`, generation: 1, goal: "VERIFIED_PUBLIC",
        basedOn: { observationId: persisted.observationId, executionStateHash: persisted.hashes.executionStateHash, semanticStateHash: persisted.hashes.semanticStateHash },
        planType, nodes: [{ nodeId: "submit-node", kind: "BROWSER_ACTION", actionId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: persisted.hashes.semanticStateHash } }],
        edges: [], exits: [{ from: "submit-node", outcome: "REPLAN", when: ["DISPATCH_CONFIRMED", "DISPATCH_UNCERTAIN"] }],
        limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
      }, metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } },
    } });
    const declared = () => evCandidateContract("ACCOUNT_REQUIRED", { shapes: ["MAGIC_LINK"] });

    it.each([
      ["REGISTRATION_SUBMIT through the declared candidate's REGISTRATION route", { kind: "CANDIDATE" as const, contract: declared() }, registration, "submit-registration", [] as unknown[]],
      ["LOGIN_SUBMIT through the staged-plan fallback", { kind: "CANDIDATE" as const, contract: declared() }, login, "submit-login", ["LOGIN"]],
      ["PLACEMENT_WRITE on a KNOWN adapter", { kind: "KNOWN" as const, contract: evKnownContract() }, placement, "save-website", [] as unknown[]],
    ])("admits %s exactly as before: no ref needed, the binder option is never called and a stray ref is ignored", async (_label, route, build, selected, plan) => {
      const persisted = build();
      const operation = persisted.actions.find((action) => action.actionId === selected)!.derivedIntent as MutationAdmissionInput["operation"];
      const planEvents = plan.length ? [stagedPlan(persisted, "LOGIN", selected)] : [];
      for (const ref of [undefined, EV_ARTIFACT]) {
        const harness = evAdmission(route, persisted, { planEvents });
        const binder = evBinder(harness.calls);
        const value = evInput(persisted, selected, { operation, verificationArtifactRef: ref, targetLinkId: operation === "PLACEMENT_WRITE" ? "target-one" : null });
        await expect(harness.admission.admit(value, { bindEmailVerificationTx: binder })).resolves.toMatchObject({ operation, status: "PREPARED" });
        await expect(evAdmission(route, persisted, { planEvents }).admission.admit(value)).resolves.toMatchObject({ operation, status: "PREPARED" });
        expect(binder).not.toHaveBeenCalled();
        expect(harness.calls).toEqual(["create"]);
      }
    });
  });
});

describe("mutation authority memory store (harness fidelity for the cases above)", () => {
  it("evaluates nested relation filters, NULL checks and instants the way the Prisma query means them", async () => {
    const world = knownPlacementWorld();
    const attempt = (conveyor: Record<string, unknown>, leaseExpiresAt: Date) => world.store.client.placementConveyorAttempt.findFirst({
      where: { id: "attempt-one", leaseExpiresAt: { gt: leaseExpiresAt }, conveyor: { status: "RUNNING", ...conveyor, projectRun: { executionOwner: "vnext", executionAdmittedAt: { not: null }, project: { status: { in: ["queued", "running"] } } } } },
      select: { id: true, conveyor: { select: { targetLinkId: true, targetLink: { select: { projectId: true } } } } },
    });
    const leaseExpiresAt = world.store.row("placementConveyorAttempt", "attempt-one")!.leaseExpiresAt as Date;

    await expect(attempt({ targetLinkId: TARGET_LINK.id }, new Date(leaseExpiresAt.getTime() - 1)))
      .resolves.toEqual({ id: "attempt-one", conveyor: { targetLinkId: TARGET_LINK.id, targetLink: { projectId: "project-one" } } });
    await expect(attempt({ targetLinkId: undefined }, new Date(leaseExpiresAt.getTime() - 1))).resolves.toMatchObject({ id: "attempt-one" });
    await expect(attempt({ targetLinkId: "target-other" }, new Date(leaseExpiresAt.getTime() - 1))).resolves.toBeNull();
    await expect(attempt({ targetLinkId: TARGET_LINK.id }, leaseExpiresAt)).resolves.toBeNull();
    world.store.patch("projectRun", "project-run-one", { executionAdmittedAt: null });
    await expect(attempt({ targetLinkId: TARGET_LINK.id }, new Date(leaseExpiresAt.getTime() - 1))).resolves.toBeNull();
  });

  it("enforces the schema's unique keys, allows repeated NULLs, and rolls a throwing transaction back", async () => {
    const world = preparedIntentWorld({
      id: "intent-one", runId: "run-one", conveyorAttemptId: "attempt-one", fulfillmentRef: "fulfillment-one", operation: "PLACEMENT_WRITE", status: "PREPARED",
      budgetReservationId: null, executionGrantId: null, reconciledAt: null,
    }, null);
    const sibling = { ...world.store.row("placementMutationIntent", "intent-one")!, id: "intent-two", idempotencyKey: "mutation:other", mutationGeneration: 2 };

    await expect(world.store.client.placementMutationIntent.create({ data: sibling })).rejects.toMatchObject({ code: "P2002" });
    await expect(world.store.client.placementMutationIntent.create({ data: { ...sibling, logicalMutationOrdinal: 2 } })).resolves.toMatchObject({ id: "intent-two", executionGrantId: null });
    await expect(world.store.client.$transaction(async (tx) => {
      await tx.placementMutationIntent.update({ where: { id: "intent-two" }, data: { status: "CANCELLED" } });
      throw new Error("synthetic-rollback");
    })).rejects.toThrow("synthetic-rollback");
    expect(world.store.row("placementMutationIntent", "intent-two")).toMatchObject({ status: "PREPARED" });
  });

  it("fails loudly on a query it does not model instead of answering it", async () => {
    const world = knownPlacementWorld();

    await expect(world.store.client.placementMutationIntent.findFirst({ where: { status: { contains: "PREP" } } })).rejects.toThrow("unsupported filter operator");
    await expect(world.store.client.placementMutationIntent.findUnique({ where: { status: "PREPARED" } })).rejects.toThrow("needs a unique key");
    expect((world.store.client as unknown as Record<string, unknown>).unmodelledModel).toBeUndefined();
  });
});

// C4 (Root3498): across runs, a second PLACEMENT_WRITE for the same site and target link is refused while ANOTHER run holds
// an unresolved one. Evaluated by the faithful memory store (where clauses are evaluated against the seeded rows, so a
// widened or narrowed filter changes the outcome). The PostgreSQL index behaviour itself is not exercised here.
describe("C4 cross-run unresolved PLACEMENT_WRITE guard", () => {
  const otherRunIntent = (over: Record<string, unknown> = {}) => ({
    id: "intent-other-run", idempotencyKey: "mutation:other-run", runId: "run-other", conveyorAttemptId: "attempt-other", siteId: "site-one", targetLinkId: "target-one",
    mutationGeneration: 1, fulfillmentRef: "fulfillment-other", operation: "PLACEMENT_WRITE", logicalMutationOrdinal: 1, status: "PREPARED", sourceLane: "VNEXT", ...over,
  });
  async function admitWith(seed: Record<string, unknown> | null) {
    const world = knownPlacementWorld();
    if (seed) world.store.seed("placementMutationIntent", seed);
    return { world, result: await outcome(world.admission.admit(world.value)) };
  }

  it("control: with no other intent the placement write is admitted", async () => {
    const { world, result } = await admitWith(null);
    expect(result).toMatch(/^ADMITTED:/u);
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
  });

  it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("refuses (409, typed) while another run holds a %s write for the same site and target, creating nothing", async (status) => {
    const world = knownPlacementWorld();
    world.store.seed("placementMutationIntent", otherRunIntent({ status }));
    const refusal = await world.admission.admit(world.value).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as Error).message).toBe("UNRESOLVED_PLACEMENT_WRITE_OTHER_RUN");
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
  });

  // A fresh project copies the target server-side: another TargetLink row, same URL (TARGET_LINK.url), same site.
  const copiedTarget = (id = "target-copy", url = TARGET_LINK.url) => ({ id, url, anchor: "Target", description: null, linkFormat: "plain_url", projectId: "project-two" });
  async function admitWithCopy(seed: Record<string, unknown>, copy = copiedTarget()) {
    const world = knownPlacementWorld();
    world.store.seed("targetLink", copy);
    world.store.seed("placementMutationIntent", seed);
    return { world, result: await outcome(world.admission.admit(world.value)) };
  }

  it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("refuses (409, typed) while another run holds a %s write for the same site on another target row with the same URL", async (status) => {
    const { world, result } = await admitWithCopy(otherRunIntent({ targetLinkId: "target-copy", status }));
    expect(result).toBe("UNRESOLVED_PLACEMENT_WRITE_OTHER_RUN");
    expect(world.store.rows("placementMutationIntent")).toHaveLength(1);
  });

  it.each(["SETTLED", "CANCELLED"])("allows the write over a same-URL copy's resolved (%s) history", async (status) => {
    const { result } = await admitWithCopy(otherRunIntent({ targetLinkId: "target-copy", status }));
    expect(result).toMatch(/^ADMITTED:/u);
  });

  it("allows the write when the same-URL copy's unresolved write is on another site", async () => {
    const { result } = await admitWithCopy(otherRunIntent({ targetLinkId: "target-copy", siteId: "site-two" }));
    expect(result).toMatch(/^ADMITTED:/u);
  });

  it("allows the write when the other target row on the same site has a different URL (also differing only by path)", async () => {
    for (const url of ["https://other-target.example.test/landing", `${TARGET_LINK.url}-two`]) {
      const { result } = await admitWithCopy(otherRunIntent({ targetLinkId: "target-copy-diff" }), copiedTarget("target-copy-diff", url));
      expect(result).toMatch(/^ADMITTED:/u);
    }
  });

  it("an intent without a target row (null targetLinkId) never matches the URL branch", async () => {
    const { result } = await admitWithCopy(otherRunIntent({ targetLinkId: null }));
    expect(result).toMatch(/^ADMITTED:/u);
  });

  it.each(["SETTLED", "CANCELLED"])("allows the write when the other run's write is resolved (%s history never blocks)", async (status) => {
    const { world, result } = await admitWith(otherRunIntent({ status }));
    expect(result).toMatch(/^ADMITTED:/u);
    expect(world.store.rows("placementMutationIntent")).toHaveLength(2);
  });

  it.each([
    ["another site", { siteId: "site-two" }],
    ["another target link", { targetLinkId: "target-other" }],
    ["another operation", { operation: "LOGIN_SUBMIT" }],
  ])("is not blocked by an unresolved write of %s", async (_label, over) => {
    const { result } = await admitWith(otherRunIntent(over));
    expect(result).toMatch(/^ADMITTED:/u);
  });

  it("the same run keeps its existing per-fulfillment refusal (not the cross-run one)", async () => {
    const { result } = await admitWith(otherRunIntent({ id: "intent-own", idempotencyKey: "mutation:own", runId: "run-one", fulfillmentRef: "fulfillment-one", logicalMutationOrdinal: 2, conveyorAttemptId: "attempt-one", status: "DISPATCHED" }));
    expect(result).toBe("UNRESOLVED_MUTATION_PRESENT");
  });

  it("an unresolved write of the same run under another fulfillment is not cross-run (run-scoped behaviour unchanged)", async () => {
    const { result } = await admitWith(otherRunIntent({ id: "intent-own-2", idempotencyKey: "mutation:own-2", runId: "run-one", fulfillmentRef: "fulfillment-earlier", status: "RECONCILIATION_REQUIRED" }));
    expect(result).toMatch(/^ADMITTED:/u);
  });
});


describe("Family 11 ACTIVATION_ONLY: the one narrow alternative authority for a CANDIDATE magic link (served activationCapabilityDeclared)", () => {
  const RELEASE = "a".repeat(40);
  const ACTIVATION_POLICY = {
    accountRecovery: { credentialId: "credential-one", mode: "ACTIVATION_ONLY", reservationLifecycleId: "lifecycle-one" },
    accountActivationAuthorization: { id: "activation-one", releaseSha: RELEASE },
  };
  /** The shared candidate harness with only the conveyor policy replaced (everything else, candidate included, as is). */
  function withPolicy(harness: ReturnType<typeof evAdmission>, policy: Record<string, unknown>) {
    const original = harness.tx.placementConveyorAttempt.findFirst.getMockImplementation()!;
    harness.tx.placementConveyorAttempt.findFirst.mockImplementation(async (...args: Parameters<typeof original>) => {
      const attempt = await original(...args);
      return { ...attempt, conveyor: { ...attempt.conveyor, policy: policy as typeof attempt.conveyor.policy } };
    });
    return harness;
  }

  it("declares the capability only for an ACTIVATION_ONLY marker carrying exactly its activation fence", () => {
    expect(activationCapabilityDeclared(ACTIVATION_POLICY)).toBe(true);
    expect(activationCapabilityDeclared({ accountRecovery: ACTIVATION_POLICY.accountRecovery })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "r", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ accountRecovery: { credentialId: "c", mode: "ACCOUNT_ONLY" }, accountActivationAuthorization: { id: "r", releaseSha: RELEASE } })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountActivationAuthorization: { id: "r", releaseSha: "bad" } })).toBe(false);
    expect(activationCapabilityDeclared({ ...ACTIVATION_POLICY, accountRecovery: { ...ACTIVATION_POLICY.accountRecovery, extra: true } })).toBe(false);
    expect(activationCapabilityDeclared({})).toBe(false);
    expect(activationCapabilityDeclared(null)).toBe(false);
  });

  it.each([
    ["an old draft without a declaration", undefined],
    ["a draft that declared only OTP", { shapes: ["OTP"] }],
  ])("admits the worker's magic link for %s when the conveyor carries the activation capability, through main's shape and route checks", async (_label, declaration) => {
    const persisted = evState(evMagicLinkBody());
    const harness = withPolicy(evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", declaration) }, persisted), ACTIVATION_POLICY);
    const binder = evBinder(harness.calls);

    const intent = await harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder });

    expect(intent).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" });
    expect(binder).toHaveBeenCalledOnce();
    expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape: "MAGIC_LINK", route: "CANDIDATE" });
    expect(harness.calls).toEqual(["create", "bind"]);
  });

  it.each([
    ["no fence (marker only)", { accountRecovery: ACTIVATION_POLICY.accountRecovery }],
    ["a reauthorization fence beside it", { ...ACTIVATION_POLICY, accountRecoveryReauthorization: { id: "r", releaseSha: RELEASE } }],
    ["an ACCOUNT_ONLY marker with an activation fence", { accountRecovery: { credentialId: "credential-one", mode: "ACCOUNT_ONLY" }, accountActivationAuthorization: { id: "activation-one", releaseSha: RELEASE } }],
    ["a malformed fence", { ...ACTIVATION_POLICY, accountActivationAuthorization: { id: "activation-one", releaseSha: "short" } }],
  ])("keeps VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED for an undeclared magic link with %s", async (_label, policy) => {
    const persisted = evState(evMagicLinkBody());
    const harness = withPolicy(evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", undefined) }, persisted), policy);
    const binder = evBinder(harness.calls);
    await expectEvConflict(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
    expect(harness.create).not.toHaveBeenCalled();
    expect(binder).not.toHaveBeenCalled();
  });

  it("never admits a code by the activation capability: an undeclared empty OTP form stays NOT_DECLARED", async () => {
    const persisted = evState(evEmptyOtpBody());
    const harness = withPolicy(evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", undefined) }, persisted), ACTIVATION_POLICY);
    const binder = evBinder(harness.calls);
    await expectEvConflict(harness.admission.admit(evInput(persisted, "submit-code"), { bindEmailVerificationTx: binder }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
    expect(harness.create).not.toHaveBeenCalled();
  });

  it.each(EV_CANDIDATE_SHAPE_INVALID_ROWS)("keeps main's shape rule first under the capability: %s is EMAIL_VERIFICATION_SHAPE_INVALID", async (_label, base, patch, selected, ref) => {
    const persisted = evState(patch ? patch(base()) : base());
    const harness = withPolicy(evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", undefined) }, persisted), ACTIVATION_POLICY);
    const binder = evBinder(harness.calls);
    await expectEvConflict(harness.admission.admit(evInput(persisted, selected, { verificationArtifactRef: ref }), { bindEmailVerificationTx: binder }), "EMAIL_VERIFICATION_SHAPE_INVALID");
    expect(harness.create).not.toHaveBeenCalled();
    expect(binder).not.toHaveBeenCalled();
  });

  it("keeps the candidate validity check: a candidate that is no longer CANARY_ELIGIBLE refuses before the capability is consulted", async () => {
    const persisted = evState(evMagicLinkBody());
    const harness = withPolicy(evAdmission({ kind: "CANDIDATE", contract: evCandidateContract("ACCOUNT_REQUIRED", undefined) }, persisted), ACTIVATION_POLICY);
    const original = harness.tx.vNextAdapterCandidateDraft.findUnique.getMockImplementation()!;
    harness.tx.vNextAdapterCandidateDraft.findUnique.mockImplementation(async (...args: Parameters<typeof original>) => ({ ...(await original(...args))!, status: "REJECTED" }));
    const binder = evBinder(harness.calls);
    await expect(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder })).rejects.toThrow("VNEXT_CANDIDATE_ROUTE_INVALID");
    expect(harness.create).not.toHaveBeenCalled();
    expect(binder).not.toHaveBeenCalled();
  });
});

import { parseVNextSemanticAdapter as rcParseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";
import { LOGIN_EMAIL_CONFIRMATION_SUBMIT as RC_LOGIN_EMAIL_CONFIRMATION_SUBMIT } from "./platform-mutation-admission";

/**
 * Read compatibility, served adapter rows (RULINGS.md section 4): when the KNOWN adapter's stored contract carries the
 * served `emailVerification { declared, proven }`, an EMAIL_VERIFICATION_SUBMIT must pass main's KNOWN rule AND the
 * served gate (the shape is in `proven`, else VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN). A contract without the field
 * keeps main's rule alone: the served VNEXT_ADAPTER_EMAIL_VERIFICATION_RECERTIFICATION_REQUIRED is not ported (R1).
 */
describe("RC: KNOWN e-mail verification on a served adapter row (stored emailVerification)", () => {
  /** evKnownContract() as the served compiler wrote it: explicit account route and executor, a registration route that
   * fills EMAIL, and the declaration, all inside the served contract hash. */
  function evServedKnownContract(emailVerification: { declared: string[]; proven: string[] }) {
    const { contractHash: _mainHash, ...main } = evKnownContract();
    const body = {
      ...main, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
      entrypoints: { register: `${EV_ORIGIN}/register`, ...main.entrypoints },
      routes: { REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "registration-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" },
      ], ...main.routes },
      emailVerification,
    };
    return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
  }
  const BOTH = ["MAGIC_LINK", "OTP"];
  const magic = () => [evState(evMagicLinkBody()), EV_MAGIC_ACTION_ID] as const;
  const otp = () => [evState(evOtpBody()), "submit-code"] as const;
  async function expectNotProven(harness: ReturnType<typeof evAdmission>, binder: ReturnType<typeof evBinder>, promise: Promise<unknown>) {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe("VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN");
    expect(harness.create).not.toHaveBeenCalled();
    expect(binder).not.toHaveBeenCalled();
    expect(harness.committed).toEqual([]);
  }

  it("builds served rows that parse as stored, each carrying its declaration", () => {
    for (const declaration of [{ declared: [], proven: [] }, { declared: BOTH, proven: ["MAGIC_LINK"] }, { declared: BOTH, proven: BOTH }]) {
      const stored = evServedKnownContract(declaration);
      expect(rcParseVNextSemanticAdapter(stored)).toMatchObject({ contractHash: stored.contractHash, emailVerification: declaration });
    }
    expect(rcParseVNextSemanticAdapter(evKnownContract())).not.toHaveProperty("emailVerification");
  });

  it.each([
    ["proven MAGIC_LINK", { declared: BOTH, proven: ["MAGIC_LINK"] }, ["MAGIC_LINK"]],
    ["proven OTP", { declared: BOTH, proven: ["OTP"] }, ["OTP"]],
    ["proven both", { declared: BOTH, proven: BOTH }, BOTH],
    ["an empty declaration", { declared: [], proven: [] }, []],
    ["declared MAGIC_LINK, proven nothing", { declared: ["MAGIC_LINK"], proven: [] }, []],
  ])("%s: admits exactly the proven shapes, refuses the others with VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN before any intent", async (_label, declaration, admitted) => {
    for (const [shape, build] of [["MAGIC_LINK", magic], ["OTP", otp]] as const) {
      const [persisted, selected] = build();
      const harness = evAdmission({ kind: "KNOWN", contract: evServedKnownContract(declaration) }, persisted);
      const binder = evBinder(harness.calls);
      const admit = harness.admission.admit(evInput(persisted, selected), { bindEmailVerificationTx: binder });
      if ((admitted as readonly string[]).includes(shape)) {
        const intent = await admit;
        expect(intent).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" });
        expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape, route: "KNOWN" });
        expect(harness.calls).toEqual(["create", "bind"]);
      } else {
        await expectNotProven(harness, binder, admit);
      }
    }
  });

  it("keeps main's rule alone for a contract without the field: both shapes admitted, no recertification refusal (R1)", async () => {
    for (const [shape, build] of [["MAGIC_LINK", magic], ["OTP", otp]] as const) {
      const [persisted, selected] = build();
      const harness = evAdmission({ kind: "KNOWN", contract: evKnownContract() }, persisted);
      const binder = evBinder(harness.calls);
      const intent = await harness.admission.admit(evInput(persisted, selected), { bindEmailVerificationTx: binder });
      expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape, route: "KNOWN" });
    }
  });

  it("checks main's KNOWN shape rule first: another artifact's ref is EMAIL_VERIFICATION_SHAPE_INVALID even when MAGIC_LINK is proven or not", async () => {
    for (const declaration of [{ declared: BOTH, proven: ["MAGIC_LINK"] }, { declared: [], proven: [] }]) {
      const persisted = evState(evMagicLinkBody());
      const harness = evAdmission({ kind: "KNOWN", contract: evServedKnownContract(declaration) }, persisted);
      const binder = evBinder(harness.calls);
      await expectEvConflict(harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID, { verificationArtifactRef: EV_OTHER_ARTIFACT }), { bindEmailVerificationTx: binder }), "EMAIL_VERIFICATION_SHAPE_INVALID");
      expect(harness.create).not.toHaveBeenCalled();
      expect(binder).not.toHaveBeenCalled();
    }
  });

  it("adds no new shape requirement: a proven OTP code submit outside any surface is admitted as main's KNOWN rule admits it", async () => {
    const persisted = evState(evMapControl("verify", { surfaceId: null })(evOtpBody()));
    const harness = evAdmission({ kind: "KNOWN", contract: evServedKnownContract({ declared: BOTH, proven: ["OTP"] }) }, persisted);
    const binder = evBinder(harness.calls);
    await expect(harness.admission.admit(evInput(persisted, "submit-code"), { bindEmailVerificationTx: binder })).resolves.toMatchObject({ status: "PREPARED" });
    expect(binder.mock.calls[0]![1]).toMatchObject({ shape: "OTP", route: "KNOWN" });
  });

  describe("a KNOWN-route ACTIVATION_ONLY conveyor (family 11) passes the same gate", () => {
    const ACTIVATION_POLICY = {
      accountRecovery: { credentialId: "credential-one", mode: "ACTIVATION_ONLY", reservationLifecycleId: "lifecycle-one" },
      accountActivationAuthorization: { id: "activation-one", releaseSha: "a".repeat(40) },
    };
    function withActivationPolicy(harness: ReturnType<typeof evAdmission>) {
      const original = harness.tx.placementConveyorAttempt.findFirst.getMockImplementation()!;
      harness.tx.placementConveyorAttempt.findFirst.mockImplementation(async (...args: Parameters<typeof original>) => {
        const attempt = await original(...args);
        return { ...attempt, conveyor: { ...attempt.conveyor, policy: ACTIVATION_POLICY as typeof attempt.conveyor.policy } };
      });
      return harness;
    }

    it.each([
      ["a main row without the field (main's KNOWN rule alone)", () => evKnownContract(), true],
      ["a served row that proved MAGIC_LINK", () => evServedKnownContract({ declared: BOTH, proven: ["MAGIC_LINK"] }), true],
      ["a served row that proved only OTP", () => evServedKnownContract({ declared: BOTH, proven: ["OTP"] }), false],
      ["a served row with an empty declaration", () => evServedKnownContract({ declared: [], proven: [] }), false],
    ])("magic link on %s", async (_label, contract, admitted) => {
      expect(activationCapabilityDeclared(ACTIVATION_POLICY)).toBe(true);
      const persisted = evState(evMagicLinkBody());
      const harness = withActivationPolicy(evAdmission({ kind: "KNOWN", contract: contract() }, persisted));
      const binder = evBinder(harness.calls);
      const admit = harness.admission.admit(evInput(persisted, EV_MAGIC_ACTION_ID), { bindEmailVerificationTx: binder });
      if (admitted) {
        const intent = await admit;
        expect(binder.mock.calls[0]![1]).toEqual({ mutationIntentRef: intent.id, shape: "MAGIC_LINK", route: "KNOWN" });
      } else {
        // The activation capability is a CANDIDATE-route authority only; on KNOWN it never stands in for `proven`.
        await expectNotProven(harness, binder, admit);
      }
    });
  });

  describe("other operations are unaffected by the stored declaration", () => {
    const placement = () => evFormState("PLACING", "PLACEMENT", [["WEBSITE", "website"]], { actionId: "save-website", intent: "PLACEMENT_WRITE" },
      { contextGeneration: 5, mode: "AUTHENTICATED_READONLY", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED" });
    it.each([
      ["no field", () => evKnownContract()],
      ["an empty declaration", () => evServedKnownContract({ declared: [], proven: [] })],
    ])("PLACEMENT_WRITE on a KNOWN adapter with %s is admitted exactly as before; the binder is never called", async (_label, contract) => {
      const persisted = placement();
      const harness = evAdmission({ kind: "KNOWN", contract: contract() }, persisted);
      const binder = evBinder(harness.calls);
      const value = evInput(persisted, "save-website", { operation: "PLACEMENT_WRITE", verificationArtifactRef: undefined, targetLinkId: "target-one" });
      await expect(harness.admission.admit(value, { bindEmailVerificationTx: binder })).resolves.toMatchObject({ operation: "PLACEMENT_WRITE", status: "PREPARED" });
      expect(binder).not.toHaveBeenCalled();
      expect(harness.calls).toEqual(["create"]);
    });

    it("LOGIN_EMAIL_CONFIRMATION_SUBMIT reaches the same outcome with or without the stored declaration", async () => {
      const outcome = async (contract: Record<string, unknown>) => {
        const persisted = evState(evOtpBody());
        const harness = evAdmission({ kind: "KNOWN", contract }, persisted);
        const bindLoginEmailConfirmationTx = vi.fn(async () => { harness.calls.push("bind-login-confirmation"); });
        const value = evInput(persisted, "submit-code", { operation: RC_LOGIN_EMAIL_CONFIRMATION_SUBMIT });
        const result = await harness.admission.admit(value, { bindLoginEmailConfirmationTx } as never)
          .then((intent) => ({ ok: true as const, operation: (intent as { operation: string }).operation, status: (intent as { status: string }).status }), (error: unknown) => ({ ok: false as const, error: (error as Error).message }));
        return { result, calls: harness.calls };
      };
      const main = await outcome(evKnownContract());
      expect(main.result).toEqual({ ok: true, operation: RC_LOGIN_EMAIL_CONFIRMATION_SUBMIT, status: "PREPARED" });
      for (const declaration of [{ declared: [], proven: [] }, { declared: BOTH, proven: ["MAGIC_LINK"] }]) {
        expect(await outcome(evServedKnownContract(declaration))).toEqual(main);
      }
    });
  });
});
