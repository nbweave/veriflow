import { createHash } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { pendingPublicVerificationDeadlineTx, renewFulfillmentAttemptLease } from "./placement-fulfillment-durable-internal";
import type { InternalFulfillment } from "./platform-placement-fulfillment";
import { PrismaMutationAdmission, type MutationAdmissionInput } from "./platform-mutation-admission";
import { stableSerialize } from "./platform-domain";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "./platform-vnext-adapter-candidate-contract";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P1 clock/intent falsifier), API side, with fixed (fake) clocks passed explicitly.
 *
 * 1 h vs eligible post-placement 24 h: pendingPublicVerificationDeadlineTx is the only source of the 24 h extension
 * (MAX_PUBLIC_VERIFICATION_WAIT_MS) and renewFulfillmentAttemptLease applies it. Existing proof
 * (platform-fulfillment-recovery-policy.test.ts "renews only an outstanding canonical public wait: %s") covers the
 * VERIFY_PUBLIC positive and settled/wrong-stage/old-generation/uncertain/25h/corrective negatives. Added: the
 * RECONCILE-of-PLACEMENT_WRITE positive, RECONCILE of every non-placement operation (no hidden extension for a
 * registration, e-mail or login reconciliation), a missing public URL, a settled state result, the exact 24 h edge,
 * and the lease arithmetic itself (never past 1 h without the extension; never past the 24 h deadline with it).
 *
 * D-U7 replay at admission: PrismaMutationAdmission's ordinal guard (OPERATION_MUTATION_LIMIT_EXCEEDED) was executed by
 * no test on the 554e669 baseline (every second admission hit the unresolved/existing-key branch first); the
 * MutationAdmission memory-store cases integrated alongside this file now also reach it (overlap). Here a resolved
 * REGISTRATION_SUBMIT is followed by an ordinal-1 replay and an ordinal-2 successor on the same fulfillment.
 */
const T0 = new Date("2026-11-01T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const HOUR = 60 * 60_000;

describe("1 h attempt age vs the eligible post-placement 24 h wait (coverage audit)", () => {
  function deadlineTx(workKind: string, state: Partial<InternalFulfillment>) {
    const full = {
      ref: "fulfillment:deadline", intentRef: "intent:deadline", version: 1, milestone: "PLACEMENT_DISPATCHED", receiptId: "receipt:deadline", spentUsd: 0, result: null,
      accountRoute: "ACCOUNTLESS", latestPageState: null, accountState: "ACCOUNT_NOT_REQUIRED", placementState: "DISPATCHED", credentialRef: null, authStateRef: null, mailboxLeaseRef: null,
      pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: "https://site.test/post/one", traceCandidateRef: null, ...state,
    };
    const work = { ref: "work-deadline", fulfillmentRef: full.ref, kind: workKind, generation: full.version + 1 };
    return { platformRunEvent: {
      findFirst: vi.fn(async (query: { where: { eventType?: string } }) => query.where.eventType === "FULFILLMENT_WORK_REQUESTED"
        ? { payload: { schemaVersion: "fulfillment-work/v1", work } }
        : { payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: full.ref, state: full } }),
      findUnique: vi.fn(async () => null),
    } };
  }
  const startedTwoHoursAgo = { platformRunId: "run-deadline", startedAt: at(0) };
  const now = at(2 * HOUR);

  it.each(["DISPATCHED", "INTENT_PREPARED", "PERSISTED"] as const)("extends a RECONCILE of an uncertain PLACEMENT_WRITE (%s) to the attempt start + 24 h", async (placementState) => {
    await expect(pendingPublicVerificationDeadlineTx(deadlineTx("RECONCILE", { placementState }) as never, startedTwoHoursAgo, now)).resolves.toEqual(at(24 * HOUR));
  });

  it.each([
    ["a REGISTRATION_SUBMIT reconciliation", "RECONCILE", { pendingReconciliation: "REGISTRATION_SUBMIT" as const, accountRoute: "FRESH_REGISTRATION" as const, placementState: "NONE" as const }],
    ["a REGISTRATION_SUBMIT reconciliation even with a stray public URL and placement state", "RECONCILE", { pendingReconciliation: "REGISTRATION_SUBMIT" as const }],
    ["an EMAIL_VERIFICATION_SUBMIT reconciliation", "RECONCILE", { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" as const }],
    ["a LOGIN_SUBMIT reconciliation", "RECONCILE", { pendingReconciliation: "LOGIN_SUBMIT" as const }],
    ["a placement reconciliation with no candidate public URL", "RECONCILE", { candidatePublicUrl: null }],
    ["a placement reconciliation before any placement exists", "RECONCILE", { placementState: "NONE" as const }],
    ["a VERIFY_PUBLIC whose state already carries a result", "VERIFY_PUBLIC", { pendingReconciliation: null, placementState: "PERSISTED" as const, result: { kind: "STOPPED", disposition: "TRANSIENT", next: "OPERATOR", diagnosticRef: "public-verification-wait-exhausted" } as never }],
    ["a PLACE work (the write itself)", "PLACE", { pendingReconciliation: null, placementState: "NONE" as const }],
  ])("grants no extension to %s: it stays on the 1 h attempt age", async (_label, workKind, state) => {
    await expect(pendingPublicVerificationDeadlineTx(deadlineTx(workKind, state) as never, startedTwoHoursAgo, now)).resolves.toBeNull();
  });

  it("ends exactly at start + 24 h: 1 ms before it the wait is still eligible, at it the wait is over", async () => {
    const tx = () => deadlineTx("VERIFY_PUBLIC", { pendingReconciliation: null, placementState: "PERSISTED" });
    await expect(pendingPublicVerificationDeadlineTx(tx() as never, startedTwoHoursAgo, at(24 * HOUR - 1))).resolves.toEqual(at(24 * HOUR));
    await expect(pendingPublicVerificationDeadlineTx(tx() as never, startedTwoHoursAgo, at(24 * HOUR))).resolves.toBeNull();
  });

  describe("renewFulfillmentAttemptLease", () => {
    function attempt(leaseExpiresAt: Date) {
      return { id: "attempt-1", status: "RUNNING", startedAt: at(0), leaseOwner: "owner-1", leaseGeneration: 3, leaseExpiresAt };
    }
    const tx = () => ({ placementConveyorAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) } });

    it("without the extension never renews past start + 1 h, and refuses once that is reached", async () => {
      await expect(renewFulfillmentAttemptLease(tx() as never, attempt(at(55 * 60_000)), at(50 * 60_000), "STALE")).resolves.toEqual(at(HOUR));
      const refused = await renewFulfillmentAttemptLease(tx() as never, attempt(at(HOUR + 60_000)), at(HOUR), "STALE").then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(ConflictException);
      expect((refused as Error).message).toBe("STALE");
    });

    it("with the eligible 24 h deadline extends past 1 h only by the 30 min lease window, never past the deadline", async () => {
      const deadline = at(24 * HOUR);
      await expect(renewFulfillmentAttemptLease(tx() as never, attempt(at(5 * HOUR + 10 * 60_000)), at(5 * HOUR), "STALE", deadline)).resolves.toEqual(at(5 * HOUR + 30 * 60_000));
      await expect(renewFulfillmentAttemptLease(tx() as never, attempt(at(23 * HOUR + 55 * 60_000)), at(23 * HOUR + 50 * 60_000), "STALE", deadline)).resolves.toEqual(deadline);
      await expect(renewFulfillmentAttemptLease(tx() as never, attempt(at(24 * HOUR + 60_000)), deadline, "STALE", deadline)).rejects.toThrow("STALE");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Registration replay at PrismaMutationAdmission (D-U7: no successor submitted registration, no replay or replacement)
// ---------------------------------------------------------------------------------------------------------------------
const DOMAIN = "du7-admission.example.test";
const ORIGIN = `https://${DOMAIN}`;
const NOW = new Date("2026-10-24T12:00:10.000Z");
const DOM_REF = `ev:${"e".repeat(64)}` as const;
const hex = (value: string) => createHash("sha256").update(`du7-admission|${value}`).digest("hex");
const digestOf = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");

/** A current registration form (REGISTERING) with its one REGISTRATION_SUBMIT. */
function registrationState(observationId: string): StructuredPageState {
  const surfaceId = "registration-form";
  const control = (controlId: string, semanticRole: string, button: boolean): StructuredPageState["controls"][number] => ({
    controlId, surfaceId, kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole: semanticRole as never,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
    completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [],
  });
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId, capturedAt: "2026-10-24T12:00:00.000Z",
    site: { siteId: "site-one", canonicalHost: DOMAIN, location: { scheme: "https", origin: ORIGIN, path: "/registration", pathClass: "REGISTER", queryKeys: [] } },
    stage: "REGISTERING", page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{ surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/registration", active: true, blockers: [], readiness: { required: 2, satisfied: 2, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [DOM_REF] } }],
    controls: [control("email", "EMAIL", false), control("password", "PASSWORD", false), control("submit-registration-control", "UNKNOWN", true)],
    actions: [
      { actionId: "fill-email", tool: "FILL", controlId: "email", navigationRef: null, navigation: null, valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [DOM_REF] },
      { actionId: "fill-password", tool: "FILL", controlId: "password", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [DOM_REF] },
      { actionId: "submit-registration", tool: "CLICK", controlId: "submit-registration-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [DOM_REF] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: DOM_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

/** An approved staged candidate with its REGISTRATION route (as platform-mutation-admission.test.ts evCandidateContract). */
function candidateContract() {
  const body = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain: DOMAIN, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    source: { acceptedEvidenceManifestId: "manifest-du7", manifestHash: hex("manifest"), snapshotHash: hex("snapshot"), aggregatePackageHash: hex("aggregate"), packages: [{ id: "package-du7", packageHash: hex("package") }], promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1 },
    entrypoints: { register: `${ORIGIN}/register` },
    routes: { REGISTRATION: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
      { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
    ] },
    unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digestOf(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${digestOf({ ...body, candidateHash })}` };
}

function registrationAdmission() {
  const contract = candidateContract();
  const committed: Array<Record<string, unknown>> = [];
  let persisted = registrationState("observation-first");
  let staged: Array<Record<string, unknown>> = [];
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `intent-du7-${committed.length + staged.length + 1}`, ...data }; staged.push(row); return row; });
  const permission = { id: "permission-one", siteId: "site-one", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date(NOW.getTime() + HOUR) };
  const unresolved = new Set(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"]);
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    platformRunEvent: { findFirst: vi.fn(async (query: { where: { id?: string } }) => query.where.id ? { id: "event-du7", payload: persisted } : { id: "event-du7" }), findMany: vi.fn(async () => []) },
    placementConveyorAttempt: { findFirst: vi.fn(async () => ({
      id: "attempt-one", siteId: "site-one", domain: DOMAIN, permissionEvidenceId: "permission-one", route: "UNKNOWN",
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-one", candidateRef: contract.candidateRef, candidateHash: contract.candidateHash },
      adapterVersionId: null, adapterVersion: null, conveyor: { policy: {}, targetLinkId: "target-one", targetLink: { projectId: "project-one" } },
    })) },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({ id: "candidate-one", siteId: "site-one", status: "CANARY_ELIGIBLE", candidateRef: contract.candidateRef, contract })) },
    site: { findUnique: vi.fn(async () => ({ id: "site-one", domain: DOMAIN, url: ORIGIN, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" })) },
    targetLink: { findUnique: vi.fn(async () => null) },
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
  const prisma = { $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => { staged = []; const result = await callback(tx); committed.push(...staged); staged = []; return result; }) };
  const admission = new PrismaMutationAdmission(prisma as never, undefined, undefined, () => NOW);
  const input = (overrides: Partial<MutationAdmissionInput> = {}): MutationAdmissionInput => ({
    operation: "REGISTRATION_SUBMIT", workRef: "work-du7", accountRoute: "ACCOUNT_REQUIRED", runId: "run-one", fulfillmentRef: "fulfillment-du7", cohortId: null,
    siteId: "site-one", targetLinkId: null, conveyorAttemptId: "attempt-one", logicalMutationOrdinal: 1, selectedActionId: "submit-registration", currentState: persisted,
    dispatchEvidence: { eventId: "event-du7", runId: "run-one", observationId: persisted.observationId, executionStateHash: persisted.hashes.executionStateHash, origin: ORIGIN, contextGeneration: persisted.session.contextGeneration, observedAt: persisted.capturedAt },
    fence: { scope: "FULFILLMENT", leaseId: "attempt-one", ownerId: "worker-one", generation: 7, policyVersion: "lease/v1" },
    now: NOW.toISOString(),
    ...overrides,
  });
  return { admission, committed, create, input, observe: (observationId: string) => { persisted = registrationState(observationId); } };
}

async function refusal(promise: Promise<unknown>) {
  return promise.then(() => "ADMITTED", (error: unknown) => (error as Error).message);
}

describe("a resolved REGISTRATION_SUBMIT is never replayed or succeeded at admission (D-U7, coverage audit)", () => {
  it.each(["SETTLED", "CANCELLED"] as const)("after the first registration intent is %s: ordinal-1 replays and an ordinal-2 successor are refused, nothing new is created", async (status) => {
    const h = registrationAdmission();
    await expect(h.admission.admit(h.input())).resolves.toMatchObject({ operation: "REGISTRATION_SUBMIT", status: "PREPARED", logicalMutationOrdinal: 1 });
    h.committed[0]!.status = status;
    // Same evidence, same ordinal: the existing row answers.
    expect(await refusal(h.admission.admit(h.input()))).toBe("UNRESOLVED_MUTATION_PRESENT");
    // A fresh observation of the registration form, same ordinal: the existing row conflicts with it.
    h.observe("observation-second");
    expect(await refusal(h.admission.admit(h.input()))).toBe("MUTATION_INTENT_IDEMPOTENCY_CONFLICT");
    // A successor ordinal: refused by the one-mutation-per-operation ceiling.
    expect(await refusal(h.admission.admit(h.input({ logicalMutationOrdinal: 2 })))).toBe("OPERATION_MUTATION_LIMIT_EXCEEDED");
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.committed).toHaveLength(1);
  });
});
