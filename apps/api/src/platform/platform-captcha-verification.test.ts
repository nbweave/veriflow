import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type CaptchaVerificationAuthorizationInput, type CaptchaVerificationOutcome } from "@veriflow/shared";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { stableSerialize } from "./platform-domain";

const hash = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
const digest = (value: unknown) => hash(value).slice(0, 48);
const input: CaptchaVerificationAuthorizationInput = {
  schemaVersion: "captcha-verification-authorize/v1", workerId: "worker_1", authorizationRef: "authorization_1", artifactRef: "artifact_1",
  contractId: "secureimg-verify/v1", captchaBindingHash: `sha256:${"a".repeat(64)}`, challengeHash: `sha256:${"b".repeat(64)}`,
  answerDigest: `hmac-sha256:${"c".repeat(64)}`, requestDigest: `hmac-sha256:${"d".repeat(64)}`, provider: "rucaptcha", taskId: "task-123",
};

describe("durable one-shot SecureImg verification", () => {
  it("serializes concurrent authorizations into one dispatch; replay never grants another", async () => {
    const f = fixture();
    const results = await Promise.all(Array.from({ length: 10 }, () => f.authorize()));
    expect(results.filter((value) => value.authorized)).toHaveLength(1);
    expect(results.filter((value) => !value.authorized)).toHaveLength(9);
    expect(results[0]).toMatchObject({ dispatch: "CREATED", expiresAt: "2026-08-31T12:01:00.000Z" });
    expect(results.slice(1).every((value) => value.dispatch === "RECONCILIATION_REQUIRED")).toBe(true);
    expect(f.children()).toHaveLength(1);
    expect(f.budgets.reserveTx).not.toHaveBeenCalled();
    expect(f.budgets.commitTx).not.toHaveBeenCalled();
  });

  it.each(["answerDigest", "requestDigest"] as const)("rejects replay with changed %s", async (key) => {
    const f = fixture(); await f.authorize();
    await expect(f.authorize({ ...input, [key]: `hmac-sha256:${"f".repeat(64)}` })).rejects.toThrow("CAPTCHA_VERIFICATION_IDEMPOTENCY_CONFLICT");
    expect(f.children()).toHaveLength(1);
  });

  it.each(["claim", "lease", "worker", "generation", "readonly", "credentials", "business", "mutation", "artifact", "challenge", "kind"])("refuses stale or incompatible %s without dispatch", async (mode) => {
    const f = fixture();
    if (mode === "claim") f.claim.claimExpiresAt = "2026-08-31T11:59:59.000Z";
    if (mode === "lease") f.attempt.leaseExpiresAt = new Date("2026-08-31T11:59:59.000Z");
    if (mode === "worker") f.claim.workerId = "worker_2";
    if (mode === "generation") f.claim.leaseGeneration = 2;
    if (mode === "readonly") f.attempt.conveyor.policy.allowedEffects = "READONLY";
    if (mode === "credentials") f.state.credentialRef = "credential:one";
    if (mode === "business") f.attempt.registrationSubmits = 1;
    if (mode === "mutation") f.mutation.current = { id: "mutation_1" };
    if (mode === "artifact") f.artifact.snapshot.columns = 4;
    if (mode === "challenge") f.artifact.snapshot.challengeHash = `sha256:${"f".repeat(64)}`;
    if (mode === "kind") f.parent.captchaKind = "recaptcha_click";
    await expect(f.authorize()).rejects.toThrow();
    expect(f.children()).toHaveLength(0);
  });

  it.each(["absent", "rejected", "different-task", "out-of-order", "different-kind", "not-created"])("requires exact durable solved proof: %s", async (mode) => {
    const f = fixture();
    const finished = f.events.find((event) => event.payload.phase === "ATTEMPT_FINISHED")!;
    if (mode === "absent") f.events.splice(f.events.indexOf(finished), 1);
    if (mode === "rejected") finished.payload.classification = "provider_rejected";
    if (mode === "different-task") finished.payload.providerRequestId = "task-other";
    if (mode === "out-of-order") finished.sequence = 4;
    if (mode === "different-kind") finished.payload.captchaKind = "recaptcha_click";
    if (mode === "not-created") f.events.push({ id: `captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase: "TASK_NOT_CREATED" })}`, runId: "run_1", eventType: "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT", sequence: 11, payload: {} });
    await expect(f.authorize()).rejects.toThrow("CAPTCHA_VERIFICATION_PROVIDER_PROOF_REQUIRED");
    expect(f.children()).toHaveLength(0);
  });

  it.each(["ACCEPTED", "REJECTED", "DISPATCH_AMBIGUOUS"] as const)("records %s once, including after lease expiry, without new dispatch", async (outcome) => {
    const f = fixture(); const granted = await f.authorize();
    f.claim.claimExpiresAt = "2026-08-31T11:59:59.000Z";
    await expect(f.settle(granted.verificationRef, outcome)).resolves.toMatchObject({ settled: true, replay: false, outcome });
    await expect(f.settle(granted.verificationRef, outcome)).resolves.toMatchObject({ settled: true, replay: true, outcome });
    await expect(f.settle(granted.verificationRef, outcome === "ACCEPTED" ? "REJECTED" : "ACCEPTED")).rejects.toThrow("CAPTCHA_VERIFICATION_SETTLEMENT_CONFLICT");
    f.claim.claimExpiresAt = "2026-08-31T12:01:00.000Z";
    await expect(f.authorize()).resolves.toEqual({ authorized: false, verificationRef: granted.verificationRef, dispatch: "SETTLED", outcome });
  });

  it("only accepts the bound worker's settlement and closed payload", async () => {
    const f = fixture(); const granted = await f.authorize();
    await expect(f.repository.settleCaptchaVerification("work_1", "worker_2", { schemaVersion: "captcha-verification-settle/v1", workerId: "worker_2", verificationRef: granted.verificationRef, outcome: "ACCEPTED" })).rejects.toThrow("CAPTCHA_VERIFICATION_SCOPE_INVALID");
    await expect(f.authorize({ ...input, answer: "123" } as never)).rejects.toThrow("CAPTCHA_VERIFICATION_INPUT_INVALID");
  });

  it.each([undefined, "REJECTED", "DISPATCH_AMBIGUOUS"] as const)("cannot settle parent SOLVED while child outcome is %s", async (outcome) => {
    const f = fixture(); const granted = await f.authorize();
    if (outcome) await f.settle(granted.verificationRef, outcome);
    await expect(f.settleParent()).rejects.toThrow("CAPTCHA_VERIFICATION_ACCEPTANCE_REQUIRED");
    expect(f.budgets.commitTx).not.toHaveBeenCalled();
  });

  it("links ACCEPTED to parent success and commits the existing provider reservation only once", async () => {
    const f = fixture(); const granted = await f.authorize(); await f.settle(granted.verificationRef, "ACCEPTED");
    await expect(f.settleParent()).resolves.toMatchObject({ outcome: "SOLVED", applied: true, verificationRef: granted.verificationRef });
    await expect(f.settleParent()).resolves.toMatchObject({ replay: true, verificationRef: granted.verificationRef });
    expect(f.budgets.commitTx).toHaveBeenCalledOnce();
    expect(f.budgets.reserveTx).not.toHaveBeenCalled();
    expect(JSON.stringify(f.children())).not.toMatch(/valid_captchas|btn_verify|cookie|responseBody|answer"/u);
  });

  it("records a site-rejected answer as a known paid outcome instead of dispatch ambiguity", async () => {
    const f = fixture(); const granted = await f.authorize(); await f.settle(granted.verificationRef, "REJECTED");
    await expect(f.settleRejectedParent()).resolves.toMatchObject({
      outcome: "REJECTED",
      applied: false,
      verificationRef: granted.verificationRef,
      applicationDiagnostic: { reason: "CAPTCHA_VERIFY_RESPONSE_REJECTED", stage: "VERIFY_EFFECT" },
    });
    expect(f.budgets.commitTx).toHaveBeenCalledOnce();
    expect(f.budgets.releaseTx).not.toHaveBeenCalled();
  });

  it("preserves parent settlement/replay omission for existing CAPTCHA without a child", async () => {
    const f = fixture();
    const first = await f.settleParent(); const second = await f.settleParent();
    expect(first).not.toHaveProperty("verificationRef"); expect(second).not.toHaveProperty("verificationRef");
    expect(second).toMatchObject({ replay: true });
    await expect(f.authorize()).rejects.toThrow("CAPTCHA_VERIFICATION_PARENT_SETTLED");
  });

  it("rechecks solved checkpoint evidence when reading an already-settled parent", async () => {
    const f = fixture(); const granted = await f.authorize(); await f.settle(granted.verificationRef, "ACCEPTED"); await f.settleParent();
    const progress = () => f.repository.recordCaptchaProgress("work_1", input.workerId, { authorizationRef: input.authorizationRef, provider: input.provider, phase: "ATTEMPT_STARTED", dispatchState: "NOT_DISPATCHED" });
    await expect(progress()).rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_AFTER_SETTLEMENT");
    const finished = f.events.find((event) => event.payload.phase === "ATTEMPT_FINISHED")!;
    f.events.splice(f.events.indexOf(finished), 1);
    await expect(progress()).rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
  });
});

function fixture() {
  const now = new Date("2026-08-31T12:00:00.000Z");
  const workRef = "work_1"; const fulfillmentRef = "fulfillment:one";
  const contractBody = { schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "site.test", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" }, candidateRef: "candidate:one", publicEvidenceId: "evidence:one",
    entrypoints: { register: "https://site.test/register", login: "https://site.test/login", placement: "https://site.test/profile" }, routes: {
      REGISTRATION: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "registration-email" }, { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" }, { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" }],
      LOGIN: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" }, { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" }, { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" }],
      PLACEMENT: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" }, { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" }],
    } };
  const contract = { ...contractBody, contractHash: `sha256:${hash(contractBody)}` };
  const attempt: any = { id: "attempt_1", domain: "site.test", route: "KNOWN", status: "RUNNING", leaseOwner: "lease_1", leaseGeneration: 1, leaseExpiresAt: new Date("2026-08-31T12:03:00.000Z"), registrationSubmits: 0, placementWrites: 0,
    adapterVersionId: "version_1", blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }, vnextCandidateCanaryAuthority: null,
    adapterVersion: { id: "version_1", adapterId: "adapter_1", contract, adapter: { id: "adapter_1", type: "exact", status: "production" }, bindings: [{ domain: "site.test", adapterId: "adapter_1", adapterVersionId: "version_1" }],
      vnextApproval: { revokedAt: null, domain: "site.test", contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId } },
    conveyor: { status: "RUNNING", projectRunId: "project_run_1", policy: { allowedEffects: "LIVE", routeFence: { requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version_1", accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT" } } } };
  const claim = { schemaVersion: "fulfillment-work-claim/v1", workRef, workerId: input.workerId, generation: 1, claimAttempt: 1, claimedAt: now.toISOString(), claimExpiresAt: "2026-08-31T12:01:00.000Z", leaseOwner: "lease_1", leaseGeneration: 1 };
  const state: any = { milestone: "OBSERVED", accountRoute: "FRESH_REGISTRATION", accountState: "NONE", placementState: "NONE", credentialRef: null, authStateRef: null, pendingReconciliation: null };
  const artifact: any = { schemaVersion: "captcha-challenge-artifact/v1", artifactKind: "image_grid_click", bindingHash: input.captchaBindingHash,
    snapshot: { schemaVersion: "captcha-challenge-snapshot/v1", challengeHash: input.challengeHash, realm: "main", render: "grid", imageCount: 9, rows: 3, columns: 3, taskTextHash: `sha256:${"e".repeat(64)}` } };
  const parent: any = { schemaVersion: "fulfillment-captcha-authorization/v6", workRef, fulfillmentRef, workerId: input.workerId, observationId: "observation_1", semanticStateHash: `sha256:${"f".repeat(64)}`, artifactRef: input.artifactRef, captchaKind: "image_grid_click", captchaBindingHash: input.captchaBindingHash, ordinal: 1, maxSolves: 1, provider: input.provider, reservationKey: "captcha:one:1", safeMaximumUsd: .03 };
  const events: Array<{ id: string; runId: string; eventType: string; sequence: number; payload: any }> = [];
  const add = (id: string, eventType: string, payload: any) => events.push({ id, runId: "run_1", eventType, sequence: events.length + 1, payload });
  add(workRef, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work: { ref: workRef, fulfillmentRef, kind: "REGISTER", generation: 1 } });
  add("state_1", "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef, state });
  add("claim_1", "FULFILLMENT_WORK_CLAIMED", claim);
  add(input.artifactRef, "FULFILLMENT_CAPTCHA_REVEAL_SETTLED", { schemaVersion: "fulfillment-captcha-reveal-settlement/v1", revealRef: "reveal_1", workRef, fulfillmentRef, workerId: input.workerId, outcome: "ARTIFACT_READY", artifact });
  add(input.authorizationRef, "FULFILLMENT_CAPTCHA_AUTHORIZED", parent);
  for (const phase of ["TASK_DISPATCH_STARTED", "TASK_CREATED", "ATTEMPT_FINISHED"]) add(`captcha_provider_checkpoint_${digest({ authorizationRef: input.authorizationRef, phase })}`, "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT", {
    schemaVersion: "fulfillment-captcha-provider-checkpoint/v1", authorizationRef: input.authorizationRef, workRef, fulfillmentRef, workerId: input.workerId, provider: input.provider, captchaKind: "image_grid_click", ordinal: 1, phase,
    dispatchState: phase === "TASK_DISPATCH_STARTED" ? "AMBIGUOUS" : "CONFIRMED", ...(phase === "TASK_DISPATCH_STARTED" ? {} : { providerRequestId: input.taskId }), ...(phase === "ATTEMPT_FINISHED" ? { classification: "solved", retryable: false } : {}),
  });
  const run = { id: "run_1", version: events.length, status: "RUNNING" }; const mutation = { current: null as { id: string } | null };
  const matches = (event: typeof events[number], where: any) => (!where?.runId || event.runId === where.runId) && (!where?.eventType || (typeof where.eventType === "string" ? event.eventType === where.eventType : where.eventType.in.includes(event.eventType)))
    && (!where?.payload || where.payload.path.reduce((value: any, key: string) => value?.[key], event.payload) === where.payload.equals);
  let tail = Promise.resolve();
  const db: any = {
    $executeRaw: vi.fn(async () => 1),
    $transaction: (callback: (tx: any) => Promise<unknown>) => { const next = tail.then(() => callback(db)); tail = next.then(() => undefined, () => undefined); return next; },
    platformRunEvent: { findUnique: async ({ where }: any) => events.find((event) => event.id === where.id) ?? null,
      findMany: async ({ where, orderBy }: any) => events.filter((event) => matches(event, where)).sort((a, b) => orderBy?.sequence === "desc" ? b.sequence - a.sequence : a.sequence - b.sequence),
      findFirst: async ({ where }: any) => events.filter((event) => matches(event, where)).at(-1) ?? null,
      create: async ({ data }: any) => { if (events.some((event) => event.id === data.id)) throw new Error("duplicate event"); events.push(data); return data; } },
    platformRun: { findUnique: async ({ where }: any) => where.id === run.id ? { ...run } : null,
      updateMany: async ({ where }: any) => { if (where.id !== run.id || where.version !== run.version) return { count: 0 }; run.version++; return { count: 1 }; } },
    placementConveyorAttempt: { findUnique: async () => attempt }, placementMutationIntent: { findFirst: async () => mutation.current },
  };
  const budgets = { reserveTx: vi.fn(), commitTx: vi.fn(async () => ({})), releaseTx: vi.fn(async () => ({})) };
  const repository = new PrismaPlacementFulfillmentRepository(db, {} as never, {} as never, () => now, { get: () => undefined } as never, budgets as never);
  return { events, parent, artifact, claim, state, attempt, mutation, budgets, repository,
    children: () => events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED"),
    authorize: (value = input) => repository.authorizeCaptchaVerification(workRef, value.workerId, value),
    settle: (verificationRef: string, outcome: CaptchaVerificationOutcome) => repository.settleCaptchaVerification(workRef, input.workerId, { schemaVersion: "captcha-verification-settle/v1", workerId: input.workerId, verificationRef, outcome }),
    settleParent: () => repository.settleCaptcha(workRef, input.workerId, { authorizationRef: input.authorizationRef, outcome: "SOLVED", provider: input.provider, taskId: input.taskId, actualUsd: .002, applied: true }),
    settleRejectedParent: () => repository.settleCaptcha(workRef, input.workerId, {
      authorizationRef: input.authorizationRef, outcome: "REJECTED", provider: input.provider, taskId: input.taskId, applied: false,
      applicationDiagnostic: { schemaVersion: "captcha-application/v1", reason: "CAPTCHA_VERIFY_RESPONSE_REJECTED", stage: "VERIFY_EFFECT", selectedCount: 2, completedTileClicks: 2, verifyAttempted: true, verifyCompleted: true },
    }),
  };
}
