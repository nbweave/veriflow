import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, parseCanonicalStructuredPageState, parseFulfillmentAdvancedCaptchaAuthority, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { assertFulfillmentMutationWorkScope, assertFulfillmentProxyCostLineageTx, assertVNextAdapterApproval, bindFulfillmentProxy, confirmedCandidateReplayMismatch, confirmedSemanticAdapterDrift, durableCanonicalTrace, freshCredentialConfirmationLineage, fulfillmentMutationGrantOrigins, fulfillmentMutationRequestCeiling, fulfillmentWorkClaimCeiling, invalidateDegradedSemanticAdapterTx, invalidateFailedCandidateReplayTx, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository, recordVNextReplayCandidate, recoverSubmittedLoginMailVerificationTx, releaseNeverSubmittedRegistrationResourcesTx, selectFulfillmentEntryCandidate, submittedLoginMailRecoveryAuthorizationValid, submittedRegistrationAuthRecoverySource } from "./platform-placement-fulfillment-durable";
import { CanonicalTraceCompiler, ExecutionPlanner, PublicPlacementVerifier, type CanonicalTraceStep, type PlacementIntentRef } from "./platform-placement-fulfillment";
import { mutationReconciliationReceiptRef, mutationSettlementReceiptRef } from "./platform-mutation-admission";
import { forecastProjectRouteCost } from "./platform-provider-cost";
import { stableSerialize } from "./platform-domain";
import { assertAccountRecoveryMutationScope, usableVerificationReservationTx } from "./platform-placement-fulfillment-durable";


// ---- fixtures copied verbatim from platform-placement-fulfillment-durable.test.ts (helpers only) ----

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
  platformAccounts: any[] = [];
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
    siteId: "site-1", domain: "site.test", inputIndex: 0, site: { id: "site-1", domain: "site.test" },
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
  /** Rows that already exist on the conveyor besides `attempt`/`nextAttempt`. Only `count` sees them, which is exactly
   *  what a test needs to drive the transactional cap guard without disturbing the settlement path. */
  extraAttempts: any[] = [];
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
    count: async ({ where }: any) => [this.attempt, this.nextAttempt, ...this.extraAttempts].filter(Boolean).filter((attempt: any) =>
      (!where.conveyorId || attempt.conveyorId === where.conveyorId) && (!where.status || attempt.status === where.status)
      && (where.inputIndex === undefined || attempt.inputIndex === where.inputIndex)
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
  platformAccount = {
    findFirst: async ({ where }: any) => this.platformAccounts.find((account) => Object.entries(where).every(([key, value]) => account[key] === value)) ?? null,
    create: async ({ data }: any) => { const account = { id: `account-${this.platformAccounts.length + 1}`, ...data }; this.platformAccounts.push(account); return account; },
    update: async ({ where, data }: any) => Object.assign(this.platformAccounts.find((account) => account.id === where.id), data),
  };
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
        && (!("mutationIntentId" in where) || credential.mutationIntentId === where.mutationIntentId)
        && (!(where.confirmedAt && typeof where.confirmedAt === "object" && "not" in where.confirmedAt) || where.confirmedAt.not !== null || credential.confirmedAt != null)
        && (!where.OR || where.OR.some((branch: any) => branch.runId === null ? credential.runId == null
          : branch.runId?.not !== undefined ? credential.runId != null && credential.runId !== branch.runId.not : true)));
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
    const snapshot = { mutationIntents: structuredClone(this.mutationIntents), platformAccounts: structuredClone(this.platformAccounts), credentials: structuredClone(this.credentials), events: structuredClone(this.events), run: structuredClone(this.run), attempt: structuredClone(this.attempt), resourceLeases: structuredClone(this.resourceLeases), placementAttempts: structuredClone(this.placementAttempts), placementEvidenceRows: structuredClone(this.placementEvidenceRows) };
    try { return await work(this); }
    catch (error) { this.mutationIntents = snapshot.mutationIntents; this.platformAccounts = snapshot.platformAccounts; this.credentials = snapshot.credentials; this.events = snapshot.events; Object.assign(this.run, snapshot.run); this.attempt = snapshot.attempt; this.resourceLeases = snapshot.resourceLeases; this.placementAttempts = snapshot.placementAttempts; this.placementEvidenceRows = snapshot.placementEvidenceRows; throw error; }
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
      const path = where.payload?.path;
      if (path && path.reduce((value:any,key:string)=>value?.[key],event.payload) !== where.payload.equals) return false;
      return true;
    });
  }
}

describe("submitted-account recovery: independent adversarial regression (durable)", () => {
  const MARKER = { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" } as const;
  const firstSubmittedAt = new Date("2026-08-17T11:50:00.000Z");

  function recoveryFixture(now: () => Date, mail: { leaseStatus?: string; leaseExpiresAt?: Date; lifecycleExpiresAt?: Date; consumedAt?: Date | null } = {}) {
    const fixture = harness(now);
    const candidate = vnextStagedLoginCandidateContract();
    Object.assign(fixture.db.attempt, { route: "UNKNOWN", blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1", candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash } });
    (fixture.db as any).vNextAdapterCandidateDraft = { findUnique: async () => ({ id: "candidate-1", siteId: "site-1", status: "CANARY_ELIGIBLE", candidateRef: candidate.candidateRef, contract: candidate }) };
    Object.assign(fixture.db.attempt.conveyor.policy, {
      maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0,
      existingAccountsByDomain: { "site.test": { credentialId: MARKER.credentialId, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL" } },
      accountRecovery: MARKER,
    });
    const email = "user@site.test";
    fixture.db.credentials.push({
      id: MARKER.credentialId, siteId: "site-1", emailAccountId: "mailbox-1",
      emailAccount: { id: "mailbox-1", email, status: "used", secretRef: "mail-secret" },
      secretRef: `registration_provisioning_${"a".repeat(24)}`, status: "submitted", confirmedAt: null,
      firstSubmittedAt, mutationIntentId: "registration-mutation-1", sourceLane: "VNEXT",
      runId: "registration-run-1", intentId: "registration-fulfillment-1",
      registrationPlanHash: "plan-hash", registrationAuthorityPlanHash: "authority-plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: "allocation-lease-1", registrationReceiptId: "allocation-receipt-1",
    });
    fixture.db.mutationIntents.push({
      id: "registration-mutation-1", runId: "registration-run-1", siteId: "site-1",
      fulfillmentRef: "registration-fulfillment-1", operation: "REGISTRATION_SUBMIT", targetLinkId: null,
      sourceLane: "VNEXT", status: "SETTLED", reconciliationCode: "INDETERMINATE", mutationGeneration: 1,
      dispatchedAt: firstSubmittedAt,
      dispatchReceiptRef: `dispatch:${createHash("sha256").update("registration-mutation-1").digest("hex")}`,
      reconciledAt: new Date("2026-08-17T11:51:00.000Z"),
      settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
    });
    const freshnessAfter = new Date("2026-08-17T11:45:00.000Z");
    const receiptCanonical = {
      schemaVersion: "registration-mail-reservation-v1", domain: "site.test", manifestHash: "a".repeat(64), authorityHash: "b".repeat(64),
      snapshotHash: "c".repeat(64), registrationPlanHash: "plan-hash", siteId: "site-1", mailboxBindingHash: "binding-hash", emailAccountId: "mailbox-1",
      recipientHash: createHash("sha256").update(stableSerialize({ schemaVersion: "registration-mail-recipient-v1", recipient: email })).digest("hex"),
      executionOperationHash: "d".repeat(64), purposeRevision: "vnext-registration:registration-run-1", policyRevision: "registration-mail-reservation-v1",
      freshnessAfter, allowedHosts: ["site.test"], allowedHostsHash: "e".repeat(64), expiresAt: new Date("2026-08-17T12:05:00.000Z"),
    };
    const reservationReceipt = { id: "mail-reservation-receipt-1", ...receiptCanonical, reservationHash: createHash("sha256").update(stableSerialize(receiptCanonical)).digest("hex") };
    // The incident's shape by default: the 35 minute lease and the reservation both ended long ago.
    fixture.db.registrationMailboxLeases.push({
      id: "allocation-lease-1", status: mail.leaseStatus ?? "active", releasedAt: null, expiresAt: mail.leaseExpiresAt ?? new Date("2026-08-17T11:25:00.000Z"),
      siteId: "site-1", domain: "site.test", ownerIdentity: "owner-identity", emailAccountId: "mailbox-1", registrationPlanHash: "plan-hash",
      receipt: { id: "allocation-receipt-1", leaseId: "allocation-lease-1", ownerIdentity: "owner-identity", domain: "site.test", siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "plan-hash" },
    });
    fixture.db.registrationMailReservations.push({
      id: "reservation-lifecycle-1", receiptId: reservationReceipt.id, status: "ACTIVE",
      brokerReservationId: "broker-reservation-1", executionOperationHash: receiptCanonical.executionOperationHash,
      expiresAt: mail.lifecycleExpiresAt ?? new Date("2026-08-17T11:59:00.000Z"), consumedAt: mail.consumedAt ?? null, cancelledAt: null, expiredAt: null,
      createdAt: freshnessAfter, receipt: reservationReceipt,
    });
    const accounts: any[] = [];
    (fixture.db as any).platformAccount = {
      findFirst: async () => null,
      create: vi.fn(async ({ data }: any) => { const created = { id: `platform-account-${accounts.length + 1}`, ...data }; accounts.push(created); return created; }),
      update: vi.fn(),
    };
    // Faithful to the run and OR filters the retry fence uses.
    fixture.db.placementMutationIntent.findFirst = (async ({ where }: any = { where: {} }) => fixture.db.mutationIntents.find((intent) =>
      (!where.runId || intent.runId === where.runId)
      && (!where.fulfillmentRef || intent.fulfillmentRef === where.fulfillmentRef)
      && (!where.operation || intent.operation === where.operation)
      && (!where.sourceLane || intent.sourceLane === where.sourceLane)
      && (!where.status || (typeof where.status === "string" ? intent.status === where.status : where.status.in.includes(intent.status)))
      && (!where.OR || where.OR.some((condition: any) => (!condition.operation || intent.operation === condition.operation)
        && (!condition.status?.in || condition.status.in.includes(intent.status))))) ?? null) as never;
    const original = { intent: structuredClone(fixture.db.mutationIntents[0]), credentialLineage: { runId: "registration-run-1", intentId: "registration-fulfillment-1", mutationIntentId: "registration-mutation-1" } };
    return { fixture, accounts, original };
  }

  async function ensureAt(fixture: ReturnType<typeof harness>, kind: string, state: Record<string, unknown> = {}) {
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    Object.assign(accepted.payload.state, state);
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = kind;
    return { workRef, accepted };
  }

  const observedState = () => ({
    milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: passwordVocabularyState(),
  });

  function loginProofState(): StructuredPageState {
    const base = passwordVocabularyState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base, observationId: "observation-login-proof",
      session: { ...base.session, contextGeneration: 2, mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" },
    };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  }

  function receipt(workRef: string, generation: number, now: Date, fact: unknown): FulfillmentWorkerReceipt {
    return { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation, startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: fact as never };
  }

  const requestedKinds = (fixture: ReturnType<typeof harness>) => fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").map((event) => event.payload.work.kind);

  // ===================================================================================================================
  // New adversarial regression below. The helpers above (recoveryFixture, ensureAt, receipt, ...) are verbatim copies
  // of this package's local test fixtures, so no author test file is edited.
  // ===================================================================================================================
  const NOON = new Date("2026-08-17T12:00:00.000Z");
  const ORIGINAL_RUN = "registration-run-1";
  const mailCurrent = { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:30:00.000Z") };
  /** D1: activation evidence lives only on the canonical parsed page state. */
  function evidenceState(emailVerification: StructuredPageState["session"]["emailVerification"] = "PENDING", businessCheckpoint?: string): StructuredPageState {
    const base = passwordVocabularyState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base, observationId: `observation-evidence-${emailVerification}-${businessCheckpoint ?? "none"}`,
      session: { ...base.session, emailVerification },
      progress: { ...base.progress, ...(businessCheckpoint ? { businessCheckpoint } : {}) },
    };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  }
  const absent = (pageState: StructuredPageState = evidenceState()) => ({ kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState, publicUrl: null });

  /** Seeds events of the original registration run so C8 can prove they are never touched. */
  function seedOriginalRunEvents(fixture: ReturnType<typeof harness>) {
    fixture.db.events.push(
      { id: "orig-event-1", runId: ORIGINAL_RUN, eventType: "ORIGINAL_RUN_NOTE_ACCEPTED", sequence: 1, payload: { note: "original accepted" }, createdAt: new Date("2026-08-17T11:40:00.000Z") },
      { id: "orig-event-2", runId: ORIGINAL_RUN, eventType: "ORIGINAL_RUN_NOTE_SETTLED", sequence: 2, payload: { note: "original settled indeterminate" }, createdAt: new Date("2026-08-17T11:51:00.000Z") },
    );
    return structuredClone(fixture.db.events.filter((event) => event.runId === ORIGINAL_RUN));
  }
  const originalEvents = (fixture: ReturnType<typeof harness>) => fixture.db.events.filter((event) => event.runId === ORIGINAL_RUN);

  /** The credential row and the original registration intent, as the C8 snapshot. */
  const originalSnapshot = (fixture: ReturnType<typeof harness>) => ({
    intent: structuredClone(fixture.db.mutationIntents.find((intent) => intent.id === "registration-mutation-1")),
    lease: structuredClone(fixture.db.registrationMailboxLeases[0]),
    reservation: structuredClone(fixture.db.registrationMailReservations[0]),
    credentialLineage: (({ runId, intentId, mutationIntentId, firstSubmittedAt, secretRef, registrationPlanHash, registrationBindingHash, registrationOwnerIdentity, registrationLeaseId, registrationReceiptId, siteId, emailAccountId }) =>
      ({ runId, intentId, mutationIntentId, firstSubmittedAt, secretRef, registrationPlanHash, registrationBindingHash, registrationOwnerIdentity, registrationLeaseId, registrationReceiptId, siteId, emailAccountId }))(fixture.db.credentials[0]),
  });

  async function pendingLoginFlow(now: Date, mail: Parameters<typeof recoveryFixture>[1], fact: unknown = absent()) {
    const built = recoveryFixture(() => now, mail);
    const { fixture } = built;
    const events = seedOriginalRunEvents(fixture);
    fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
    const { workRef } = await ensureAt(fixture, "RECONCILE", {
      ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT",
    });
    const before = originalSnapshot(fixture);
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");
    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, fact));
    return { ...built, view, before, events };
  }

  describe("C6 mail authority is checked against now, exactly", () => {
    it("amended: even with lease, reservation and receipt all current, a recovery is NOT authorised for VERIFY_EMAIL - it stops as activation-needed", async () => {
      const { fixture, view, before, events } = await pendingLoginFlow(NOON, mailCurrent);
      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" } });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.events.some((event) => /VERIFICATION_ARTIFACT|SUBMITTED_LOGIN_MAIL_RECOVERY/u.test(event.eventType))).toBe(false);
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
    });

    it("control for the ordinary lane (unchanged): the same current mail state still authorises one verification when the state is NOT a recovery", async () => {
      const { fixture } = recoveryFixture(() => NOON, mailCurrent);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
      const { accountRecovery: _marker, ...unmarked } = accepted.state;
      const authorize = (state: unknown) => recoverSubmittedLoginMailVerificationTx(fixture.db as never, { run: fixture.db.run, intent: accepted.intent, state: state as never, fact: absent() as never, now: NOON });
      const base = { ...unmarked, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: passwordVocabularyState(), credentialRef: MARKER.credentialId, authStateRef: "a", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT" };
      await expect(authorize(base)).resolves.toMatchObject({ reservationLifecycleId: "reservation-lifecycle-1" });
      await expect(authorize({ ...base, accountRecovery: MARKER })).resolves.toBeNull();
    });

    it("activation-needed holds with no mail data at all: no lease, no reservation, no allocation receipt", async () => {
      const built = recoveryFixture(() => NOON, mailCurrent);
      built.fixture.db.registrationMailboxLeases.length = 0;
      built.fixture.db.registrationMailReservations.length = 0;
      built.fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
      const { workRef } = await ensureAt(built.fixture, "RECONCILE", { ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT" });
      const claimed = await built.fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");
      const view = await built.fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, absent()));
      expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: "account-recovery:activation-needed" } });
      expect(requestedKinds(built.fixture)).toEqual(["RECONCILE"]);
    });

    const cases: Array<[string, (now: Date) => Parameters<typeof recoveryFixture>[1], Array<(fixture: ReturnType<typeof harness>) => void>, Date?]> = [
      ["the reservation expiring exactly at now", (now) => ({ ...mailCurrent, lifecycleExpiresAt: now }), []],
      ["the reservation expired one millisecond before now", (now) => ({ ...mailCurrent, lifecycleExpiresAt: new Date(now.getTime() - 1) }), []],
      ["the allocation lease expiring exactly at now", (now) => ({ ...mailCurrent, leaseExpiresAt: now }), []],
      ["the allocation lease expired one millisecond before now", (now) => ({ ...mailCurrent, leaseExpiresAt: new Date(now.getTime() - 1) }), []],
      ["a consumed reservation", () => ({ ...mailCurrent, consumedAt: new Date("2026-08-17T11:55:00.000Z") }), []],
      ["a cancelled reservation", () => mailCurrent, [(fixture) => { fixture.db.registrationMailReservations[0].cancelledAt = new Date("2026-08-17T11:55:00.000Z"); }]],
      ["a reservation whose status is no longer ACTIVE", () => mailCurrent, [(fixture) => { fixture.db.registrationMailReservations[0].status = "EXPIRED"; }]],
      ["a reservation whose status is CONSUMED", () => mailCurrent, [(fixture) => { fixture.db.registrationMailReservations[0].status = "CONSUMED"; }]],
      ["a released lease", () => ({ ...mailCurrent, leaseStatus: "released" }), []],
      ["an expired-status lease that has a future expiry", () => ({ ...mailCurrent, leaseStatus: "expired" }), []],
      ["a lease with releasedAt set", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].releasedAt = new Date("2026-08-17T11:58:00.000Z"); }]],
      ["a lease owned by another credential's registration", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].ownerIdentity = "owner-of-another-credential"; }]],
      ["a lease on another mailbox", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].emailAccountId = "mailbox-other"; }]],
      ["a lease for another registration plan", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].registrationPlanHash = "plan-other"; }]],
      ["a lease whose receipt belongs to another lease", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].receipt.leaseId = "lease-other"; }]],
      ["a lease that is not the credential's registration lease", () => mailCurrent, [(fixture) => { fixture.db.credentials[0].registrationLeaseId = "lease-of-another-credential"; }]],
      ["a lease for another domain", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].domain = "other.test"; }]],
      ["a lease for another site", () => mailCurrent, [(fixture) => { fixture.db.registrationMailboxLeases[0].siteId = "site-other"; }]],
      ["a reservation receipt that expired before now (now just after the receipt's 12:05 expiry)", () => mailCurrent, [], new Date("2026-08-17T12:05:00.001Z")],
      ["a reservation receipt expiring exactly at now", () => mailCurrent, [], new Date("2026-08-17T12:05:00.000Z")],
    ];

    it.each(cases)("%s: activation-needed, no VERIFY_EMAIL, no authorisation, nothing reopened or extended", async (_label, mail, mutate, at) => {
      const now = at ?? NOON;
      const built = recoveryFixture(() => now, mail(now));
      const { fixture } = built;
      const events = seedOriginalRunEvents(fixture);
      mutate.forEach((apply) => apply(fixture));
      fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
      const { workRef } = await ensureAt(fixture, "RECONCILE", { ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT" });
      const before = originalSnapshot(fixture);
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");

      const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, absent()));

      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" } });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY")).toBe(false);
      expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" || event.eventType === "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).toBe(false);
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
    });

    it("amended: one millisecond before the reservation and the lease end, authority is still NOT granted in a recovery", async () => {
      const { fixture, view } = await pendingLoginFlow(NOON, { leaseExpiresAt: new Date(NOON.getTime() + 1), lifecycleExpiresAt: new Date(NOON.getTime() + 1) });
      expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: "account-recovery:activation-needed" } });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY")).toBe(false);
    });

    it("amended: no authorisation is ever issued for a recovery state - not the first, not a second, whatever the mail state", async () => {
      for (const mail of [mailCurrent, { leaseExpiresAt: new Date(NOON.getTime() + 1), lifecycleExpiresAt: new Date(NOON.getTime() + 1) }, { ...mailCurrent, lifecycleExpiresAt: new Date(NOON.getTime() + 86_400_000), leaseExpiresAt: new Date(NOON.getTime() + 86_400_000) }]) {
        const { fixture } = recoveryFixture(() => NOON, mail);
        await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
        const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
        const state = { ...accepted.state, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: passwordVocabularyState(), credentialRef: MARKER.credentialId, authStateRef: "a", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT", accountRecovery: MARKER };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(recoverSubmittedLoginMailVerificationTx(fixture.db as never, { run: fixture.db.run, intent: accepted.intent, state: state as never, fact: absent() as never, now: NOON })).resolves.toBeNull();
        }
        expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY")).toBe(false);
      }
    });
  });

  describe("C6 a reservation is usable for a recovery only while current", () => {
    const boundary = (offsetMs: number) => new Date(NOON.getTime() + offsetMs);
    async function usable(lifecycle: Record<string, unknown>, accountRecovery: unknown, withRecoveryEvent = false) {
      const { fixture } = recoveryFixture(() => NOON, mailCurrent);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
      if (withRecoveryEvent) {
        const authorization = (await recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
          run: fixture.db.run, intent: accepted.intent,
          state: { ...(({ accountRecovery: _m, ...rest }) => rest)(accepted.state), milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", latestPageState: passwordVocabularyState(), credentialRef: MARKER.credentialId, authStateRef: "a", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT" } as never,
          fact: absent() as never, now: new Date("2026-08-17T11:59:00.000Z"),
        }))!;
        fixture.db.events.push({ id: authorization.eventId, runId: "run-1", eventType: "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY", writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT", sequence: 99,
          payload: { schemaVersion: "fulfillment-submitted-login-mail-recovery/v1", fulfillmentRef: accepted.state.ref, credentialRef: MARKER.credentialId, reservationLifecycleId: "reservation-lifecycle-1", authorizedAt: authorization.authorizedAt, authorizationExpiresAt: authorization.authorizationExpiresAt } });
      }
      Object.assign(fixture.db.registrationMailReservations[0], lifecycle);
      const { accountRecovery: _stateMarker, ...unmarked } = accepted.state;
      const state = { ...unmarked, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "VERIFICATION_REQUIRED", latestPageState: passwordVocabularyState(), credentialRef: MARKER.credentialId, authStateRef: "a", mailboxLeaseRef: "reservation-lifecycle-1", pendingReconciliation: null, ...(accountRecovery ? { accountRecovery } : {}) };
      return usableVerificationReservationTx(fixture.db as never, { runId: "run-1", fulfillmentRef: accepted.state.ref, state: state as never, now: NOON, distinguishEnded: true });
    }

    it("a reservation meeting EMAIL_VERIFICATION_MIN_WAIT_MS (5000ms) is usable; shorter remaining TTLs are refused (EQUIVALENT_STRICTER_GUARD on eca0552)", async () => {
      await expect(usable({ expiresAt: boundary(5_000) }, MARKER)).resolves.toMatchObject({ id: "reservation-lifecycle-1" });
      await expect(usable({ expiresAt: boundary(4_999) }, MARKER)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
      await expect(usable({ expiresAt: boundary(1) }, MARKER)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });

    it.each([
      ["exactly at now", { expiresAt: boundary(0) }],
      ["one millisecond before now", { expiresAt: boundary(-1) }],
      ["an hour ago", { expiresAt: boundary(-3_600_000) }],
      ["consumed while still unexpired", { expiresAt: boundary(60_000), consumedAt: boundary(-1000) }],
      ["cancelled while still unexpired", { expiresAt: boundary(60_000), cancelledAt: boundary(-1000) }],
      ["no longer ACTIVE while unexpired", { expiresAt: boundary(60_000), status: "CONSUMED" }],
    ])("is refused for a recovery when the reservation is %s, with or without a bounded-recovery authorization event", async (_label, lifecycle) => {
      await expect(usable(lifecycle, MARKER)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
      await expect(usable(lifecycle, MARKER, true)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });

    it("the ordinary lane is unchanged: an expired reservation may still use a valid bounded-recovery authorization", async () => {
      await expect(usable({ expiresAt: boundary(-60_000) }, undefined, true)).resolves.toMatchObject({ id: "reservation-lifecycle-1" });
      await expect(usable({ expiresAt: boundary(-60_000) }, undefined, false)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });
  });

  describe("C4/C5/C8 every outcome, end to end through the repository", () => {
    async function confirmedByCleanLogin(now = NOON) {
      const built = recoveryFixture(() => now);
      const { fixture } = built;
      const events = seedOriginalRunEvents(fixture);
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const before = originalSnapshot(fixture);
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
        kind: "CLEAN_LOGIN_COMPLETED", pageState: loginProofState(), accountProofRef: "account-proof-1", credentialRef: MARKER.credentialId,
        authStateRef: "fulfillment_auth_recovered_1", mutationIntentRef: null, freshContextGeneration: 2,
      }));
      return { ...built, view, before, events };
    }

    it("C4: a clean-login proof stops the run: no PLACE, no public verification, no placement row, no write counted", async () => {
      const { fixture, view, accounts } = await confirmedByCleanLogin();
      expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: "account-recovery:confirmed", next: "NONE" } });
      expect(requestedKinds(fixture)).toEqual(["CLEAN_LOGIN"]);
      expect(fixture.db.placementAttempts).toHaveLength(0);
      expect(fixture.db.placementEvidenceRows).toHaveLength(0);
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "ACCOUNT_PROVEN", accountProven: true, verifiedPublic: false, placementWrites: 0, placementEvidenceId: null });
      expect(fixture.db.run).toMatchObject({ status: "ACCOUNT_PROVEN" });
      expect(fixture.db.run.finishedAt).not.toBeNull();
      expect(fixture.db.mutationIntents.filter((intent) => intent.operation === "PLACEMENT_WRITE")).toHaveLength(0);
      expect(accounts).toHaveLength(1);
      expect(fixture.db.events.filter((event) => /PLACEMENT|PUBLIC_VERIFICATION/u.test(event.eventType) && event.eventType !== "FULFILLMENT_WORK_SETTLED")).toEqual([]);
    });

    it("C8/C5: confirmation keeps the original registration lineage on the credential and leaves the original intent, run events, lease and reservation untouched", async () => {
      const { fixture, before, events } = await confirmedByCleanLogin();
      expect(fixture.db.credentials[0]).toMatchObject({ status: "confirmed", confirmedAt: NOON });
      const after = originalSnapshot(fixture);
      expect(after.credentialLineage).toEqual(before.credentialLineage);
      expect(after.intent).toEqual(before.intent);
      expect(after.lease).toEqual(before.lease);
      expect(after.reservation).toEqual(before.reservation);
      expect(originalEvents(fixture)).toEqual(events);
      expect(fixture.db.events.filter((event) => event.runId !== "run-1" && event.runId !== ORIGINAL_RUN)).toEqual([]);
      expect(fixture.db.mutationIntents.filter((intent) => intent.operation === "REGISTRATION_SUBMIT")).toHaveLength(1);
    });

    it("C4/C8: the reconciled login proof (EFFECT_EXISTS) ends the same way and rewrites nothing of the original", async () => {
      const { fixture, view, before, events } = await pendingLoginFlow(NOON, undefined, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: loginProofState(), publicUrl: null });
      expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: "account-recovery:confirmed" } });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.attempt).toMatchObject({ outcome: "ACCOUNT_PROVEN", accountProven: true, placementWrites: 0 });
      expect(fixture.db.credentials[0]).toMatchObject({ status: "confirmed" });
      const after = originalSnapshot(fixture);
      expect(after).toEqual({ ...before, credentialLineage: before.credentialLineage });
      expect(originalEvents(fixture)).toEqual(events);
    });

    it("C5: rejected leaves the credential submitted and the original intact", async () => {
      const now = NOON;
      const { fixture } = recoveryFixture(() => now);
      const events = seedOriginalRunEvents(fixture);
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const before = originalSnapshot(fixture);
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, { kind: "EXISTING_ACCOUNT_REJECTED", pageState: passwordVocabularyState(), registrationPrefillReady: true, diagnosticRef: "login-rejected" }));
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "LOGIN_FAILED", accountProven: false, blockerCode: "account-recovery:rejected" });
      expect(fixture.db.run).toMatchObject({ status: "FAILED" });
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
      expect(requestedKinds(fixture)).toEqual(["CLEAN_LOGIN"]);
      expect(fixture.db.mutationIntents.filter((intent) => intent.operation === "REGISTRATION_SUBMIT")).toHaveLength(1);
    });

    it("C5: activation-needed leaves the credential submitted with POLICY_BLOCKED and the diagnostic ref", async () => {
      const { fixture, before, events } = await pendingLoginFlow(NOON, undefined);
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "POLICY_BLOCKED", accountProven: false, blockerCode: "account-recovery:activation-needed" });
      expect(fixture.db.run).toMatchObject({ status: "FAILED" });
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
    });

    it("C5: an indeterminate login stays unknown, not activation-needed, not rejected, and the credential stays submitted", async () => {
      const { fixture, view, before } = await pendingLoginFlow(NOON, undefined, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "INDETERMINATE", pageState: passwordVocabularyState(), publicUrl: null });
      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE" } });
      expect((view as { result: { diagnosticRef: string } }).result.diagnosticRef).toMatch(/^account-recovery:unknown:/u);
      expect(fixture.db.attempt.outcome).not.toBe("ACCOUNT_PROVEN");
      expect(fixture.db.attempt.outcome).not.toBe("LOGIN_FAILED");
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
      expect(originalSnapshot(fixture)).toEqual(before);
    });

    it("C5: a human-required stop during login is unknown with its own disposition and leaves the credential submitted", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "login-captcha" }));
      expect(view).toMatchObject({ state: "SETTLED", result: { disposition: "HUMAN_REQUIRED", diagnosticRef: "account-recovery:unknown:login-captcha" } });
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "HUMAN_REQUIRED", accountProven: false });
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
    });

    it("GAP: a worker-supplied stop diagnostic cannot impersonate 'account-recovery:rejected' and invalidate the classification", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "OPERATOR", diagnosticRef: "account-recovery:rejected" }));
      // "rejected" is only earned by explicit negative login evidence (EXISTING_ACCOUNT_REJECTED).
      expect(fixture.db.attempt.outcome).not.toBe("LOGIN_FAILED");
      expect(fixture.db.attempt.blockerCode).toMatch(/^account-recovery:unknown:/u);
    });

    it("GAP: a CLEAN_LOGIN proof that names a different credential does not confirm that other credential", async () => {
      const now = NOON;
      const { fixture } = recoveryFixture(() => now);
      fixture.db.credentials.push({ id: "credential-other", siteId: "site-1", status: "submitted", confirmedAt: null, secretRef: "other-secret", sourceLane: "VNEXT", firstSubmittedAt });
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
        kind: "CLEAN_LOGIN_COMPLETED", pageState: loginProofState(), accountProofRef: "account-proof-1", credentialRef: "credential-other",
        authStateRef: "fulfillment_auth_recovered_1", mutationIntentRef: null, freshContextGeneration: 2,
      })).catch(() => undefined);
      expect(fixture.db.credentials.find((credential) => credential.id === "credential-other")).toMatchObject({ status: "submitted", confirmedAt: null });
    });
  });

  describe("C3 work and mutation authority inside a recovery", () => {
    it.each(["REGISTRATION_SUBMIT", "PLACEMENT_WRITE", "EMAIL_VERIFICATION_SUBMIT"] as const)("the mutation authority refuses a %s admission for a recovery marker", (operation) => {
      expect(() => assertAccountRecoveryMutationScope(MARKER, operation)).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    });

    it.each(["REGISTRATION_SUBMIT", "PLACEMENT_WRITE", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"] as const)("a malformed marker refuses even a %s admission", (operation) => {
      for (const marker of [null, "x", [], {}, { credentialId: "c" }, { credentialId: "c", mode: "FULL_FLOW" }, { ...MARKER, placement: true }, { credentialId: " c", mode: "ACCOUNT_ONLY" }]) {
        expect(() => assertAccountRecoveryMutationScope(marker, operation)).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
      }
    });

    it("a recovery marker admits LOGIN_SUBMIT and nothing else", () => {
      const admitted = (["REGISTRATION_SUBMIT", "PLACEMENT_WRITE", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"] as const).filter((operation) => {
        try { assertAccountRecoveryMutationScope(MARKER, operation); return true; } catch { return false; }
      });
      expect(admitted).toEqual(["LOGIN_SUBMIT"]);
    });

    it("an absent marker leaves every operation admissible (ordinary runs unchanged)", () => {
      for (const operation of ["REGISTRATION_SUBMIT", "PLACEMENT_WRITE", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"] as const) {
        expect(() => assertAccountRecoveryMutationScope(undefined, operation)).not.toThrow();
      }
    });

    it.each<[string, Record<string, unknown>, Date | undefined]>([
      ["a current mail reservation on the state", { accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: "reservation-lifecycle-1" }, undefined],
      ["no mail on the state", {}, undefined],
      ["an expired reservation on the state", { accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: "reservation-lifecycle-1" }, new Date("2026-08-17T12:00:00.000Z")],
    ])("refuses to claim VERIFY_EMAIL with ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN, with %s, and reads no mailbox", async (_label, extra, expiresAt) => {
      const { fixture } = recoveryFixture(() => NOON, expiresAt ? { ...mailCurrent, lifecycleExpiresAt: expiresAt } : mailCurrent);
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", { ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", ...extra });
      const reservationBefore = structuredClone(fixture.db.registrationMailReservations[0]);
      const leaseBefore = structuredClone(fixture.db.registrationMailboxLeases[0]);
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
      expect(fixture.db.events.some((event) => /VERIFICATION_ARTIFACT/u.test(event.eventType))).toBe(false);
      expect(fixture.db.registrationMailReservations[0]).toEqual(reservationBefore);
      expect(fixture.db.registrationMailboxLeases[0]).toEqual(leaseBefore);
    });

    it("VERIFY_EMAIL is refused by the dedicated code, not by the generic work-forbidden code (the two must not be confused)", async () => {
      const { fixture } = recoveryFixture(() => NOON, mailCurrent);
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", observedState());
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.not.toThrow("ACCOUNT_RECOVERY_WORK_FORBIDDEN");
    });

    it.each(["REGISTER", "PLACE", "VERIFY_PUBLIC"])("never claims %s work, and leaves no claim event, even when the account state looks proven", async (kind) => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, kind, { ...observedState(), milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", credentialRef: MARKER.credentialId });
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_WORK_FORBIDDEN");
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    });

    it("refuses to claim when the policy no longer binds exactly the marker's credential", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      fixture.db.attempt.conveyor.policy.existingAccountsByDomain["site.test"].credentialId = "credential-other";
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow();
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    });

    it("refuses to claim when the policy lost the marker but the fulfillment state still carries it", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      delete fixture.db.attempt.conveyor.policy.accountRecovery;
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_POLICY_INVALID");
    });

    it("refuses to claim when the policy carries a marker the fulfillment state does not", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef, accepted } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      delete accepted.payload.state.accountRecovery;
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_POLICY_INVALID");
    });

    it("the observation claim is bound to the existing credential only (no proxy, no registration resource lease)", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      expect((claimed as any).execution).toMatchObject({ accountRouteKind: "EXISTING_CREDENTIAL", existingCredentialRef: MARKER.credentialId, credential: { credentialId: MARKER.credentialId } });
      expect((claimed as any).execution.proxy).toBeNull();
      expect(JSON.stringify((claimed as any).execution)).not.toContain("registrationLease");
    });
  });

  describe("C7 one recovery per attempt, no second LOGIN_SUBMIT", () => {
    it("two concurrent ensure calls for the same attempt leave exactly one accepted fulfillment and one first work item", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      await Promise.all([fixture.repository.ensure("attempt-1" as PlacementIntentRef), fixture.repository.ensure("attempt-1" as PlacementIntentRef)]);
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(1);
    });

    it("a replayed ensure returns the same fulfillment and adds no events", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const first = await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const count = fixture.db.events.length;
      const second = await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      expect(second).toBe(first);
      expect(fixture.db.events).toHaveLength(count);
    });

    const transient = { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "login-transient" };
    it.each([
      ["a LOGIN_SUBMIT prepared for this run", { operation: "LOGIN_SUBMIT", status: "PREPARED" }, false],
      ["a LOGIN_SUBMIT dispatched for this run", { operation: "LOGIN_SUBMIT", status: "DISPATCHED" }, false],
      ["a LOGIN_SUBMIT awaiting reconciliation", { operation: "LOGIN_SUBMIT", status: "RECONCILIATION_REQUIRED" }, false],
      ["a LOGIN_SUBMIT already settled", { operation: "LOGIN_SUBMIT", status: "SETTLED" }, false],
      ["an unresolved EMAIL_VERIFICATION_SUBMIT", { operation: "EMAIL_VERIFICATION_SUBMIT", status: "DISPATCHED" }, false],
      ["an unresolved REGISTRATION_SUBMIT on the run", { operation: "REGISTRATION_SUBMIT", status: "RECONCILIATION_REQUIRED" }, false],
      ["no mutation at all", null, true],
    ] as const)("retries a transient CLEAN_LOGIN stop with %s: retry allowed = %s", async (_label, intent, retries) => {
      const { fixture } = recoveryFixture(() => NOON);
      if (intent) fixture.db.mutationIntents.push({ id: "m-x", runId: "run-1", fulfillmentRef: "pending", sourceLane: "VNEXT", mutationGeneration: 1, ...intent });
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, transient));
      expect(requestedKinds(fixture).filter((kind: string) => kind === "CLEAN_LOGIN").length).toBe(retries ? 2 : 1);
      expect(requestedKinds(fixture)).not.toContain("REGISTER");
    });

    it("the retry budget is bounded: repeated transient stops with no login ever dispatched end in an unknown stop", async () => {
      let clock = NOON.getTime();
      const { fixture } = recoveryFixture(() => new Date(clock));
      const { workRef: first } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      let workRef = first;
      let final: unknown = null;
      for (let round = 0; round < 12; round += 1) {
        clock += 4 * 60_000;
        const claimed = await fixture.repository.claim(workRef, `worker_${round}`);
        if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
        final = await fixture.repository.settle(workRef, `worker_${round}`, receipt(workRef, claimed.claim.generation, new Date(clock), transient));
        const requested = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED");
        const latest = requested.at(-1)!;
        if ((final as { state: string }).state === "SETTLED") break;
        workRef = latest.id;
      }
      expect((final as { state: string }).state).toBe("SETTLED");
      expect(((final as { result: { diagnosticRef: string } }).result).diagnosticRef.startsWith("account-recovery:unknown:")).toBe(true);
      expect(requestedKinds(fixture).filter((kind: string) => kind === "CLEAN_LOGIN").length).toBeLessThan(10);
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted" });
    });
  });

  describe("C4 supervised handoff is refused on a recovery run", () => {
    async function terminalRecovery(kind: "human" | "confirmed") {
      const built = recoveryFixture(() => NOON);
      const { fixture } = built;
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected an OBSERVE claim");
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, kind === "human"
        ? { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "login-captcha" }
        : { kind: "WORK_STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "anything" }));
      const project = { id: "project-1", status: "manual_review" };
      fixture.db.attempt.conveyor.projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
      return built;
    }
    const persisted = (fixture: ReturnType<typeof harness>) => JSON.stringify({ events: fixture.db.events.length, leases: fixture.db.resourceLeases, attempt: fixture.db.attempt, run: fixture.db.run, placements: fixture.db.placementAttempts, credentials: fixture.db.credentials });

    it.each(["start", "complete"] as const)("%s is refused with ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN on a HUMAN_REQUIRED recovery, and nothing at all is persisted", async (which) => {
      const { fixture } = await terminalRecovery("human");
      if (which === "complete") {
        fixture.db.attempt.operatorInterventions = 1;
        fixture.db.resourceLeases.push({ id: "lease-handoff", kind: "site", resourceId: "site-1", siteId: "site-1", status: "active", runId: "run-1", scope: "attempt-1", reason: "vnext_supervised_browser_handoff", ownerId: "operator-1", generation: 1, expiresAt: new Date("2026-08-17T12:30:00.000Z") });
      }
      const before = persisted(fixture);
      const call = which === "start"
        ? fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Solve the login step")
        : fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Saved");
      await expect(call).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      expect(persisted(fixture)).toBe(before);
    });

    it.each(["start", "complete"] as const)("%s on a recovery run that is NOT eligible for other reasons still gets the recovery refusal first, so eligibility cannot be shaped to slip past it", async (which) => {
      const { fixture } = await terminalRecovery("confirmed");
      const call = which === "start"
        ? fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Solve the login step")
        : fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Saved");
      await expect(call).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
    });

    it("a repeated start stays refused and never opens a lease on any attempt", async () => {
      const { fixture } = await terminalRecovery("human");
      for (let round = 0; round < 3; round += 1) {
        await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "again")).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      }
      expect(fixture.db.resourceLeases).toHaveLength(0);
      expect(fixture.db.attempt.operatorInterventions).toBe(0);
    });

    it("no placement row, no public-verification work and no VERIFY_PUBLIC request can follow a refused completion", async () => {
      const { fixture } = await terminalRecovery("human");
      fixture.db.attempt.operatorInterventions = 1;
      fixture.db.resourceLeases.push({ id: "lease-handoff", kind: "site", resourceId: "site-1", siteId: "site-1", status: "active", runId: "run-1", scope: "attempt-1", reason: "vnext_supervised_browser_handoff", ownerId: "operator-1", generation: 1, expiresAt: new Date("2026-08-17T12:30:00.000Z") });
      await expect(fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Saved")).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      expect(fixture.db.placementAttempts).toHaveLength(0);
      expect(requestedKinds(fixture)).not.toContain("VERIFY_PUBLIC");
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", placementWrites: 0, verifiedPublic: false });
    });

    it("control: an ordinary (non-recovery) HUMAN_REQUIRED run still opens a handoff", async () => {
      const fixture = harness(() => NOON);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      await fixture.repository.settle(workRef, "worker_one", { ...stoppedReceipt(workRef, 1, NOON), fact: { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "operator-action-required" } });
      const project = { id: "project-1", status: "manual_review" };
      fixture.db.attempt.conveyor.projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
      await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Complete the blocked site step")).resolves.toMatchObject({ state: "ACTIVE" });
    });
  });

  describe("C9 a fresh REGISTER resource binding over a submitted-indeterminate credential", () => {
    async function registerClaim(now: Date) {
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const observeWorkRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(observeWorkRef, "worker_observe");
      await fixture.repository.settle(observeWorkRef, "worker_observe", {
        ...stoppedReceipt(observeWorkRef, 1, now),
        fact: { kind: "OBSERVATION_COMPLETED", pageState: registrationPrefillState("registration-initial", 1, []), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
      });
      const registerWorkRef = fixture.queue.effects.at(-1)!;
      await fixture.repository.claim(registerWorkRef, "worker_one");
      return { fixture, registerWorkRef };
    }
    const row = (overrides: Record<string, unknown>) => ({ id: "credential-row", siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt, runId: "registration-run-1", sourceLane: "VNEXT", ...overrides });
    const tryBind = async (credentials: Array<Record<string, unknown>>, intents: Array<Record<string, unknown>> = []) => {
      const { fixture, registerWorkRef } = await registerClaim(NOON);
      fixture.db.credentials.push(...credentials);
      fixture.db.mutationIntents.push(...intents);
      const eventsBefore = fixture.db.events.length;
      const leasesBefore = fixture.db.registrationMailboxLeases.length + fixture.db.resourceLeases.length;
      const outcome = await fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])).then(() => "bound" as const, (error: Error) => error.message);
      return { outcome, fixture, eventsBefore, leasesBefore };
    };

    it("control: with no credentials at all, the registration binds", async () => {
      expect((await tryBind([])).outcome).toBe("bound");
    });

    it.each([
      ["a submitted VNEXT credential from another run", row({})],
      ["a submitted credential with no runId", row({ runId: null })],
    ])("refuses the binding for %s, leaving no lease and no event behind", async (_label, credential) => {
      const { outcome, fixture, eventsBefore, leasesBefore } = await tryBind([credential]);
      expect(outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
      expect(fixture.db.events).toHaveLength(eventsBefore);
      expect(fixture.db.registrationMailboxLeases.length + fixture.db.resourceLeases.length).toBe(leasesBefore);
    });

    it("refuses the binding when an unresolved credential sits beside empty LEGACY allocations and an invalid row", async () => {
      const { outcome } = await tryBind([
        row({ id: "legacy-1", status: "allocated", firstSubmittedAt: null, runId: null, sourceLane: "LEGACY" }),
        row({ id: "invalid-1", status: "invalid" }),
        row({ id: "unresolved" }),
      ]);
      expect(outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });

    it.each([
      ["an empty LEGACY allocation", row({ status: "allocated", firstSubmittedAt: null, runId: null, sourceLane: "LEGACY" })],
      ["an invalid VNEXT row", row({ status: "invalid" })],
      ["a confirmed credential", row({ status: "confirmed", confirmedAt: NOON })],
      ["a never-submitted VNEXT allocation", row({ status: "allocated", firstSubmittedAt: null })],
      ["a submitted credential on another site", row({ siteId: "site-elsewhere" })],
      ["this run's own submitted credential (a resumed registration)", row({ runId: "run-1" })],
    ])("does not block the binding for %s", async (_label, credential) => {
      expect((await tryBind([credential])).outcome).toBe("bound");
    });

    // ---- D3: intent-data variants (round 3) ----
    const intent = (overrides: Record<string, unknown> = {}) => ({ id: "registration-mutation-x", runId: "registration-run-1", operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT", status: "SETTLED", reconciliationCode: "INDETERMINATE", mutationGeneration: 1, ...overrides });
    const withIntent = (credentialOverrides: Record<string, unknown> = {}) => row({ id: "credential-d3", mutationIntentId: "registration-mutation-x", ...credentialOverrides });

    it("blocks a submitted VNEXT credential whose loaded REGISTRATION_SUBMIT intent is SETTLED/INDETERMINATE", async () => {
      expect((await tryBind([withIntent()], [intent()])).outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });

    it.each<[string, Record<string, unknown> | null, Array<Record<string, unknown>>]>([
      ["no intent row at all", {}, []],
      ["no mutationIntentId on the credential", { mutationIntentId: null }, [intent()]],
      ["an intent row with a different id (unmatched)", {}, [intent({ id: "registration-mutation-other" })]],
      ["a matched row whose operation is not REGISTRATION_SUBMIT (it does not count as the registration intent)", {}, [intent({ operation: "LOGIN_SUBMIT", reconciliationCode: "REGISTRATION_COMPLETED" })]],
      ["a matched row with no status", {}, [intent({ status: undefined, reconciliationCode: "REGISTRATION_COMPLETED" })]],
      ["a matched row with a null status", {}, [intent({ status: null, reconciliationCode: "REGISTRATION_COMPLETED" })]],
      ["a matched SETTLED row with no reconciliation code", {}, [intent({ reconciliationCode: undefined })]],
      ["a matched SETTLED row with a null reconciliation code", {}, [intent({ reconciliationCode: null })]],
    ])("fails closed: the registration resource is refused with %s", async (_label, credentialOverrides, intents) => {
      const { outcome, fixture, eventsBefore, leasesBefore } = await tryBind([withIntent(credentialOverrides ?? {})], intents);
      expect(outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
      expect(fixture.db.events).toHaveLength(eventsBefore);
      expect(fixture.db.registrationMailboxLeases.length + fixture.db.resourceLeases.length).toBe(leasesBefore);
    });

    it.each<[string, Record<string, unknown>]>([
      ["SETTLED/REGISTRATION_COMPLETED", { status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }],
      ["SETTLED/EFFECT_ABSENT", { status: "SETTLED", reconciliationCode: "EFFECT_ABSENT" }],
      ["SETTLED/EFFECT_EXISTS", { status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" }],
    ])("keeps pre-patch behaviour (not blocked) for a submitted VNEXT credential with a loaded %s intent", async (_label, overrides) => {
      expect((await tryBind([withIntent()], [intent(overrides)])).outcome).toBe("bound");
    });

    it.each<[string, Record<string, unknown>]>([
      ["PREPARED", { status: "PREPARED", reconciliationCode: null }],
      ["DISPATCHED", { status: "DISPATCHED", reconciliationCode: null }],
      ["RECONCILIATION_REQUIRED", { status: "RECONCILIATION_REQUIRED", reconciliationCode: null }],
    ])("3c: blocks a submitted VNEXT credential whose loaded intent is %s (submit happened, outcome undetermined)", async (_label, overrides) => {
      const { outcome, fixture, eventsBefore } = await tryBind([withIntent()], [intent(overrides)]);
      expect(outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
      expect(fixture.db.events).toHaveLength(eventsBefore);
    });

    it.each<[string, Record<string, unknown>]>([
      ["a LEGACY submitted row", { sourceLane: "LEGACY" }],
      ["a LEGACY submitted row with no source lane", { sourceLane: undefined }],
      ["a VNEXT invalid row with a historical firstSubmittedAt", { status: "invalid" }],
      ["a VNEXT allocated row with firstSubmittedAt", { status: "allocated" }],
    ])("never blocks %s, even with intent data missing", async (_label, overrides) => {
      expect((await tryBind([withIntent(overrides)], [])).outcome).toBe("bound");
    });

    it("blocks when any one of several prior rows is unresolved, however many harmless rows surround it", async () => {
      const harmless = [
        row({ id: "legacy-1", status: "allocated", firstSubmittedAt: null, runId: null, sourceLane: "LEGACY" }),
        row({ id: "invalid-1", status: "invalid" }), row({ id: "legacy-submitted", sourceLane: "LEGACY", mutationIntentId: "registration-mutation-legacy" }),
        withIntent({ id: "completed-1", mutationIntentId: "registration-mutation-done" }),
      ];
      const intents = [intent({ id: "registration-mutation-done", reconciliationCode: "REGISTRATION_COMPLETED" }), intent({ id: "registration-mutation-legacy", reconciliationCode: "INDETERMINATE" })];
      expect((await tryBind(harmless, intents)).outcome).toBe("bound");
      expect((await tryBind([...harmless, withIntent({ id: "unresolved-1" })], [...intents, intent()])).outcome).toBe("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });
  });

  describe("D1 activation-needed requires activation evidence on the canonical page state", () => {
    const evidencePages: Array<[string, () => StructuredPageState]> = [
      ["emailVerification PENDING", () => evidenceState("PENDING")],
      ["emailVerification CODE_AVAILABLE", () => evidenceState("CODE_AVAILABLE")],
      ["emailVerification LINK_AVAILABLE", () => evidenceState("LINK_AVAILABLE")],
      ["businessCheckpoint EMAIL_VERIFICATION_REQUIRED", () => evidenceState("NOT_REQUIRED", "EMAIL_VERIFICATION_REQUIRED")],
    ];

    it.each(evidencePages)("%s on the reconciled page: activation-needed, with no mailbox authority, whatever the mail state", async (_label, page) => {
      for (const mail of [mailCurrent, undefined, { ...mailCurrent, leaseStatus: "released" }]) {
        const { fixture, view, before } = await pendingLoginFlow(NOON, mail, absent(page()));
        expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: "account-recovery:activation-needed" } });
        expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
        expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "POLICY_BLOCKED", accountProven: false });
        expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
        expect(originalSnapshot(fixture)).toEqual(before);
      }
    });

    it("no evidence: an EFFECT_ABSENT login ends as account-recovery:unknown:login-effect-absent even with a fully current mail reservation", async () => {
      const { fixture, view, before, events } = await pendingLoginFlow(NOON, mailCurrent, absent(passwordVocabularyState()));
      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", next: "OPERATOR", diagnosticRef: "account-recovery:unknown:login-effect-absent" } });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", accountProven: false });
      expect(fixture.db.attempt.blockerCode).toBe("account-recovery:unknown:login-effect-absent");
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
      expect(fixture.db.events.some((event) => /VERIFICATION_ARTIFACT|SUBMITTED_LOGIN_MAIL_RECOVERY/u.test(event.eventType))).toBe(false);
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
    });

    it("evidence on a page whose hashes do not match its body is not canonical and cannot select activation-needed", async () => {
      const tampered = { ...passwordVocabularyState(), session: { ...passwordVocabularyState().session, emailVerification: "PENDING" as const } };
      expect(() => parseCanonicalStructuredPageState(tampered)).toThrow(new Error("StructuredPageState hashes are not canonical"));
      const { fixture, view, before, events } = await pendingLoginFlow(NOON, mailCurrent, absent(tampered as StructuredPageState));
      expect(view).toMatchObject({
        state: "SETTLED",
        result: { kind: "STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:unknown:fulfillment-receipt-contract-invalid" },
      });
      expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
      expect(fixture.db.attempt).toMatchObject({
        status: "TERMINAL",
        outcome: "POLICY_BLOCKED",
        accountProven: false,
        blockerCode: "account-recovery:unknown:fulfillment-receipt-contract-invalid",
      });
      expect(fixture.db.attempt.blockerCode).not.toBe("account-recovery:activation-needed");
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null });
      expect(fixture.db.events.some((event) => /VERIFICATION_ARTIFACT|SUBMITTED_LOGIN_MAIL_RECOVERY/u.test(event.eventType))).toBe(false);
      expect(originalSnapshot(fixture)).toEqual(before);
      expect(originalEvents(fixture)).toEqual(events);
    });

    it.each(["account-recovery:activation-needed", "activation-needed", "email-verification-required", "email-verification-mail-timeout:no_related_verification_message", "login-effect-absent"])(
      "a worker stop saying %j never selects activation-needed: it is unknown:<original>", async (diagnosticRef) => {
        for (const fact of [{ kind: "WORK_STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef }, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "OPERATOR", diagnosticRef }]) {
          const { fixture, view } = await pendingLoginFlow(NOON, mailCurrent, fact);
          expect(view).toMatchObject({ state: "SETTLED", result: { diagnosticRef: `account-recovery:unknown:${diagnosticRef}` } });
          expect(fixture.db.attempt.blockerCode).toBe(`account-recovery:unknown:${diagnosticRef}`);
          expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted" });
        }
      });

    it("activation evidence on an INDETERMINATE login reconciliation is not activation-needed either", async () => {
      const { view } = await pendingLoginFlow(NOON, mailCurrent, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "INDETERMINATE", pageState: evidenceState("PENDING"), publicUrl: null });
      expect((view as { result: { diagnosticRef: string } }).result.diagnosticRef).toMatch(/^account-recovery:unknown:/u);
    });
  });

  describe("T the socialb shape in the durable fulfillment: confirming one row never touches its siblings", () => {
    const siblings = (fixture: ReturnType<typeof harness>) => {
      const legacy = (id: string) => ({ id, siteId: "site-1", status: "allocated", sourceLane: "LEGACY", confirmedAt: null, firstSubmittedAt: null, runId: null, intentId: null, mutationIntentId: null, registrationLeaseId: null, registrationReceiptId: null, registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null, secretRef: `legacy-${id}`, emailAccountId: null });
      const invalid = { id: "credential-invalid-lineage", siteId: "site-1", status: "invalid", sourceLane: "VNEXT", confirmedAt: null, firstSubmittedAt: null, runId: "platform-run-0", intentId: "fulfillment:0", mutationIntentId: null, registrationLeaseId: "lease-0", registrationReceiptId: "receipt-0", registrationPlanHash: "p0", registrationBindingHash: "b0", registrationOwnerIdentity: "o0", secretRef: `registration_provisioning_${"c".repeat(24)}`, emailAccountId: null };
      fixture.db.credentials.unshift(legacy("legacy-1"), legacy("legacy-2"), invalid);
      return structuredClone(fixture.db.credentials.filter((row) => row.id !== "credential-submitted"));
    };

    it.each<[string, Parameters<typeof recoveryFixture>[1]]>([
      ["the own lease active but past its expiry (the incident)", {}],
      ["the own lease released", { leaseStatus: "released" }],
      ["the own lease expired", { leaseStatus: "expired" }],
      ["the own lease and reservation current", mailCurrent],
    ])("confirms exactly the selected credential with %s, leaving legacy and invalid siblings and the lease untouched", async (_label, mail) => {
      const { fixture } = recoveryFixture(() => NOON, mail);
      const before = siblings(fixture);
      const leaseBefore = structuredClone(fixture.db.registrationMailboxLeases[0]);
      const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, NOON, { kind: "CLEAN_LOGIN_COMPLETED", pageState: loginProofState(), accountProofRef: "p-1", credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_recovered_1", mutationIntentRef: null, freshContextGeneration: 2 }));
      expect(view).toMatchObject({ result: { diagnosticRef: "account-recovery:confirmed" } });
      expect(fixture.db.credentials.find((row) => row.id === "credential-submitted")).toMatchObject({ status: "confirmed" });
      expect(fixture.db.credentials.filter((row) => row.id !== "credential-submitted")).toEqual(before);
      expect(fixture.db.registrationMailboxLeases[0]).toEqual(leaseBefore);
    });

    it("the claim for the shape binds only the selected credential (no sibling in the execution binding)", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      siblings(fixture);
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      const text = JSON.stringify((claimed as any).execution);
      expect(text).toContain(MARKER.credentialId);
      for (const other of ["legacy-1", "legacy-2", "credential-invalid-lineage", "lease-0"]) expect(text).not.toContain(other);
    });
  });

  it("claims a reauthorized recovery conveyor's work only on the approved release, worker and API alike", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now); // the API runs "d" x 40
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const fence = (releaseSha: string) => { fixture.db.attempt.conveyor.policy.accountRecoveryReauthorization = { id: "reauthorization-1", releaseSha }; };
    fence("d".repeat(40));
    await expect(fixture.repository.claim(workRef, "worker_one", "e".repeat(40))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
    fence("c".repeat(40)); // a worker on the approved release, but the API is not
    await expect(fixture.repository.claim(workRef, "worker_one", "c".repeat(40))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_RELEASE_MISMATCH");
    fixture.db.attempt.conveyor.policy.accountRecoveryReauthorization = { id: "reauthorization-1", releaseSha: "not-a-sha" };
    await expect(fixture.repository.claim(workRef, "worker_one", "d".repeat(40))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_FENCE_INVALID");
    fence("d".repeat(40));
    await expect(fixture.repository.claim(workRef, "worker_one", "d".repeat(40))).resolves.toHaveProperty("claim");
  });

  // Family 11 (ACTIVATION_ONLY), the served claim path: an owner-authorized activation runs only on its approved release,
  // observes, verifies its e-mail once on the exact reservation its marker names, and reconciles only that submit. Its
  // VERIFY_EMAIL claim carries the worker's sessionless mode; nothing else does. Main's claim fences stay in front.
  describe("Family 11 ACTIVATION_ONLY claim path", () => {
    const RELEASE = "d".repeat(40); // the harness API release
    const ACTIVATION = { credentialId: MARKER.credentialId, mode: "ACTIVATION_ONLY", reservationLifecycleId: "reservation-lifecycle-1" } as const;
    function activationFixture() {
      const built = recoveryFixture(() => NOON, mailCurrent);
      Object.assign(built.fixture.db.attempt.conveyor.policy, { accountRecovery: ACTIVATION, accountActivationAuthorization: { id: "activation-1", releaseSha: RELEASE } });
      return built;
    }
    const verificationState = (extra: Record<string, unknown> = {}) => ({
      ...observedState(), accountState: "VERIFICATION_REQUIRED", credentialRef: MARKER.credentialId, mailboxLeaseRef: ACTIVATION.reservationLifecycleId, accountRecovery: ACTIVATION, ...extra,
    });

    it("claims VERIFY_EMAIL with execution.accountActivation SESSIONLESS_MAGIC_LINK on the approved release", async () => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", verificationState());
      const claimed = await fixture.repository.claim(workRef, "worker_one", RELEASE);
      expect((claimed as any).execution.accountActivation).toBe("SESSIONLESS_MAGIC_LINK");
    });

    it("an OBSERVE_CURRENT_STATE claim of the same activation carries no sessionless mode", async () => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE", { accountRecovery: ACTIVATION });
      const claimed = await fixture.repository.claim(workRef, "worker_one", RELEASE);
      expect((claimed as any).execution).not.toHaveProperty("accountActivation");
    });

    it("an ACCOUNT_ONLY recovery's claim never carries the sessionless mode", async () => {
      const { fixture } = recoveryFixture(() => NOON);
      const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      expect((claimed as any).execution).not.toHaveProperty("accountActivation");
    });

    it.each(["CLEAN_LOGIN", "REGISTER", "PLACE", "VERIFY_PUBLIC"])("refuses to claim %s with ACCOUNT_ACTIVATION_WORK_FORBIDDEN and writes no claim", async (kind) => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, kind, verificationState());
      await expect(fixture.repository.claim(workRef, "worker_one", RELEASE)).rejects.toThrow("ACCOUNT_ACTIVATION_WORK_FORBIDDEN");
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    });

    it("refuses VERIFY_EMAIL on any reservation other than the marker's, and a RECONCILE with nothing of its own pending", async () => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", verificationState({ mailboxLeaseRef: "reservation-lifecycle-other" }));
      await expect(fixture.repository.claim(workRef, "worker_one", RELEASE)).rejects.toThrow("ACCOUNT_ACTIVATION_WORK_FORBIDDEN");
      const second = activationFixture();
      const reconcile = await ensureAt(second.fixture, "RECONCILE", verificationState({ pendingReconciliation: "LOGIN_SUBMIT" }));
      await expect(second.fixture.repository.claim(reconcile.workRef, "worker_one", RELEASE)).rejects.toThrow("ACCOUNT_ACTIVATION_WORK_FORBIDDEN");
    });

    it.each([
      ["a state without the marker", { accountRecovery: undefined }],
      ["a state whose marker is ACCOUNT_ONLY", { accountRecovery: MARKER }],
      ["a state whose marker names another lifecycle", { accountRecovery: { ...ACTIVATION, reservationLifecycleId: "reservation-lifecycle-other" } }],
    ])("refuses %s with ACCOUNT_RECOVERY_POLICY_INVALID", async (_label, extra) => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", verificationState(extra));
      await expect(fixture.repository.claim(workRef, "worker_one", RELEASE)).rejects.toThrow("ACCOUNT_RECOVERY_POLICY_INVALID");
    });

    it("runs only on the approved release, worker and API alike (BG fence), before anything else", async () => {
      const { fixture } = activationFixture();
      const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", verificationState());
      await expect(fixture.repository.claim(workRef, "worker_one", "e".repeat(40))).rejects.toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
      await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
      fixture.db.attempt.conveyor.policy.accountActivationAuthorization = { id: "activation-1", releaseSha: "c".repeat(40) };
      await expect(fixture.repository.claim(workRef, "worker_one", "c".repeat(40))).rejects.toThrow("ACCOUNT_ACTIVATION_RELEASE_MISMATCH");
      delete fixture.db.attempt.conveyor.policy.accountActivationAuthorization;
      await expect(fixture.repository.claim(workRef, "worker_one", RELEASE)).rejects.toThrow("ACCOUNT_ACTIVATION_FENCE_INVALID");
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    });
  });

});
