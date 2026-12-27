import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { computeStructuredPageStateHashes, mailboxMagicLinkVerificationIdentity, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import {
  buildTargetLinkRef,
  canonicalStructuredPageStateHashes,
  InMemoryMutationAdmission,
  PrismaMutationAdmission,
  type MutationAdmissionInput,
} from "./platform-mutation-admission";
import { stableSerialize } from "./platform-domain";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "./platform-vnext-adapter-candidate-contract";
import type { BindEmailVerificationTx } from "./platform-email-verification-contract";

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

describe("offline verification mutation admission recovery", () => {
  it("OV-R3a Prisma unique-key branch throws UNRESOLVED_MUTATION_PRESENT for an existing CANCELLED ordinal-1 row", async () => {
    const persisted = canonicalState(state());
    const value = productionInput(persisted, persisted);
    const { admission, tx } = productionAdmission(
      value,
      persisted,
      {},
      new Date("2026-08-17T12:00:10.000Z"),
      {},
      {},
      true,
      approvedVnext(),
    );
    const first = await admission.admit(value);
    expect(first).toMatchObject({ status: "PREPARED" });
    tx.placementMutationIntent.findUnique.mockResolvedValue({
      ...first,
      status: "CANCELLED",
      observationId: first.observationId,
      currentEvidenceHash: first.currentEvidenceHash,
      subjectRef: first.subjectRef,
      targetRef: first.targetRef,
    } as never);
    await expect(admission.admit(value)).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    expect(tx.placementMutationIntent.create).toHaveBeenCalledOnce();
  });

  it("OV-R5 second admit after PREPARED throws UNRESOLVED_MUTATION_PRESENT", async () => {
    const admission = new InMemoryMutationAdmission();
    const first = await admission.admit(input());
    expect(first).toMatchObject({ operation: "PLACEMENT_WRITE", status: "PREPARED" });
    await expect(admission.admit(input())).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
  });
});

describe("offline verification e-mail verification admission recovery (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  it("OV-EV1 an existing EMAIL_VERIFICATION_SUBMIT ordinal-1 row still answers UNRESOLVED_MUTATION_PRESENT as a plain Error (D10) and never reaches the binder", async () => {
    const persisted = ovMagicLinkState();
    const harness = ovEvAdmission(persisted);
    harness.committed.push({ id: "intent-ev-existing", fulfillmentRef: "fulfillment-ev", operation: "EMAIL_VERIFICATION_SUBMIT", logicalMutationOrdinal: 1, status: "CANCELLED",
      observationId: "observation-older", currentEvidenceHash: persisted.hashes.executionStateHash, subjectRef: "sps-action:older", targetRef: null });
    const bindEmailVerificationTx = vi.fn<BindEmailVerificationTx>(async () => undefined);

    const error = await harness.admission.admit(ovEvInput(persisted), { bindEmailVerificationTx }).then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConflictException);
    expect((error as Error).message).toBe("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    harness.committed[0]!.observationId = persisted.observationId;
    harness.committed[0]!.subjectRef = ovSubjectRef(persisted);
    await expect(harness.admission.admit(ovEvInput(persisted), { bindEmailVerificationTx })).rejects.toThrow("UNRESOLVED_MUTATION_PRESENT");
    expect(harness.create).not.toHaveBeenCalled();
    expect(bindEmailVerificationTx).not.toHaveBeenCalled();
  });

  it("OV-EV2 a refused binding leaves no PREPARED intent, so the same fulfillment can be admitted again with a binding that holds", async () => {
    const persisted = ovMagicLinkState();
    const harness = ovEvAdmission(persisted);
    const refusal = new ConflictException("EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
    const contexts: unknown[] = [];
    const refusing = vi.fn<BindEmailVerificationTx>(async (_tx, context) => { contexts.push(context); throw refusal; });
    const holding = vi.fn<BindEmailVerificationTx>(async (_tx, context) => { contexts.push(context); });

    await expect(harness.admission.admit(ovEvInput(persisted), { bindEmailVerificationTx: refusing })).rejects.toBe(refusal);
    expect(harness.committed).toEqual([]);
    const admitted = await harness.admission.admit(ovEvInput(persisted), { bindEmailVerificationTx: holding });

    expect(harness.committed).toEqual([admitted]);
    expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" });
    expect(harness.create).toHaveBeenCalledTimes(2);
    expect(contexts).toEqual([
      { mutationIntentRef: "intent-ev-1", shape: "MAGIC_LINK", route: "CANDIDATE" },
      { mutationIntentRef: admitted.id, shape: "MAGIC_LINK", route: "CANDIDATE" },
    ]);
  });
});

const OV_EV_DOMAIN = "ov-ev.example.test";
const OV_EV_ORIGIN = `https://${OV_EV_DOMAIN}`;
const OV_EV_NOW = new Date("2026-10-24T12:00:10.000Z");
const OV_EV_ARTIFACT = "00112233445566778899aabb";

function ovMagicLinkState(): StructuredPageState {
  const identity = mailboxMagicLinkVerificationIdentity(OV_EV_ARTIFACT);
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: "observation-ov-ev", capturedAt: "2026-10-24T12:00:00.000Z",
    site: { siteId: "site-one", canonicalHost: OV_EV_DOMAIN, location: { scheme: "https", origin: OV_EV_ORIGIN, path: "/", pathClass: "ROOT", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], blockers: [],
    actions: [{
      actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: "mailbox-magic-link-verification", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef],
    }],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }, { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

/** The subjectRef admission derives for the magic link (platform-mutation-admission.ts operationActionBinding). */
function ovSubjectRef(state: StructuredPageState) {
  const action = state.actions[0]!;
  return `sps-action:${createHash("sha256").update(JSON.stringify({
    observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, actionId: action.actionId, controlId: action.controlId,
    surfaceId: null, derivedIntent: action.derivedIntent, evidenceRefs: [...action.evidenceRefs].sort(),
  })).digest("hex")}`;
}

function ovCandidateContract() {
  const body = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain: OV_EV_DOMAIN, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-ov-ev", manifestHash: ovHex("manifest"), snapshotHash: ovHex("snapshot"), aggregatePackageHash: ovHex("aggregate"),
      packages: [{ id: "package-ov-ev", packageHash: ovHex("package") }], promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: { register: `${OV_EV_ORIGIN}/register` },
    routes: { REGISTRATION: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
      { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
    ] },
    emailVerification: { shapes: ["MAGIC_LINK"] },
    unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${ovDigest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${ovDigest({ ...body, candidateHash })}` };
}

function ovDigest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function ovHex(value: string) { return createHash("sha256").update(`ov-ev|${value}`).digest("hex"); }

/** A candidate-route admission whose transaction double commits created rows only when the callback resolves. */
function ovEvAdmission(persisted: StructuredPageState) {
  const contract = ovCandidateContract();
  const committed: Array<Record<string, unknown>> = [];
  let staged: Array<Record<string, unknown>> = [];
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: `intent-ev-${create.mock.calls.length}`, ...data };
    staged.push(row);
    return row;
  });
  const permission = { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date(OV_EV_NOW.getTime() + 3_600_000) };
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: {
      findFirst: vi.fn(async (query: { where: { id?: string } }) => query.where.id ? { id: "event-ov-ev", payload: persisted } : { id: "event-ov-ev" }),
      findMany: vi.fn(async () => []),
    },
    placementConveyorAttempt: { findFirst: vi.fn(async () => ({
      id: "attempt-one", siteId: "site-one", domain: OV_EV_DOMAIN, permissionEvidenceId: "permission-one", route: "UNKNOWN",
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: contract.candidateRef, candidateHash: contract.candidateHash },
      adapterVersionId: null, adapterVersion: null,
      conveyor: { policy: {}, targetLinkId: "target-one", targetLink: { projectId: "project-one" } },
    })) },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({ id: "candidate-one", siteId: "site-one", status: "CANARY_ELIGIBLE", candidateRef: contract.candidateRef, contract })) },
    site: { findUnique: vi.fn(async () => ({ id: "site-one", domain: OV_EV_DOMAIN, url: OV_EV_ORIGIN, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" })) },
    targetLink: { findUnique: vi.fn(async () => TARGET_LINK) },
    sitePermissionEvidence: { findUnique: vi.fn(async () => permission), findFirst: vi.fn(async () => permission) },
    placementMutationIntent: {
      findUnique: vi.fn(async (query: { where: { fulfillmentRef_operation_logicalMutationOrdinal: { fulfillmentRef: string; operation: string; logicalMutationOrdinal: number } } }) => {
        const key = query.where.fulfillmentRef_operation_logicalMutationOrdinal;
        return committed.find((row) => row.fulfillmentRef === key.fulfillmentRef && row.operation === key.operation && row.logicalMutationOrdinal === key.logicalMutationOrdinal) ?? null;
      }),
      findFirst: vi.fn(async (query: { where: { fulfillmentRef?: string; operation?: string }; orderBy?: unknown }) => query.orderBy ? null
        : committed.find((row) => row.fulfillmentRef === query.where.fulfillmentRef && row.operation === query.where.operation && ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"].includes(String(row.status))) ?? null),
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
  return { admission: new PrismaMutationAdmission(prisma as never, undefined, undefined, () => OV_EV_NOW), create, committed };
}

function ovEvInput(persisted: StructuredPageState): MutationAdmissionInput {
  return {
    operation: "EMAIL_VERIFICATION_SUBMIT", workRef: "work-ov-ev", accountRoute: "ACCOUNT_REQUIRED", runId: "run-one", fulfillmentRef: "fulfillment-ev", cohortId: null,
    siteId: "site-one", targetLinkId: null, conveyorAttemptId: "attempt-one", logicalMutationOrdinal: 1, selectedActionId: persisted.actions[0]!.actionId, currentState: persisted,
    dispatchEvidence: { eventId: "event-ov-ev", runId: "run-one", observationId: persisted.observationId, executionStateHash: persisted.hashes.executionStateHash, origin: OV_EV_ORIGIN, contextGeneration: persisted.session.contextGeneration, observedAt: persisted.capturedAt },
    fence: { scope: "FULFILLMENT", leaseId: "attempt-one", ownerId: "worker-one", generation: 7, policyVersion: "lease/v1" },
    now: OV_EV_NOW.toISOString(),
    verificationArtifactRef: OV_EV_ARTIFACT,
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
  const admission = Reflect.construct(PrismaMutationAdmission, [
    prisma,
    new ConfigService({ VERIFLOW_BUILD_SHA: value.releaseSha }),
    { enabled: (flag: string) => vnext?.processWideGates === false ? flag === "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED" : true },
    () => now,
  ]) as PrismaMutationAdmission;
  return { admission, tx };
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
