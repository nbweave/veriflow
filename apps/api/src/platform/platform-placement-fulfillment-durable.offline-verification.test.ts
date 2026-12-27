import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { type PlacementIntentRef } from "./platform-placement-fulfillment";
import { forecastProjectRouteCost } from "./platform-provider-cost";

describe("offline verification durable leftover PREPARED recovery", () => {
  it("OV-R4a crash-exhausted leftover PREPARED has no operator reopen", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_observe");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_observe", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_one");
    if (!("claim" in registerClaim)) throw new Error("expected registration claim");
    const current = registrationPrefillState("registration-current", 2, ["spa-mounted"]);
    await fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", current);
    fixture.db.credentials.push({
      id: "credential-crash", siteId: "site-1", emailAccountId: null, emailAccount: null,
      secretRef: "opaque-secret-ref", status: "allocated", confirmedAt: null,
      intentId: registerClaim.claim.fulfillmentRef, runId: "run-1", registrationPlanHash: "plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: null, registrationReceiptId: null, createdAt: now,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-crash-exhausted", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      targetLinkId: "target-1", fulfillmentRef: registerClaim.claim.fulfillmentRef, operation: "REGISTRATION_SUBMIT",
      observationId: current.observationId, currentEvidenceHash: current.hashes.executionStateHash,
      status: "PREPARED", sourceLane: "VNEXT", mutationGeneration: 1, createdAt: now,
      dispatchedAt: null, dispatchReceiptRef: null, budgetReservationId: "budget-crash", executionGrantId: "grant-crash",
    });
    for (const worker of ["worker_two", "worker_three", "worker_four"]) {
      now = new Date(now.getTime() + 46_000);
      await expect(fixture.repository.claim(registerWorkRef, worker)).resolves.toMatchObject({ claim: { kind: "RECONCILE" } });
    }
    now = new Date(now.getTime() + 46_000);
    bindCandidateAuthority(fixture);
    const claimsBeforeTerminal = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").length;
    await expect(fixture.repository.claim(registerWorkRef, "worker_five")).resolves.toEqual({ state: "COMPLETED" });

    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBeforeTerminal);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "PREPARED" });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "mutation-reconciliation-recovery-exhausted" });

    await expect(fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Resume original reconciliation"))
      .rejects.toThrow(/FULFILLMENT_RECONCILIATION_RECOVERY_(RUN|ATTEMPT|LINEAGE|WORK)_INVALID/);
    await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Complete the blocked site step"))
      .rejects.toThrow("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Resume anonymous verification"))
      .rejects.toThrow(/FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_(RUN|ATTEMPT|LINEAGE)_INVALID/);
  });
});

function stoppedReceipt(workRef: string, generation: number, now: Date): FulfillmentWorkerReceipt {
  return {
    schemaVersion: "fulfillment-worker-receipt/v1",
    workRef,
    generation,
    startedAt: now.toISOString(),
    finishedAt: now.toISOString(),
    fact: { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-complete" },
  };
}

function passwordVocabularyState(): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const hash = `sha256:${"a".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "observation-password-vocabulary",
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage: "OBSERVING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [],
    controls: [{
      controlId: "password-control", surfaceId: null, kind: "INPUT", ariaRole: "textbox", accessibleName: toSafeAccessibleName("Password"),
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "PASSWORD", labelHash: hash, required: true, disabled: false, completion: "EMPTY", capabilities: ["FILL"], validation: [],
    }],
    actions: [{
      actionId: "fill-confirmation", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null,
      valueRef: "PASSWORD_CONFIRMATION", semanticFamily: "registration-password", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef],
    }],
    blockers: [],
    progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: hash }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationNavigationState(): StructuredPageState {
  const base = passwordVocabularyState();
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId: "observation-registration-navigation",
    site: { ...base.site, location: { ...base.site.location, path: "/", pathClass: "ROOT" } },
    page: { ...base.page, kind: "UNKNOWN" },
    controls: [],
    actions: [{
      actionId: "navigate-register", tool: "NAVIGATE", controlId: null, navigationRef: evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Create account")!, path: "/register", pathClass: "REGISTER", sameOrigin: true },
      valueRef: null, semanticFamily: "NAVIGATION:REGISTER", derivedIntent: "NAVIGATION", evidenceRefs: [evidenceRef],
    }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationPrefillState(observationId: string, contextGeneration: number, frameworkHints: string[]): StructuredPageState {
  const base = passwordVocabularyState();
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "registration-form";
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId,
    stage: "REGISTERING",
    page: { kind: "REGISTRATION", frameworkHints, dialogs: [] },
    session: { ...base.session, contextGeneration },
    surfaces: [{
      surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"b".repeat(64)}`,
      method: "POST", actionPath: "/register", active: true, blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 2, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] },
    }],
    controls: [
      { ...base.controls[0]!, controlId: "username-control", surfaceId, semanticRole: "USERNAME", accessibleName: toSafeAccessibleName("Username") },
      { ...base.controls[0]!, controlId: "password-control", surfaceId, semanticRole: "PASSWORD", accessibleName: toSafeAccessibleName("Password") },
      { ...base.controls[0]!, controlId: "submit-control", surfaceId, kind: "BUTTON", semanticRole: "UNKNOWN", required: false, capabilities: ["CLICK"] },
    ],
    actions: [
      { actionId: "fill-username", tool: "FILL", controlId: "username-control", navigationRef: null, navigation: null, valueRef: "USERNAME", semanticFamily: "FILL:USERNAME", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FILL:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
      { actionId: "submit-registration", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [evidenceRef] },
    ],
    progress: { ...base.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY", materialTransition: true },
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function replayBindingState(reordered: boolean): StructuredPageState {
  const base = passwordVocabularyState();
  const emailEvidence = { ref: `ev:${"1".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"2".repeat(64)}` as const };
  const passwordEvidence = { ref: `ev:${"3".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"4".repeat(64)}` as const };
  const boundEmailEvidence = reordered ? { ...emailEvidence, ref: `ev:${"8".repeat(64)}` as const } : emailEvidence;
  const boundPasswordEvidence = reordered ? { ...passwordEvidence, ref: `ev:${"7".repeat(64)}` as const } : passwordEvidence;
  const prefix = reordered ? "current" : "source";
  const registration = {
    surfaceId: `${prefix}-surface-registration`, role: "REGISTRATION" as const, formFingerprint: `sha256:${"5".repeat(64)}` as const,
    method: "POST" as const, actionPath: "/register", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true },
    commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [boundEmailEvidence.ref] },
  };
  const secondary = {
    surfaceId: `${prefix}-surface-secondary`, role: "LOGIN" as const, formFingerprint: `sha256:${"6".repeat(64)}` as const,
    method: "POST" as const, actionPath: "/login", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true },
    commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [boundPasswordEvidence.ref] },
  };
  const control = (role: "EMAIL" | "PASSWORD", evidence: StructuredPageState["evidence"][number]) => ({
    controlId: `${prefix}-control-${role.toLowerCase()}`, surfaceId: registration.surfaceId, kind: "INPUT" as const, ariaRole: "textbox" as const,
    accessibleName: toSafeAccessibleName(role === "EMAIL" ? "Email" : "Password"), ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole: role, labelHash: evidence.digest, required: true, disabled: false, completion: "EMPTY" as const, capabilities: ["FILL" as const], validation: [],
  });
  const email = control("EMAIL", boundEmailEvidence);
  const password = control("PASSWORD", boundPasswordEvidence);
  const action = (role: "EMAIL" | "PASSWORD", controlId: string, evidence: StructuredPageState["evidence"][number]) => ({
    actionId: `${prefix}-action-${role.toLowerCase()}`, tool: "FILL" as const, controlId, navigationRef: null, navigation: null,
    valueRef: role, semanticFamily: `registration-${role.toLowerCase()}`, derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [evidence.ref],
  });
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base, observationId: `${prefix}-observation`, stage: "REGISTERING", surfaces: reordered ? [secondary, registration] : [registration, secondary],
    controls: reordered ? [password, email] : [email, password], actions: reordered ? [action("PASSWORD", password.controlId, boundPasswordEvidence), action("EMAIL", email.controlId, boundEmailEvidence)] : [action("EMAIL", email.controlId, boundEmailEvidence), action("PASSWORD", password.controlId, boundPasswordEvidence)],
    evidence: reordered ? [boundPasswordEvidence, boundEmailEvidence] : [boundEmailEvidence, boundPasswordEvidence],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function captchaState(observationId: string, path = "/register"): StructuredPageState {
  const base = passwordVocabularyState();
  const evidence = base.evidence[0]!;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId,
    site: { ...base.site, location: { ...base.site.location, path } },
    blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [evidence.ref] }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function harness(
  clock: () => Date = () => new Date("2026-08-17T12:00:00.000Z"),
  browser: { enabled: boolean } = { enabled: true },
  releaseSha = "d".repeat(40),
  budgets?: { reserveTx: (...args: any[]) => Promise<any>; commitTx: (...args: any[]) => Promise<any>; releaseTx?: (...args: any[]) => Promise<any> },
  scopedAuthorityId?: string,
  configValues: Record<string, string | undefined> = {},
) {
  const db = new FakePrisma();
  const workerCandidateCanaryScope = scopedAuthorityId ? {
    authorityId: scopedAuthorityId,
    expiresAtEpochSeconds: Math.floor(clock().getTime() / 1_000) + 1_800,
  } : undefined;
  const queue = {
    effects: [] as string[],
    conveyorEffects: [] as string[],
    fail: false,
    addFulfillmentWorkJob: vi.fn(async (workRef: string) => {
      if (queue.fail) throw new Error("fixture queue failure");
      if (!queue.effects.includes(workRef)) queue.effects.push(workRef);
    }),
    addPlacementConveyorJob: vi.fn(async (conveyorId: string, attemptId: string) => {
      const effect = `${conveyorId}:${attemptId}`;
      if (!queue.conveyorEffects.includes(effect)) queue.conveyorEffects.push(effect);
    }),
  };
  const repository = new PrismaPlacementFulfillmentRepository(
    db as never,
    queue as never,
    { enabled: (flag: string) => flag === "BROWSER_EXECUTION_ENABLED"
      ? browser.enabled
      : flag === "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED" } as never,
    clock,
    { get: (key: string) => configValues[key] ?? (key === "VERIFLOW_BUILD_SHA"
      ? releaseSha
      : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_ID"
        ? scopedAuthorityId
        : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS" && scopedAuthorityId
          ? String(workerCandidateCanaryScope!.expiresAtEpochSeconds)
          : key === "CAPMONSTER_API_KEY"
            ? "configured"
            : undefined) } as never,
    budgets as never,
  );
  return { db, queue, repository, workerCandidateCanaryScope };
}

function enableKnownCaptchaRoute(fixture: ReturnType<typeof harness>) {
  const contract = vnextSemanticContract();
  Object.assign(fixture.db.attempt, {
    route: "KNOWN",
    blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    adapterVersionId: "version-captcha",
    adapterVersion: {
      id: "version-captcha",
      adapterId: "adapter-captcha",
      contract,
      adapter: { id: "adapter-captcha", type: "exact", status: "production" },
      bindings: [{ domain: "site.test", adapterId: "adapter-captcha", adapterVersionId: "version-captcha" }],
      vnextApproval: {
        revokedAt: null,
        domain: contract.exactDomain,
        contractHash: contract.contractHash,
        candidateRef: contract.candidateRef,
        publicEvidenceId: contract.publicEvidenceId,
      },
    },
    vnextCandidateCanaryAuthority: null,
  });
}

function readyProviderCostForecast(maxCaptchaSolves = 0, captchaProvider: "capmonster" | "capguru" | "rucaptcha" = "capmonster") {
  return forecastProjectRouteCost({
    executorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: false,
    requiresProxy: false, maxCaptchaSolves, captchaProvider: maxCaptchaSolves ? captchaProvider : null,
  }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID"
    ? "true"
    : key === "VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD"
      ? ".03"
      : key === (captchaProvider === "rucaptcha" ? "RUCAPTCHA_API_KEY" : captchaProvider === "capguru" ? "CAPGURU_API_KEY" : "CAPMONSTER_API_KEY")
        ? "configured"
        : undefined });
}

function captchaBudgets() {
  return {
    reserveTx: vi.fn(async () => ({ status: "RESERVED", reservationDisposition: "CREATED" })),
    commitTx: vi.fn(async () => ({ status: "COMMITTED", reservationDisposition: "REPLAY" })),
    releaseTx: vi.fn(async () => ({ status: "RELEASED", reservationDisposition: "REPLAY" })),
  };
}

type TestCaptchaArtifactKind = "turnstile" | "recaptcha_v3" | "image_grid_click" | "image_to_text" | "visual_click_coordinates";

function captchaArtifact(
  artifactKind: TestCaptchaArtifactKind,
  bindingHash: `sha256:${string}` = `sha256:${"f".repeat(64)}`,
  enterprise = false,
  taskTextHash: `sha256:${string}` = `sha256:${"e".repeat(64)}`,
  gridSize = "3x3",
  apiDomain?: "google.com" | "recaptcha.net",
) {
  const [rows, columns] = gridSize.split("x").map(Number);
  const render = artifactKind === "image_grid_click" ? "grid"
    : artifactKind === "image_to_text" ? "image"
      : artifactKind === "visual_click_coordinates" ? "coordinates"
        : "token";
  const imageCount = render === "grid" ? rows! * columns! : render === "image" || render === "coordinates" ? 1 : 0;
  return {
    schemaVersion: "captcha-challenge-artifact/v1" as const,
    artifactKind,
    ...(enterprise ? { enterprise: true as const } : {}),
    ...(apiDomain ? { apiDomain } : {}),
    bindingHash,
    snapshot: {
      schemaVersion: "captcha-challenge-snapshot/v1" as const,
      challengeHash: `sha256:${"d".repeat(64)}` as const,
      realm: "main" as const,
      render,
      imageCount,
      ...(render === "grid" ? { rows, columns, taskTextHash } : {}),
      ...(render === "coordinates" ? { width: 120, height: 80, taskTextHash } : {}),
    },
  };
}

async function authorizeCaptchaFromArtifact(
  fixture: ReturnType<typeof harness>,
  workRef: string,
  workerId: string,
  pageState: StructuredPageState,
  artifactKind: TestCaptchaArtifactKind,
  bindingHash?: `sha256:${string}`,
  enterprise = false,
  taskTextHash?: `sha256:${string}`,
  gridSize?: string,
  apiDomain?: "google.com" | "recaptcha.net",
) {
  const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, workerId, pageState);
  if (reveal.dispatch === "RECONCILIATION_REQUIRED") throw new Error("CAPTCHA_RECONCILIATION_REQUIRED");
  if (reveal.dispatch === "BUDGET_EXHAUSTED") throw new Error("CAPTCHA_BUDGET_EXHAUSTED");
  const settled = reveal.dispatch === "ARTIFACT_READY"
    ? reveal
    : await fixture.repository.settleCaptchaReveal(workRef, workerId, {
      revealRef: reveal.revealRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact(artifactKind, bindingHash, enterprise, taskTextHash, gridSize, apiDomain),
    });
  if (!settled.artifactRef) throw new Error("expected CAPTCHA artifact ref");
  return fixture.repository.authorizeCaptcha(workRef, { workerId, pageState, artifactRef: settled.artifactRef });
}

async function recordCaptchaTaskCreated(
  fixture: ReturnType<typeof harness>,
  workRef: string,
  workerId: string,
  authorization: { authorizationRef: string; provider: string },
  taskId: string,
) {
  await fixture.repository.recordCaptchaProgress(workRef, workerId, {
    authorizationRef: authorization.authorizationRef,
    provider: authorization.provider,
    phase: "TASK_DISPATCH_STARTED",
    dispatchState: "AMBIGUOUS",
  });
  await fixture.repository.recordCaptchaProgress(workRef, workerId, {
    authorizationRef: authorization.authorizationRef,
    provider: authorization.provider,
    phase: "TASK_CREATED",
    dispatchState: "CONFIRMED",
    taskId,
  });
}

function bindCandidateAuthority(fixture: ReturnType<typeof harness>) {
  const authority: any = {
    id: "authority-1", attemptId: "attempt-1", siteId: "site-1", targetLinkId: "target-1",
    status: "RUNNING", outcome: null, ambiguous: false, settledAt: null,
  };
  fixture.db.attempt.vnextCandidateCanaryAuthority = authority;
  fixture.db.vNextCandidateCanaryAuthority = {
    findUnique: async ({ where }: any) => where.attemptId === authority.attemptId || where.id === authority.id ? authority : null,
    updateMany: async ({ where, data }: any) => {
      const allowed = !where.id || where.id === authority.id;
      const attemptMatches = !where.attemptId || where.attemptId === authority.attemptId;
      const statusMatches = !where.status || (where.status.in ? where.status.in.includes(authority.status) : where.status === authority.status);
      if (!allowed || !attemptMatches || !statusMatches) return { count: 0 };
      Object.assign(authority, data);
      return { count: 1 };
    },
  };
  return authority;
}

async function prepareTerminalReconciliation(fixture: ReturnType<typeof harness>, now: Date) {
  await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
  const workRef = fixture.queue.effects[0]!;
  await fixture.repository.claim(workRef, "worker_one");
  const request = fixture.db.events.find((event) => event.id === workRef)!;
  request.payload.work.kind = "RECONCILE";
  Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "reconcile", finishedAt: null });
  const project = { id: "project-1", status: "manual_review" };
  const projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
  Object.assign(fixture.db.attempt, {
    status: "TERMINAL", stage: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "CANONICAL_BROWSER_RUNTIME_NOT_READY:worker",
    placementWrites: 1, verifiedPublic: false, placementEvidenceId: null, leaseOwner: null, leaseExpiresAt: null, finishedAt: now,
    vnextCandidateCanaryAuthority: { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false },
  });
  Object.assign(fixture.db.attempt.conveyor, { status: "COMPLETED", finishedAt: now, projectRun });
  fixture.db.mutationIntents.push({
    id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
    status: "SETTLED", reconciliationCode: "PLACEMENT_COMPLETED", dispatchedAt: now,
    dispatchReceiptRef: "dispatch-1", settlementReceiptRef: "settlement-1",
  });
  fixture.db.placementAttempts.push({
    id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
    status: "RECONCILIATION_REQUIRED", candidatePublicUrl: "https://site.test/public/one",
  });
  return workRef;
}

function fixtureSettledEventId(workRef: string) {
  return `fulfillment_settled_${createHash("sha256").update(JSON.stringify(workRef)).digest("hex").slice(0, 48)}`;
}

function fixtureReauthorizationEventId(workRef: string) {
  return `fulfillment_reconciliation_reauthorized_${createHash("sha256").update(JSON.stringify(workRef)).digest("hex").slice(0, 48)}`;
}

function vnextSemanticContract(candidateRef = "candidate:one", publicEvidenceId = "evidence:one", includeRegistration = false) {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1",
    exactDomain: "site.test",
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef,
    publicEvidenceId,
    entrypoints: { ...(includeRegistration ? { register: "https://site.test/register" } : {}), login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: {
      ...(includeRegistration ? { REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "registration-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" },
      ] as const } : {}),
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
      ],
    },
  } as const;
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function vnextAccountlessCandidateContract() {
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1" as const,
    exactDomain: "site.test",
    state: "STATIC_VALIDATED" as const,
    routability: "UNKNOWN" as const,
    certification: "NOT_ELIGIBLE" as const,
    accountRoute: "ACCOUNTLESS" as const,
    source: {
      acceptedEvidenceManifestId: "manifest-selected",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-selected", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v13" as const,
      attemptOrdinal: 1,
    },
    entrypoints: { placement: "https://site.test/profile" },
    routes: { PLACEMENT: [
      { tool: "FILL" as const, derivedIntent: "NON_MUTATING_CONTROL" as const, valueRef: "WEBSITE" as const, semanticFamily: "FIELD:WEBSITE", evidenceReferenceId: "ref-website" },
      { tool: "CLICK" as const, derivedIntent: "PLACEMENT_WRITE" as const, valueRef: null, semanticFamily: "COMMIT:PLACEMENT", evidenceReferenceId: "ref-placement-submit" },
    ] },
    unresolvedStages: ["PUBLIC_VERIFICATION" as const],
    proof: { accountProven: false as const, placementPersisted: false as const, publicEvidenceId: null },
    repair: { used: 0 as const, max: 1 as const },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function vnextFreshRegistrationCandidateContract() {
  const action = (tool: "NAVIGATE" | "FILL" | "CLICK", derivedIntent: "NAVIGATION" | "NON_MUTATING_CONTROL" | "LOGIN_SUBMIT" | "REGISTRATION_SUBMIT" | "PLACEMENT_WRITE", valueRef: "EMAIL" | "PASSWORD" | "WEBSITE" | null, semanticFamily: string, evidenceReferenceId: string) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1" as const,
    exactDomain: "site.test",
    state: "STATIC_VALIDATED" as const,
    routability: "UNKNOWN" as const,
    certification: "NOT_ELIGIBLE" as const,
    accountRoute: "ACCOUNT_REQUIRED" as const,
    source: {
      acceptedEvidenceManifestId: "manifest-fresh",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-fresh", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v1" as const,
      attemptOrdinal: 1,
    },
    entrypoints: { register: "https://site.test/register", login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: {
      REGISTRATION: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
        action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
      ],
      LOGIN: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN", "ref-login"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-login-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-login-password"),
        action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN", "ref-login-submit"),
      ],
      PLACEMENT: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:PLACEMENT", "ref-placement"),
        action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE", "ref-website"),
        action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT", "ref-placement-submit"),
      ],
    },
    unresolvedStages: ["PUBLIC_VERIFICATION" as const],
    proof: { accountProven: false as const, placementPersisted: false as const, publicEvidenceId: null },
    repair: { used: 0 as const, max: 1 as const },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function vnextStagedLoginCandidateContract() {
  const original = vnextFreshRegistrationCandidateContract();
  const body = {
    schemaVersion: original.schemaVersion,
    exactDomain: original.exactDomain,
    state: original.state,
    routability: original.routability,
    certification: original.certification,
    planningMode: "STAGED" as const,
    accountRoute: original.accountRoute,
    source: original.source,
    entrypoints: { login: original.entrypoints.login },
    routes: { LOGIN: original.routes.LOGIN },
    unresolvedStages: ["PLACEMENT" as const, "PUBLIC_VERIFICATION" as const],
    proof: original.proof,
    repair: original.repair,
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function captchaEventDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 48);
}

function canonicalLocaleJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalLocaleJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort((left, right) => left.localeCompare(right)).map((key) => `${JSON.stringify(key)}:${canonicalLocaleJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

class FakePrisma {
  events: any[] = [];
  budgetEntries: any[] = [];
  mutationIntents: any[] = [];
  placementAttempts: any[] = [];
  placementEvidenceRows: any[] = [];
  resourceLeases: any[] = [];
  credentials: any[] = [];
  registrationMailboxLeases: any[] = [];
  registrationMailReservations: any[] = [];
  failCreateMany = false;
  vNextCandidateCanaryAuthority: any = { findUnique: async () => null };
  job = { findFirst: async () => null };
  user = { findUnique: async () => ({ id: "operator-1", role: "operator", isActive: true }) };
  auditEvent = { create: async ({ data }: any) => data };
  run = {
    id: "run-1", version: 0, status: "DISCOVERED", sourceLane: "VNEXT", intentId: "attempt-1", cohortId: "cohort-1",
    policyVersion: "placement-conveyor-policy-v1", siteId: "site-1", candidateId: "candidate-1", entityId: "target-1",
    budgetMaxUsd: 1, idempotencyKey: "placement-conveyor:attempt-1", finishedAt: null,
  };
  attempt: any = {
    id: "attempt-1", conveyorId: "cohort-1", platformRunId: "run-1", status: "RUNNING", leaseOwner: "conveyor-owner", leaseGeneration: 1, attemptNumber: 1,
    outcome: null, blockerCode: null, placementWrites: 0, verifiedPublic: false, placementEvidenceId: null, operatorInterventions: 0, adapterVersionId: null,
    startedAt: new Date("2026-08-17T12:00:00.000Z"),
    leaseExpiresAt: new Date("2026-08-17T13:00:00.000Z"),
    siteId: "site-1", domain: "site.test", site: { id: "site-1", domain: "site.test" },
    conveyor: {
      id: "cohort-1", status: "RUNNING", createdByUserId: "user-1", targetLinkId: "target-1", projectRunId: "project-run-1",
      targetLink: { id: "target-1", url: "https://target.test/", anchor: "Target", linkFormat: "anchor_html" },
      policy: {
        executionScope: "FULL_FLOW", allowedEffects: "LIVE", globalAiBudgetUsd: 1, existingAccountsByDomain: {},
        providerCostForecast: readyProviderCostForecast(),
      },
    },
  };
  nextAttempt: any = null;
  private serial: Promise<void> = Promise.resolve();

  platformRunEvent: any;

  constructor() {
    this.platformRunEvent = {
      findUnique: async ({ where }: any) => this.events.find((event) => event.id === where.id) ?? null,
      findFirst: async ({ where }: any) => this.filteredEvents(where).sort((a, b) => b.sequence - a.sequence)[0] ?? null,
      findMany: async ({ where, take, skip = 0 }: any) => this.filteredEvents(where).slice(skip, skip + (take ?? Infinity)),
      count: async ({ where }: any) => this.filteredEvents(where).length,
      createMany: async ({ data }: any) => {
        if (this.failCreateMany) throw new Error("fixture createMany failure");
        for (const row of data) this.insert(row);
        return { count: data.length };
      },
      create: async ({ data }: any) => { this.insert(data); return data; },
    };
  }

  platformRun = {
    findMany: async ({ where }: any) => this.run.intentId === where.intentId && this.run.sourceLane === where.sourceLane ? [structuredClone(this.run)] : [],
    findUnique: async ({ where }: any) => this.run.id === where.id ? structuredClone(this.run) : null,
    updateMany: async ({ where, data }: any) => {
      if (where.id !== this.run.id || where.version !== this.run.version) return { count: 0 };
      this.run.version += data.version?.increment ?? 0;
      if (data.currentStage) (this.run as any).currentStage = data.currentStage;
      if (data.status) this.run.status = data.status;
      if ("finishedAt" in data) this.run.finishedAt = data.finishedAt;
      return { count: 1 };
    },
  };
  placementConveyorAttempt = {
    findUnique: async ({ where }: any) => where.platformRunId === this.run.id || where.id === this.attempt.id ? this.attempt : null,
    findFirst: async ({ where }: any) => {
      const rows = [this.attempt, this.nextAttempt].filter(Boolean);
      return rows.find((attempt) => (!where.conveyorId || attempt.conveyorId === where.conveyorId) && (!where.status || attempt.status === where.status)) ?? null;
    },
    findMany: async ({ where, take }: any) => {
      const rows = [this.attempt, this.nextAttempt].filter(Boolean).filter((attempt) => {
        if (where.siteId && attempt.siteId !== where.siteId) return false;
        if (where.status && attempt.status !== where.status) return false;
        if (where.platformRunId?.not === null && !attempt.platformRunId) return false;
        if (where.NOT?.platformRunId && attempt.platformRunId === where.NOT.platformRunId) return false;
        if (where.conveyor?.status && attempt.conveyor.status !== where.conveyor.status) return false;
        return true;
      });
      return rows.slice(0, take ?? rows.length);
    },
    count: async ({ where }: any) => [this.attempt, this.nextAttempt].filter(Boolean).filter((attempt) =>
      (!where.conveyorId || attempt.conveyorId === where.conveyorId) && (!where.status || attempt.status === where.status)
    ).length,
    updateMany: async ({ where, data }: any) => {
      if (where.id && where.id !== this.attempt.id || where.platformRunId && where.platformRunId !== this.attempt.platformRunId
        || where.status && where.status !== this.attempt.status || where.leaseOwner && where.leaseOwner !== this.attempt.leaseOwner
        || where.leaseGeneration !== undefined && where.leaseGeneration !== this.attempt.leaseGeneration
        || where.leaseExpiresAt instanceof Date && where.leaseExpiresAt.getTime() !== this.attempt.leaseExpiresAt?.getTime()) return { count: 0 };
      Object.assign(this.attempt, data);
      return { count: 1 };
    },
    update: async ({ data }: any) => Object.assign(this.attempt, data),
    create: async ({ data }: any) => { this.nextAttempt = { ...data, platformRunId: null, conveyor: this.attempt.conveyor }; return this.nextAttempt; },
  };
  placementConveyor = {
    findUnique: async ({ where }: any) => where.id === this.attempt.conveyor.id ? this.attempt.conveyor : null,
    update: async ({ data }: any) => Object.assign(this.attempt.conveyor, data),
  };
  projectRun = { update: async ({ data }: any) => Object.assign(this.attempt.conveyor.projectRun, data) };
  project = { update: async ({ data }: any) => Object.assign(this.attempt.conveyor.projectRun.project, data) };
  budgetLedgerEntry = {
    aggregate: async () => ({ _sum: { committedUsd: null, inputTokens: null, outputTokens: null } }),
    count: async () => 0,
    findMany: async () => [],
    findFirst: async ({ where }: any) => this.budgetEntries.find((entry) => entry.intentRef === where.intentRef
      && entry.operation === where.operation && where.ordinal.in.includes(entry.ordinal) && where.status.in.includes(entry.status)) ?? null,
    updateMany: async () => ({ count: 1 }),
    findUnique: async () => ({ status: "COMMITTED", mutationIntentId: "mutation-crash" }),
  };
  placementMutationIntent = {
    count: async ({ where }: any) => this.mutationIntents.filter((intent) =>
      (!where.runId || intent.runId === where.runId)
      && (!where.status?.in || where.status.in.includes(intent.status))).length,
    findMany: async ({ where, take }: any = { where: {} }) => this.mutationIntents.filter((intent) =>
      (!where.runId || intent.runId === where.runId)
      && (!where.fulfillmentRef || intent.fulfillmentRef === where.fulfillmentRef)
      && (!where.operation || intent.operation === where.operation)
      && (!where.sourceLane || intent.sourceLane === where.sourceLane)
      && (!where.status?.in || where.status.in.includes(intent.status))).slice(0, take ?? Infinity),
    findFirst: async ({ where }: any = { where: {} }) => this.mutationIntents.find((intent) =>
      (!where.fulfillmentRef || intent.fulfillmentRef === where.fulfillmentRef)
      && (!where.operation || intent.operation === where.operation)
      && (!where.sourceLane || intent.sourceLane === where.sourceLane)
      && (!where.status?.in || where.status.in.includes(intent.status))) ?? null,
    findUnique: async ({ where }: any) => this.mutationIntents.find((intent) => intent.id === where.id) ?? null,
    update: async ({ where, data }: any) => {
      const intent = this.mutationIntents.find((candidate) => candidate.id === where.id);
      if (intent) Object.assign(intent, data);
      return intent ?? null;
    },
  };
  platformAccount = { findFirst: async () => null };
  placementAttempt = {
    count: async ({ where }: any) => this.placementAttempts.filter((attempt) => !where.runId || attempt.runId === where.runId).length,
    create: async ({ data }: any) => {
      const created = { id: `placement-${this.placementAttempts.length + 1}`, ...data };
      this.placementAttempts.push(created);
      return created;
    },
    findMany: async ({ where }: any) => this.placementAttempts.filter((attempt) => !where.runId || attempt.runId === where.runId),
    findFirst: async ({ where }: any) => this.placementAttempts.find((attempt) =>
      (!where.runId || attempt.runId === where.runId)
      && (!where.mutationIntentId || attempt.mutationIntentId === where.mutationIntentId)
      && (!where.sourceLane || attempt.sourceLane === where.sourceLane)
      && (!where.status || attempt.status === where.status)) ?? null,
    upsert: async ({ where, create }: any) => {
      const existing = this.placementAttempts.find((attempt) => attempt.idempotencyKey === where.idempotencyKey);
      if (existing) return existing;
      const created = { id: `placement-${this.placementAttempts.length + 1}`, ...create };
      this.placementAttempts.push(created);
      return created;
    },
    updateMany: async ({ where, data }: any) => {
      const matches = this.placementAttempts.filter((attempt) =>
        (!where.runId || attempt.runId === where.runId)
        && (!where.mutationIntentId || attempt.mutationIntentId === where.mutationIntentId)
        && (!where.sourceLane || attempt.sourceLane === where.sourceLane)
        && (!where.status || attempt.status === where.status));
      matches.forEach((attempt) => Object.assign(attempt, data));
      return { count: matches.length };
    },
  };
  siteAccountCredential = {
    findMany: async ({ where, take }: any) => this.credentials.filter((credential) =>
      (!where.runId || credential.runId === where.runId)
      && (!where.intentId || credential.intentId === where.intentId)
      && (!where.siteId || credential.siteId === where.siteId)
      && (!where.sourceLane || credential.sourceLane === where.sourceLane)
      && (!where.status || (typeof where.status === "string" ? credential.status === where.status : where.status.in.includes(credential.status)))
      && (!("firstSubmittedAt" in where) || credential.firstSubmittedAt === where.firstSubmittedAt)
      && (!("mutationIntentId" in where) || credential.mutationIntentId === where.mutationIntentId)).slice(0, take ?? Infinity),
    findUnique: async ({ where }: any) => this.credentials.find((credential) => credential.id === where.id) ?? null,
    updateMany: async ({ where, data }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      const matches = this.credentials.filter((credential) =>
        (!ids || ids.includes(credential.id))
        && (!where.runId || credential.runId === where.runId)
        && (!where.intentId || credential.intentId === where.intentId)
        && (!where.sourceLane || credential.sourceLane === where.sourceLane)
        && (!where.status || credential.status === where.status)
        && (!("firstSubmittedAt" in where) || credential.firstSubmittedAt === where.firstSubmittedAt)
        && (!("mutationIntentId" in where) || credential.mutationIntentId === where.mutationIntentId));
      matches.forEach((credential) => Object.assign(credential, data));
      return { count: matches.length };
    },
  };
  registrationMailReservationLifecycle = {
    findMany: async () => this.registrationMailReservations,
    findUnique: async ({ where }: any) => this.registrationMailReservations.find((reservation) => reservation.id === where.id) ?? null,
    count: async ({ where }: any) => this.registrationMailReservations.filter((reservation) =>
      (!where.status?.in || where.status.in.includes(reservation.status))
      && (!where.OR || where.OR.some((condition: any) => Object.entries(condition.receipt).every(([key, value]) => reservation.receipt[key] === value)))).length,
    updateMany: async ({ where, data }: any) => {
      const matches = this.registrationMailReservations.filter((reservation) =>
        (!where.status?.in || where.status.in.includes(reservation.status))
        && (!where.OR || where.OR.some((condition: any) => Object.entries(condition.receipt).every(([key, value]) => reservation.receipt[key] === value))));
      matches.forEach((reservation) => Object.assign(reservation, data));
      return { count: matches.length };
    },
  };
  registrationMailboxLease = {
    findUnique: async ({ where }: any) => this.registrationMailboxLeases.find((lease) => lease.id === where.id) ?? null,
    count: async ({ where }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      return this.registrationMailboxLeases.filter((lease) => (!ids || ids.includes(lease.id)) && (!where.status || lease.status === where.status)).length;
    },
    updateMany: async ({ where, data }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      const matches = this.registrationMailboxLeases.filter((lease) =>
        (!ids || ids.includes(lease.id))
        && (!where.status || lease.status === where.status)
        && (!("mutationIntentId" in where) || lease.mutationIntentId === where.mutationIntentId));
      matches.forEach((lease) => Object.assign(lease, data));
      return { count: matches.length };
    },
  };
  registrationExecutionApprovalConsumption = {
    count: async () => 0,
    findMany: async () => [],
    updateMany: async () => ({ count: 1 }),
    findUnique: async () => ({ status: "CONSUMED", mutationIntentId: "mutation-crash" }),
  };
  resourceLease = {
    findFirst: async ({ where }: any) => this.resourceLeases.find((lease) =>
      (!where.id?.not || lease.id !== where.id.not)
      && (!where.kind || lease.kind === where.kind)
      && (!where.resourceId || lease.resourceId === where.resourceId)
      && (!where.status || lease.status === where.status)
      && (!where.runId || lease.runId === where.runId)
      && (!where.scope || lease.scope === where.scope)
      && (!where.reason || lease.reason === where.reason)
      && (!where.expiresAt?.gt || lease.expiresAt > where.expiresAt.gt)) ?? null,
    findMany: async ({ where }: any) => this.resourceLeases.filter((lease) =>
      (!where.status || lease.status === where.status) && (!where.runId || lease.runId === where.runId)),
    count: async ({ where }: any = { where: {} }) => this.resourceLeases.filter((lease) =>
      (!where.id?.not || lease.id !== where.id.not)
      && (!where.status || lease.status === where.status)
      && (!where.runId || lease.runId === where.runId)).length,
    create: async ({ data }: any) => {
      const created = { id: `lease-${this.resourceLeases.length + 1}`, status: "active", ...data };
      this.resourceLeases.push(created);
      return created;
    },
    updateMany: async ({ where, data }: any) => {
      const matches = this.resourceLeases.filter((lease) =>
        (!where.id || lease.id === where.id)
        && (!where.kind || lease.kind === where.kind)
        && (!where.resourceId || lease.resourceId === where.resourceId)
        && (!where.status || lease.status === where.status)
        && (!where.ownerId || lease.ownerId === where.ownerId)
        && (where.generation === undefined || lease.generation === where.generation)
        && (!(where.expiresAt instanceof Date) || lease.expiresAt.getTime() === where.expiresAt.getTime())
        && (!where.expiresAt?.lte || lease.expiresAt <= where.expiresAt.lte));
      matches.forEach((lease) => Object.assign(lease, data));
      return { count: matches.length };
    },
  };
  placementEvidence = {
    count: async ({ where }: any = { where: {} }) => this.placementEvidenceRows.filter((row) => !where.runId || row.runId === where.runId).length,
    upsert: async ({ where, create }: any) => {
      const existing = this.placementEvidenceRows.find((row) => row.id === where.id);
      if (existing) return existing;
      this.placementEvidenceRows.push(create);
      return create;
    },
  };

  async $executeRaw() { return 1; }
  async $transaction<T>(work: (tx: this) => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const prior = this.serial;
    this.serial = prior.then(() => next);
    await prior;
    const snapshot = { events: structuredClone(this.events), run: structuredClone(this.run), attempt: structuredClone(this.attempt), resourceLeases: structuredClone(this.resourceLeases), placementAttempts: structuredClone(this.placementAttempts), placementEvidenceRows: structuredClone(this.placementEvidenceRows) };
    try { return await work(this); }
    catch (error) { this.events = snapshot.events; Object.assign(this.run, snapshot.run); this.attempt = snapshot.attempt; this.resourceLeases = snapshot.resourceLeases; this.placementAttempts = snapshot.placementAttempts; this.placementEvidenceRows = snapshot.placementEvidenceRows; throw error; }
    finally { release(); }
  }

  addPendingAttempt(id: string) {
    this.attempt.conveyor.status = "RUNNING";
    this.attempt.conveyorId = this.attempt.conveyor.id;
    this.nextAttempt = {
      id,
      conveyorId: this.attempt.conveyor.id,
      platformRunId: null,
      inputIndex: 1,
      attemptNumber: 1,
      status: "PENDING",
      conveyor: this.attempt.conveyor,
    };
  }

  private insert(row: any) {
    if (this.events.some((event) => event.id === row.id || event.runId === row.runId && event.sequence === row.sequence)) throw Object.assign(new Error("unique"), { code: "P2002" });
    this.events.push({ ...structuredClone(row), createdAt: new Date("2026-08-17T12:00:00.000Z") });
  }
  private filteredEvents(where: any) {
    return this.events.filter((event) => {
      if (where.runId && typeof where.runId === "string" && event.runId !== where.runId) return false;
      if (where.runId?.in && !where.runId.in.includes(event.runId)) return false;
      if (where.eventType && event.eventType !== where.eventType) return false;
      if (where.sourceLane && event.sourceLane !== where.sourceLane) return false;
      if (where.run && "finishedAt" in where.run && this.run.finishedAt !== where.run.finishedAt) return false;
      const attemptStatus = where.run?.placementConveyorAttempt?.is?.status;
      if (attemptStatus && this.attempt.status !== attemptStatus) return false;
      const path = where.payload?.path?.[0];
      if (path && event.payload?.[path] !== where.payload.equals) return false;
      return true;
    });
  }
}
