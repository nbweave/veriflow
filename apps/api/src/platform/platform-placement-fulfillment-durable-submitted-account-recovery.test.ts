import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, parseFulfillmentAdvancedCaptchaAuthority, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { assertFulfillmentMutationWorkScope, assertFulfillmentProxyCostLineageTx, assertVNextAdapterApproval, bindFulfillmentProxy, confirmedCandidateReplayMismatch, confirmedSemanticAdapterDrift, durableCanonicalTrace, freshCredentialConfirmationLineage, fulfillmentMutationGrantOrigins, fulfillmentMutationRequestCeiling, fulfillmentWorkClaimCeiling, invalidateDegradedSemanticAdapterTx, invalidateFailedCandidateReplayTx, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository, recordVNextReplayCandidate, recoverSubmittedLoginMailVerificationTx, releaseNeverSubmittedRegistrationResourcesTx, selectFulfillmentEntryCandidate, submittedLoginMailRecoveryAuthorizationValid, submittedRegistrationAuthRecoverySource } from "./platform-placement-fulfillment-durable";
import { CanonicalTraceCompiler, ExecutionPlanner, PublicPlacementVerifier, type CanonicalTraceStep, type PlacementIntentRef } from "./platform-placement-fulfillment";
import { mutationReconciliationReceiptRef, mutationSettlementReceiptRef } from "./platform-mutation-admission";
import { forecastProjectRouteCost } from "./platform-provider-cost";
import { stableSerialize } from "./platform-domain";
import { assertAccountRecoveryMutationScope, usableVerificationReservationTx } from "./platform-placement-fulfillment-durable";


// ---- fixtures copied verbatim from platform-placement-fulfillment-durable.test.ts (helpers only) ----
import { ProjectsService } from "../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";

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

describe("submitted-account recovery in the durable fulfillment", () => {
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

  function activationPendingState(): StructuredPageState {
    const base = passwordVocabularyState();
    const body: Omit<StructuredPageState, "hashes"> = { ...base, observationId: "observation-activation-pending", session: { ...base.session, emailVerification: "PENDING" } };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  }

  function receipt(workRef: string, generation: number, now: Date, fact: unknown): FulfillmentWorkerReceipt {
    return { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation, startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: fact as never };
  }

  const requestedKinds = (fixture: ReturnType<typeof harness>) => fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").map((event) => event.payload.work.kind);

  it("carries the visible ACCOUNT_ONLY marker into the accepted fulfillment state", async () => {
    const { fixture } = recoveryFixture(() => new Date("2026-08-17T12:00:00.000Z"));
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    expect(accepted.payload.state.accountRecovery).toEqual(MARKER);
  });

  it("refuses a malformed marker before any fulfillment is accepted", async () => {
    const { fixture } = recoveryFixture(() => new Date("2026-08-17T12:00:00.000Z"));
    fixture.db.attempt.conveyor.policy.accountRecovery = { credentialId: MARKER.credentialId, mode: "FULL_FLOW" };
    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).rejects.toThrow("ACCOUNT_RECOVERY_POLICY_INVALID");
    expect(fixture.db.events).toHaveLength(0);
  });

  it("binds the observation claim to exactly the selected submitted credential", async () => {
    const { fixture } = recoveryFixture(() => new Date("2026-08-17T12:00:00.000Z"));
    const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE");
    await expect(fixture.repository.claim(workRef, "worker_one")).resolves.toMatchObject({
      claim: { kind: "OBSERVE_CURRENT_STATE" },
      execution: { accountRouteKind: "EXISTING_CREDENTIAL", existingCredentialRef: MARKER.credentialId, credential: { kind: "REGISTRATION_PROVISIONED_ACCOUNT", credentialId: MARKER.credentialId } },
    });
  });

  it.each(["REGISTER", "PLACE", "VERIFY_PUBLIC"])("never claims %s work inside a recovery", async (kind) => {
    const { fixture } = recoveryFixture(() => new Date("2026-08-17T12:00:00.000Z"));
    const { workRef } = await ensureAt(fixture, kind, kind === "REGISTER" ? {} : { ...observedState(), milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN" });
    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_WORK_FORBIDDEN");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
  });

  it("refuses a claim whose state marker disagrees with the policy marker", async () => {
    const { fixture } = recoveryFixture(() => new Date("2026-08-17T12:00:00.000Z"));
    const { workRef } = await ensureAt(fixture, "OBSERVE_CURRENT_STATE", { accountRecovery: { credentialId: "credential-other", mode: "ACCOUNT_ONLY" } });
    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_POLICY_INVALID");
  });

  it("never admits a registration submit or a placement write inside a recovery", () => {
    expect(() => assertAccountRecoveryMutationScope(MARKER, "REGISTRATION_SUBMIT")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    expect(() => assertAccountRecoveryMutationScope(MARKER, "PLACEMENT_WRITE")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    expect(() => assertAccountRecoveryMutationScope({ credentialId: MARKER.credentialId }, "LOGIN_SUBMIT")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    expect(() => assertAccountRecoveryMutationScope(MARKER, "EMAIL_VERIFICATION_SUBMIT")).toThrow("ACCOUNT_RECOVERY_MUTATION_FORBIDDEN");
    expect(() => assertAccountRecoveryMutationScope(MARKER, "LOGIN_SUBMIT")).not.toThrow();
    for (const operation of ["REGISTRATION_SUBMIT", "PLACEMENT_WRITE", "LOGIN_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"] as const) {
      expect(() => assertAccountRecoveryMutationScope(undefined, operation)).not.toThrow();
    }
  });

  it("stops after ACCOUNT_PROVEN before PLACE and projects the attempt as ACCOUNT_PROVEN", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, accounts, original } = recoveryFixture(() => now);
    const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");

    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "CLEAN_LOGIN_COMPLETED", pageState: loginProofState(), accountProofRef: "account-proof-1", credentialRef: MARKER.credentialId,
      authStateRef: "fulfillment_auth_recovered_1", mutationIntentRef: null, freshContextGeneration: 2,
    }));

    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:confirmed" } });
    expect(requestedKinds(fixture)).toEqual(["CLEAN_LOGIN"]);
    expect(fixture.db.run).toMatchObject({ status: "ACCOUNT_PROVEN", currentStage: "settled" });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "ACCOUNT_PROVEN", accountProven: true, verifiedPublic: false, placementWrites: 0, blockerCode: "account-recovery:confirmed" });
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(accounts).toEqual([expect.objectContaining({ siteAccountCredentialId: MARKER.credentialId, cleanLoginPassed: true })]);
    // Confirmed only by the clean-login proof; the credential keeps its link to the registration that created it.
    expect(fixture.db.credentials[0]).toMatchObject({ status: "confirmed", confirmedAt: now, ...original.credentialLineage });
    expect(fixture.db.mutationIntents[0]).toEqual(original.intent);
  });

  it("keeps a login without effect and without activation evidence unknown, credential untouched", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, original } = recoveryFixture(() => now);
    fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
    const { workRef } = await ensureAt(fixture, "RECONCILE", {
      ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT",
    });
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");
    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: passwordVocabularyState(), publicUrl: null,
    }));
    expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-recovery:unknown:login-effect-absent" } });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", accountProven: false });
    expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null, ...original.credentialLineage });
  });

  it("classifies a login without effect and an expired mail reservation as activation-needed, with no mailbox authority", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, original } = recoveryFixture(() => now);
    fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
    const { workRef } = await ensureAt(fixture, "RECONCILE", {
      ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT",
    });
    const leaseBefore = structuredClone(fixture.db.registrationMailboxLeases[0]);
    const reservationBefore = structuredClone(fixture.db.registrationMailReservations[0]);
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");

    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: activationPendingState(), publicUrl: null,
    }));

    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" } });
    expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY")).toBe(false);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "POLICY_BLOCKED", accountProven: false, placementWrites: 0 });
    expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null, ...original.credentialLineage });
    expect(fixture.db.registrationMailboxLeases[0]).toEqual(leaseBefore);
    expect(fixture.db.registrationMailReservations[0]).toEqual(reservationBefore);
    expect(fixture.db.mutationIntents[0]).toEqual(original.intent);
  });

  it("classifies explicit negative login evidence as rejected, never registers and never invalidates the credential", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, original } = recoveryFixture(() => now);
    const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");

    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "EXISTING_ACCOUNT_REJECTED", pageState: passwordVocabularyState(), registrationPrefillReady: true, diagnosticRef: "login-rejected",
    }));

    expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-recovery:rejected" } });
    expect(requestedKinds(fixture)).toEqual(["CLEAN_LOGIN"]);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "LOGIN_FAILED", accountProven: false });
    expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null, ...original.credentialLineage });
    expect(fixture.db.mutationIntents[0]).toEqual(original.intent);
  });

  it("retries a transient CLEAN_LOGIN only while no LOGIN_SUBMIT exists for the run", async () => {
    const transient = { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "login-transient" };
    const now = new Date("2026-08-17T12:00:00.000Z");
    const clean = recoveryFixture(() => now);
    const cleanRun = await ensureAt(clean.fixture, "CLEAN_LOGIN", observedState());
    const first = await clean.fixture.repository.claim(cleanRun.workRef, "worker_one");
    if (!("claim" in first)) throw new Error("expected a CLEAN_LOGIN claim");
    await clean.fixture.repository.settle(cleanRun.workRef, "worker_one", receipt(cleanRun.workRef, first.claim.generation, now, transient));
    expect(requestedKinds(clean.fixture)).toEqual(["CLEAN_LOGIN", "CLEAN_LOGIN"]);

    const dispatched = recoveryFixture(() => now);
    dispatched.fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "SETTLED", mutationGeneration: 1 });
    const dispatchedRun = await ensureAt(dispatched.fixture, "CLEAN_LOGIN", observedState());
    const second = await dispatched.fixture.repository.claim(dispatchedRun.workRef, "worker_one");
    if (!("claim" in second)) throw new Error("expected a CLEAN_LOGIN claim");
    const view = await dispatched.fixture.repository.settle(dispatchedRun.workRef, "worker_one", receipt(dispatchedRun.workRef, second.claim.generation, now, transient));

    expect(requestedKinds(dispatched.fixture)).toEqual(["CLEAN_LOGIN"]);
    expect(view).toMatchObject({ result: { kind: "STOPPED", disposition: "TRANSIENT", diagnosticRef: "account-recovery:unknown:login-transient" } });
  });

  it("refuses VERIFY_EMAIL work at claim inside a recovery, before any mailbox context", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture } = recoveryFixture(() => now, { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:30:00.000Z") });
    const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", {
      ...observedState(), accountState: "VERIFICATION_REQUIRED", credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: "reservation-lifecycle-1",
    });
    const emailLookup = vi.fn(async () => ({ email: "user@site.test" }));
    (fixture.db as any).emailAccount = { findUnique: emailLookup };

    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    // Without a claim the worker gets no mailbox context either.
    await expect(fixture.repository.verificationResourceContext(workRef, "worker_one")).rejects.toThrow();
    expect(emailLookup).not.toHaveBeenCalled();
  });

  it("refuses the worker's mailbox context for a recovery run before any mailbox or reservation access", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture } = recoveryFixture(() => now, { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:30:00.000Z") });
    const { workRef } = await ensureAt(fixture, "VERIFY_EMAIL", {
      ...observedState(), accountState: "VERIFICATION_REQUIRED", credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: "reservation-lifecycle-1",
    });
    const reservationLookup = vi.spyOn(fixture.db.registrationMailReservationLifecycle, "findUnique");
    const emailLookup = vi.fn(async () => ({ email: "user@site.test" }));
    (fixture.db as any).emailAccount = { findUnique: emailLookup };

    await expect(fixture.repository.verificationResourceContext(workRef, "worker_one")).rejects.toThrow("ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN");
    expect(reservationLookup).not.toHaveBeenCalled();
    expect(emailLookup).not.toHaveBeenCalled();
  });

  it("ends a login without effect as activation-needed with a CURRENT reservation: no authorisation, no VERIFY_EMAIL, no mail read", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, original } = recoveryFixture(() => now, { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:04:00.000Z") });
    fixture.db.mutationIntents.push({ id: "login-mutation-1", runId: "run-1", fulfillmentRef: "pending", operation: "LOGIN_SUBMIT", sourceLane: "VNEXT", status: "RECONCILIATION_REQUIRED", mutationGeneration: 1 });
    const { workRef } = await ensureAt(fixture, "RECONCILE", {
      ...observedState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted", mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT",
    });
    const leaseBefore = structuredClone(fixture.db.registrationMailboxLeases[0]);
    const reservationBefore = structuredClone(fixture.db.registrationMailReservations[0]);
    const emailLookup = vi.fn(async () => ({ email: "user@site.test" }));
    (fixture.db as any).emailAccount = { findUnique: emailLookup };
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a RECONCILE claim");

    const view = await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: activationPendingState(), publicUrl: null,
    }));

    expect(view).toMatchObject({ result: { kind: "STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "account-recovery:activation-needed" } });
    expect(requestedKinds(fixture)).toEqual(["RECONCILE"]);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY")).toBe(false);
    expect(emailLookup).not.toHaveBeenCalled();
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "POLICY_BLOCKED", accountProven: false });
    expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", confirmedAt: null, ...original.credentialLineage });
    expect(fixture.db.registrationMailboxLeases[0]).toEqual(leaseBefore);
    expect(fixture.db.registrationMailReservations[0]).toEqual(reservationBefore);
  });

  it("refuses, and persists nothing for, a clean-login proof that names another credential", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, accounts } = recoveryFixture(() => now);
    fixture.db.credentials.push({ id: "credential-other", siteId: "site-1", status: "submitted", confirmedAt: null, secretRef: "other-secret", sourceLane: "VNEXT", firstSubmittedAt });
    const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
    const eventsBefore = fixture.db.events.length;

    await expect(fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, {
      kind: "CLEAN_LOGIN_COMPLETED", pageState: loginProofState(), accountProofRef: "account-proof-1", credentialRef: "credential-other",
      authStateRef: "fulfillment_auth_recovered_1", mutationIntentRef: null, freshContextGeneration: 2,
    }))).rejects.toThrow("ACCOUNT_RECOVERY_CREDENTIAL_MISMATCH");
    expect(fixture.db.events).toHaveLength(eventsBefore);
    expect(accounts).toHaveLength(0);
    expect(fixture.db.credentials.map((credential) => credential.status)).toEqual(["submitted", "submitted"]);
    expect(fixture.db.attempt).toMatchObject({ status: "RUNNING" });
  });

  it("does not let a worker stop diagnostic impersonate an outcome label", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture } = recoveryFixture(() => now);
    const { workRef } = await ensureAt(fixture, "CLEAN_LOGIN", observedState());
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
    await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "account-recovery:confirmed" }));

    expect(fixture.db.attempt).toMatchObject({ outcome: "POLICY_BLOCKED", accountProven: false, blockerCode: "account-recovery:unknown:account-recovery:confirmed" });
    expect(fixture.db.run.status).not.toBe("ACCOUNT_PROVEN");
    expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted" });
  });

  describe("supervised handoff", () => {
    async function humanRequiredRecovery(now: Date) {
      const { fixture, original } = recoveryFixture(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected an OBSERVE claim");
      // A login CAPTCHA with a zero CAPTCHA budget keeps its HUMAN_REQUIRED disposition.
      await fixture.repository.settle(workRef, "worker_one", receipt(workRef, claimed.claim.generation, now, { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "login-captcha" }));
      const project = { id: "project-1", status: "manual_review" };
      fixture.db.attempt.conveyor.projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "HUMAN_REQUIRED" });
      return { fixture, original };
    }

    it("refuses to start a handoff on a recovery run and persists nothing", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture } = await humanRequiredRecovery(now);
      const events = fixture.db.events.length;

      await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Solve the login step")).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      expect(fixture.db.resourceLeases).toHaveLength(0);
      expect(fixture.db.attempt.operatorInterventions).toBe(0);
      expect(fixture.db.events).toHaveLength(events);
    });

    it("refuses to start a handoff when only the fulfillment state carries the marker", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture } = await humanRequiredRecovery(now);
      delete fixture.db.attempt.conveyor.policy.accountRecovery;

      await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Solve the login step")).rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      expect(fixture.db.resourceLeases).toHaveLength(0);
      expect(fixture.db.attempt.operatorInterventions).toBe(0);
    });

    it.each([["the policy", true], ["only the fulfillment state", false]])("refuses to complete a handoff when %s carries the marker, with no placement", async (_label, policyMarker) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, original } = await humanRequiredRecovery(now);
      if (!policyMarker) delete fixture.db.attempt.conveyor.policy.accountRecovery;
      // As if a handoff had been opened by some other route.
      fixture.db.attempt.operatorInterventions = 1;
      fixture.db.resourceLeases.push({ id: "lease-handoff", kind: "site", resourceId: "site-1", siteId: "site-1", status: "active", runId: "run-1", scope: "attempt-1", reason: "vnext_supervised_browser_handoff", ownerId: "operator-1", generation: 1, expiresAt: new Date("2026-08-17T12:30:00.000Z") });
      const events = fixture.db.events.length;

      await expect(fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Saved"))
        .rejects.toThrow("ACCOUNT_RECOVERY_HANDOFF_FORBIDDEN");
      expect(fixture.db.placementAttempts).toHaveLength(0);
      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", placementWrites: 0 });
      expect(fixture.db.events).toHaveLength(events);
      expect(fixture.db.resourceLeases[0]).toMatchObject({ status: "active" });
      expect(fixture.db.credentials[0]).toMatchObject({ status: "submitted", ...original.credentialLineage });
    });
  });

  describe("mail verification authority", () => {
    const pendingState = (fixture: ReturnType<typeof harness>, accountRecovery: unknown) => {
      const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
      return {
        ...accepted.state, version: 3, milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED",
        latestPageState: passwordVocabularyState(), credentialRef: MARKER.credentialId, authStateRef: "fulfillment_auth_submitted",
        mailboxLeaseRef: null, pendingReconciliation: "LOGIN_SUBMIT", ...(accountRecovery ? { accountRecovery } : { accountRecovery: undefined }),
      };
    };
    const absent = { kind: "RECONCILIATION_COMPLETED" as const, operation: "LOGIN_SUBMIT" as const, outcome: "EFFECT_ABSENT" as const, pageState: passwordVocabularyState(), publicUrl: null };
    const authorize = async (fixture: ReturnType<typeof harness>, accountRecovery: unknown, now: Date) => recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
      run: fixture.db.run, intent: fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload.intent,
      state: pendingState(fixture, accountRecovery), fact: absent, now,
    });

    it("never extends an expired lease or reservation inside a recovery, though the ordinary lane still may", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture } = recoveryFixture(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

      await expect(authorize(fixture, MARKER, now)).resolves.toBeNull();
      await expect(authorize(fixture, null, now)).resolves.toMatchObject({ reservationLifecycleId: "reservation-lifecycle-1" });
    });

    it.each([
      ["an expired lease", { leaseExpiresAt: new Date("2026-08-17T11:59:59.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:04:00.000Z") }],
      ["a released lease", { leaseStatus: "released", leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:04:00.000Z") }],
      ["an expired reservation", { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:00:00.000Z") }],
      ["a consumed reservation", { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:04:00.000Z"), consumedAt: new Date("2026-08-17T11:55:00.000Z") }],
    ])("refuses mail authority for %s", async (_label, mail) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture } = recoveryFixture(() => now, mail);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      await expect(authorize(fixture, MARKER, now)).resolves.toBeNull();
    });

    it("never authorises mail for a recovery, even when lease and reservation are current, while the ordinary lane still may", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture } = recoveryFixture(() => now, { leaseExpiresAt: new Date("2026-08-17T12:30:00.000Z"), lifecycleExpiresAt: new Date("2026-08-17T12:04:00.000Z") });
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      await expect(authorize(fixture, MARKER, now)).resolves.toBeNull();
      await expect(authorize(fixture, null, now)).resolves.toMatchObject({ credentialRef: MARKER.credentialId, reservationLifecycleId: "reservation-lifecycle-1" });
    });

    it("never reads the mailbox through the post-expiry window inside a recovery", async () => {
      const now = new Date("2026-08-17T12:10:00.000Z");
      const { fixture } = recoveryFixture(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
      const eventId = (await authorize(fixture, null, new Date("2026-08-17T12:00:00.000Z")))!.eventId;
      fixture.db.events.push({
        id: eventId, runId: "run-1", eventType: "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY", writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT", sequence: 99,
        payload: { schemaVersion: "fulfillment-submitted-login-mail-recovery/v1", fulfillmentRef: accepted.state.ref, credentialRef: MARKER.credentialId, reservationLifecycleId: "reservation-lifecycle-1", authorizedAt: "2026-08-17T12:00:00.000Z", authorizationExpiresAt: "2026-08-17T12:30:00.000Z" },
      });
      const verifying = (accountRecovery: unknown) => ({ ...pendingState(fixture, accountRecovery), accountState: "VERIFICATION_REQUIRED", pendingReconciliation: null, mailboxLeaseRef: "reservation-lifecycle-1" });

      await expect(usableVerificationReservationTx(fixture.db as never, { runId: "run-1", fulfillmentRef: accepted.state.ref, state: verifying(null) as never, now, distinguishEnded: true }))
        .resolves.toMatchObject({ id: "reservation-lifecycle-1" });
      await expect(usableVerificationReservationTx(fixture.db as never, { runId: "run-1", fulfillmentRef: accepted.state.ref, state: verifying(MARKER) as never, now, distinguishEnded: true }))
        .rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });
  });

  describe("fresh registration over a submitted, unconfirmed account", () => {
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

    it("refuses the registration resource while another run's submitted credential is unresolved", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, registerWorkRef } = await registerClaim(now);
      fixture.db.credentials.push({ id: "credential-submitted", siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt, runId: "registration-run-1", sourceLane: "VNEXT", mutationIntentId: "registration-mutation-1" });
      fixture.db.mutationIntents.push({ id: "registration-mutation-1", runId: "registration-run-1", operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT", status: "SETTLED", reconciliationCode: "INDETERMINATE", mutationGeneration: 1 });

      await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])))
        .rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });

    it.each([
      ["no intent row for its intent id", { mutationIntentId: "registration-mutation-missing" }],
      ["no intent id at all", { mutationIntentId: null }],
    ])("fails closed for a submitted VNEXT credential with %s: the registration resource is refused", async (_label, row) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, registerWorkRef } = await registerClaim(now);
      fixture.db.credentials.push({ id: "credential-unknown", siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt, runId: "registration-run-9", sourceLane: "VNEXT", ...row });
      await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])))
        .rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });

    it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("refuses the registration resource while a submitted credential's intent is still %s", async (status) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, registerWorkRef } = await registerClaim(now);
      fixture.db.credentials.push({ id: "credential-pending", siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt, runId: "registration-run-8", sourceLane: "VNEXT", mutationIntentId: "registration-mutation-8" });
      fixture.db.mutationIntents.push({ id: "registration-mutation-8", runId: "registration-run-8", operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT", status, reconciliationCode: null, mutationGeneration: 1 });
      await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])))
        .rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
    });

    // D3: every state other than the demonstrated hazard keeps its pre-patch behaviour.
    it.each([
      ["a LEGACY submitted row", { status: "submitted", firstSubmittedAt, sourceLane: "LEGACY", runId: null, mutationIntentId: "registration-mutation-2" }, "INDETERMINATE"],
      ["a VNEXT invalid row with a historical first submission", { status: "invalid", firstSubmittedAt, sourceLane: "VNEXT", runId: "registration-run-2", mutationIntentId: "registration-mutation-2" }, "INDETERMINATE"],
      ["a VNEXT allocated row with a first submission", { status: "allocated", firstSubmittedAt, sourceLane: "VNEXT", runId: "registration-run-3", mutationIntentId: "registration-mutation-2" }, "INDETERMINATE"],
      ["a VNEXT submitted row whose registration completed", { status: "submitted", firstSubmittedAt, sourceLane: "VNEXT", runId: "registration-run-4", mutationIntentId: "registration-mutation-2" }, "REGISTRATION_COMPLETED"],
      ["a VNEXT submitted row whose registration had no effect", { status: "submitted", firstSubmittedAt, sourceLane: "VNEXT", runId: "registration-run-5", mutationIntentId: "registration-mutation-2" }, "EFFECT_ABSENT"],
    ])("keeps pre-patch behaviour for %s: the registration resource is not blocked", async (_label, row, reconciliationCode) => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, registerWorkRef } = await registerClaim(now);
      fixture.db.credentials.push({ id: "credential-prior", siteId: "site-1", confirmedAt: null, ...row });
      fixture.db.mutationIntents.push({ id: "registration-mutation-2", runId: row.runId, operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT", status: "SETTLED", reconciliationCode, mutationGeneration: 1 });
      await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])))
        .resolves.toMatchObject({ domain: "site.test" });
    });

    it("still binds a registration beside invalid and never-submitted rows", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const { fixture, registerWorkRef } = await registerClaim(now);
      fixture.db.credentials.push(
        { id: "credential-invalid", siteId: "site-1", status: "invalid", confirmedAt: null, firstSubmittedAt, runId: "registration-run-0", sourceLane: "VNEXT" },
        { id: "credential-allocated", siteId: "site-1", status: "allocated", confirmedAt: null, firstSubmittedAt: null, runId: null, sourceLane: "LEGACY" },
      );

      await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])))
        .resolves.toMatchObject({ domain: "site.test" });
    });
  });
});

describe("submitted-account recovery end to end on the exact socialb shape (2026-09-30 16:13Z capture)", () => {
  // Sanitized capture: hash, identity and mailbox columns were presence booleans; dummy values stand in where SET.
  const SITE = "site-recovery-fixture";
  const DOMAIN = "socialb.example";
  const SELECTED = "credential-selected-fixture";
  const ORIGINAL_RUN = "run-original-fixture";
  const ORIGINAL_ATTEMPT = "attempt-original-fixture";
  const INTENT = "intent-original-fixture";
  const OWN_LEASE = "lease-own-fixture";
  const t = (value: string) => new Date(`${value}Z`);
  const firstSubmittedAt = t("2026-09-30T15:53:26.289");

  function credentialRows() {
    const legacy = (id: string, created: string, mailboxStatus: string) => ({
      id, siteId: SITE, status: "allocated", sourceLane: "LEGACY", writerId: "legacy:SiteAccountCredential", createdAt: t(created), updatedAt: t(created),
      firstSubmittedAt: null, confirmedAt: null, lastAttemptAt: null, runId: null, intentId: null, mutationIntentId: null,
      registrationLeaseId: null, registrationReceiptId: null, registrationPlanHash: null, registrationAuthorityPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null,
      secretRef: `legacy-secret-${id}`, emailAccountId: `mailbox-${id}`, emailAccount: { id: `mailbox-${id}`, email: `${id}@mail.test`, status: mailboxStatus, secretRef: `mail-secret-${id}` },
    });
    return [
      legacy("legacy-cred-fixture-1", "2026-07-23T08:26:35.513", "used"),
      legacy("legacy-cred-fixture-2", "2026-08-12T12:18:58.409", "failed"),
      {
        id: "invalid-cred-fixture-1", siteId: SITE, status: "invalid", sourceLane: "VNEXT", writerId: "platform-placement-fulfillment-durable",
        createdAt: t("2026-09-28T08:06:20.518"), updatedAt: t("2026-09-28T08:06:21.906"), firstSubmittedAt: null, confirmedAt: null, mutationIntentId: null,
        lastAttemptAt: t("2026-09-28T08:06:21.872"), runId: "run-invalid-fixture-1", intentId: "fulfillment:b18b-sanitized",
        registrationLeaseId: "lease-invalid-fixture-1", registrationReceiptId: "receipt-invalid-fixture-1",
        registrationPlanHash: "plan-hash-invalid", registrationAuthorityPlanHash: null, registrationBindingHash: "binding-hash-invalid", registrationOwnerIdentity: "owner-identity-invalid",
        secretRef: `registration_provisioning_${"b".repeat(24)}`, emailAccountId: "mailbox-invalid", emailAccount: { id: "mailbox-invalid", email: "invalid@mail.test", status: "available", secretRef: "mail-secret-invalid" },
      },
      {
        id: SELECTED, siteId: SITE, status: "submitted", sourceLane: "VNEXT", writerId: "platform-fulfillment-registration-resource",
        createdAt: t("2026-09-30T15:53:23.838"), updatedAt: t("2026-09-30T15:53:26.301"), firstSubmittedAt, lastAttemptAt: firstSubmittedAt, confirmedAt: null,
        runId: ORIGINAL_RUN, intentId: "fulfillment:8c3e-sanitized", mutationIntentId: INTENT,
        registrationLeaseId: OWN_LEASE, registrationReceiptId: "receipt-own-fixture",
        registrationPlanHash: "plan-hash-selected", registrationAuthorityPlanHash: null, registrationBindingHash: "binding-hash-selected", registrationOwnerIdentity: "owner-identity-selected",
        secretRef: `registration_provisioning_${"a".repeat(24)}`, emailAccountId: "mailbox-selected", emailAccount: { id: "mailbox-selected", email: "selected@mail.test", status: "available", secretRef: "mail-secret-selected" },
      },
    ];
  }
  const registrationIntent = () => ({
    id: INTENT, runId: ORIGINAL_RUN, conveyorAttemptId: ORIGINAL_ATTEMPT, siteId: SITE, operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT",
    status: "SETTLED", reconciliationCode: "INDETERMINATE", fulfillmentRef: "fulfillment:8c3e-sanitized", targetLinkId: null, mutationGeneration: 1,
    createdAt: t("2026-09-30T15:53:25.733"), dispatchedAt: t("2026-09-30T15:53:26.581"), reconciledAt: t("2026-09-30T15:53:30.037"),
    dispatchReceiptRef: `dispatch:${createHash("sha256").update(INTENT).digest("hex")}`,
    settlementReceiptRef: mutationReconciliationReceiptRef(INTENT, "INDETERMINATE"),
  });
  const mailboxLeases = () => [
    { id: "lease-invalid-fixture-1", status: "released", releaseReason: "pre_submit_failure", releasedAt: t("2026-09-28T08:06:21.872"), expiresAt: t("2026-09-28T08:41:21.000"), runId: "run-invalid-fixture-1", mutationIntentId: null },
    { id: OWN_LEASE, status: "active", acquiredAt: t("2026-09-30T15:53:23.761"), expiresAt: t("2026-09-30T16:28:23.758"), releasedAt: null, runId: null, mutationIntentId: null },
  ];
  const terminalAttempt = (id: string, platformRunId: string, outcome: string, blockerCode: string, registrationSubmits: number, intents: unknown[]) => ({
    id, inputIndex: 0, attemptNumber: 1, siteId: SITE, platformRunId, status: "TERMINAL", outcome, blockerCode, registrationSubmits, placementWrites: 0,
    placementEvidenceId: null, verifiedPublic: false, accountProven: false, startedAt: t("2026-09-28T08:00:00.000"), placementMutationIntents: intents, platformRun: { events: [] },
  });
  const conveyors = () => [
    { id: "conveyor-prior-a", status: "COMPLETED", projectRunId: "project-run-a", projectRunSlot: 0, targetLinkId: "target-1", policy: {}, projectRun: { status: "manual_review" },
      attempts: [terminalAttempt("attempt-prior-fixture-a", "run-prior-fixture-a", "INTERNAL_ERROR", "fulfillment-work-recovery-exhausted", 0, [])] },
    { id: "conveyor-prior-b", status: "COMPLETED", projectRunId: "project-run-b", projectRunSlot: 0, targetLinkId: "target-1", policy: {}, projectRun: { status: "manual_review" },
      attempts: [terminalAttempt("attempt-prior-fixture-b", "run-invalid-fixture-1", "UNSUPPORTED", "registration_submit_not_unique", 0, [])] },
    { id: "conveyor-original", status: "COMPLETED", projectRunId: "project-run-c", projectRunSlot: 0, targetLinkId: "target-1", policy: {}, projectRun: { status: "manual_review" },
      attempts: [terminalAttempt(ORIGINAL_ATTEMPT, ORIGINAL_RUN, "INTERNAL_ERROR", "reconciliation:registration_submit:indeterminate", 1, [{ id: INTENT, status: "SETTLED", operation: "REGISTRATION_SUBMIT" }])] },
  ];

  function stagedRegistrationCandidate(domain: string) {
    const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string, evidenceReferenceId: string) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
    const body = {
      schemaVersion: "vnext-adapter-candidate-draft/v1", exactDomain: domain, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
      planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED",
      source: { acceptedEvidenceManifestId: "manifest-socialb", manifestHash: "a".repeat(64), snapshotHash: "b".repeat(64), aggregatePackageHash: "c".repeat(64),
        packages: [{ id: "package-socialb", packageHash: "d".repeat(64) }], promptVersion: "accepted-evidence-vnext-candidate-v1", attemptOrdinal: 1 },
      entrypoints: { register: `https://${domain}/register` },
      routes: { REGISTRATION: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
        action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
      ] },
      unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
      proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
      repair: { used: 0, max: 1 },
    };
    const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
    const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
    const contract = { ...body, candidateRef, candidateHash };
    if (!parseVNextAdapterCandidateDraft(contract)) throw new Error("fixture candidate must parse");
    return contract;
  }

  async function admitThroughProjects(now: Date) {
    const candidate = stagedRegistrationCandidate(DOMAIN);
    const project = { id: "project-socialb", number: "P-1", targetUrl: "https://target.test/", requiredLinks: 1, maxBudgetUsd: .26, placementPolicy: "allow_placement_only",
      placementWorkflow: "direct", priority: 0, status: "manual_review", notes: null, createdAt: now, updatedAt: now, startedAt: null, stoppedAt: null,
      targetLinks: [{ id: "target-1", projectId: "project-socialb", url: "https://target.test/", anchor: null, description: null, linkFormat: "plain_url", createdAt: now }], stopLists: [], jobs: [] };
    const queuedRun = { id: "project-run-recovery", projectId: project.id, sequence: 4, status: "queued", executionOwner: "vnext", executionAdmittedAt: null, budgetMaxUsd: .26,
      startedById: null, startedAt: now, pausedAt: null, stoppedAt: null, completedAt: null, createdAt: now, updatedAt: now };
    const credentials = credentialRows();
    const site = { id: SITE, domain: DOMAIN, url: `https://${DOMAIN}/`, status: "active", automationAllowed: true, notes: null, supportsAnchor: true, supportsDescription: true,
      requiresEmail: false, requiresProxy: false, permissionSource: "written-permission: fixture", permissionEvidence: [{ id: "permission-socialb" }], humanGateProvenance: [],
      anonymousEnrichments: [], publicLinkClass: null, publicLinkReason: null, publicLinkVerifiedAt: null, publicLinkSourceJobId: null, publicLinkSourceJob: null, executorType: "playwright",
      priority: 100, disabledUntil: null, placements: [], scenarios: [], loginEntrypointEvidence: [],
      accountCredentials: credentials, placementMutationIntents: [{ id: INTENT }] };
    const tx: any = {
      placementPool: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 0 })) },
      $executeRaw: vi.fn(async () => 1),
      project: { findUnique: vi.fn(async () => project), update: vi.fn(async ({ data }: any) => ({ ...project, ...data })), updateMany: vi.fn(async () => ({ count: 1 })) },
      projectRun: { findFirst: vi.fn(async () => ({ ...queuedRun, id: "project-run-c", sequence: 3, status: "manual_review" })), findMany: vi.fn(async () => []), findUnique: vi.fn(async () => queuedRun),
        create: vi.fn(async () => queuedRun), update: vi.fn(async ({ data }: any) => ({ ...queuedRun, ...data })) },
      projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 0 })) },
      placementConveyor: { findMany: vi.fn(async () => []), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 0 })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      budgetLedgerEntry: { findMany: vi.fn(async () => []) },
      vNextCandidateCanaryAuthority: { findMany: vi.fn(async () => []) },
    };
    const prisma: any = {
      $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) => work(tx)),
      project: { findUnique: vi.fn(async () => project) },
      site: { findMany: vi.fn(async () => [site]) },
      vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({ id: "candidate-socialb", siteId: SITE, status: "CANARY_ELIGIBLE", contract: candidate, site: { id: SITE, domain: DOMAIN, automationAllowed: true } })) },
      siteAccountCredential: { findUnique: vi.fn(async ({ where }: any) => credentials.find((row) => row.id === where.id) ?? null), findMany: vi.fn(async () => credentials) },
      placementMutationIntent: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async ({ where }: any) => where.id === INTENT ? registrationIntent() : null) },
      placementConveyorAttempt: {
        findUnique: vi.fn(async ({ where }: any) => where.platformRunId === ORIGINAL_RUN ? { siteId: SITE, status: "TERMINAL", conveyor: { projectRun: { projectId: project.id } } } : null),
        findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []),
      },
      platformAccount: { findFirst: vi.fn(async () => null) },
      placementConveyor: { findMany: vi.fn(async ({ where }: any = {}) => where?.policy ? [] : conveyors()), findFirst: vi.fn(async () => null) },
      proxyEndpoint: { findMany: vi.fn(async () => []) },
      domainJourney: { findMany: vi.fn(async () => []) },
    };
    const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({ id: "conveyor-recovery", projectRunId: ownership.projectRunId, projectRunSlot: ownership.slot, status: "ADMISSION_PENDING" }));
    const service = new ProjectsService(prisma, { write: vi.fn(async () => undefined) } as never, {} as never,
      { getActiveResourceIds: vi.fn(async () => new Set<string>()), acquireJobLeasesTx: vi.fn(async () => []), releaseManyJobLeasesTx: vi.fn(async () => ({ count: 0 })) } as never,
      undefined, { submitProject, scheduleProjectRun: vi.fn(async () => 1) } as never, { list: vi.fn(async () => []) } as never,
      { resolveConveyorRoute: vi.fn(async (input: { existingAccountReady?: boolean }) => ({
        route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "PARTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT",
        candidateId: "candidate-socialb", candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash,
        accountRouteKind: input.existingAccountReady ? "EXISTING_CREDENTIAL" : "FRESH_REGISTRATION", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: !input.existingAccountReady,
      })) } as never,
      { get: vi.fn((key: string) => ({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VERIFLOW_BUILD_SHA: "d".repeat(40) } as Record<string, string>)[key]) } as never,
    );
    const result = await service.startCandidateCanary(project.id, "operator-1", { siteId: SITE, candidateId: "candidate-socialb", accountRecovery: { credentialId: SELECTED } });
    return { result, submitProject, credentials };
  }

  async function createConveyor(input: any, key: string, ownership: any, forecast: any) {
    let policy: any = null;
    const tx: any = {
      placementConveyor: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { policy = data.policy; return { id: "conveyor-recovery" }; }) },
      targetLink: { findUnique: vi.fn(async () => ({ id: "target-1", url: "https://target.test/", projectId: "project-socialb" })) },
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-socialb", status: "queued", executionOwner: "vnext", executionAdmittedAt: null, domainPlan: null, project: { status: "queued" } })) },
      siteIntakeBatch: { create: vi.fn(async () => ({ id: "intake-1" })) },
      site: { findMany: vi.fn(async () => [{ id: SITE, domain: DOMAIN, url: `https://${DOMAIN}`, anonymousEnrichments: [] }]) },
      job: { findFirst: vi.fn(async () => null) },
      resourceLease: { findFirst: vi.fn(async () => null) },
      siteAccountCredential: { findUnique: vi.fn(async () => ({ siteId: SITE, status: "submitted", confirmedAt: null })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null), createMany: vi.fn(async () => ({ count: 1 })) },
      siteIntakeCandidate: { create: vi.fn(async () => ({ id: "intake-candidate-1" })) },
    };
    const prisma: any = { placementConveyor: { findUnique: vi.fn(async () => null) }, $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) => work(tx)) };
    const repository = new PlatformConveyorRepository(prisma);
    Object.assign(repository, { inspect: vi.fn(async () => ({ id: "conveyor-recovery" })) });
    const conveyors = new PlatformConveyorService(repository, {} as never, { addPlacementConveyorJob: vi.fn() } as never,
      { assertPipelineEnabled: vi.fn(), enabled: vi.fn(() => true) } as never, {} as never, {} as never,
      { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) } as never, { get: () => undefined } as never);
    await conveyors.submitProject(input, key, "operator-1", ownership, forecast);
    return policy;
  }

  it("admits, observes, logs in and confirms the selected credential, then stops before PLACE", async () => {
    const now = new Date("2026-09-30T17:05:00.000Z");
    // 1. Project admission over the exact rows.
    const { result, submitProject } = await admitThroughProjects(now);
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    const [input, key, , ownership, forecast] = submitProject.mock.calls[0]! as any[];
    expect(input).toMatchObject({ accountRecovery: { credentialId: SELECTED, mode: "ACCOUNT_ONLY" }, maxRegistrationSubmissions: 0, maxCaptchaSolves: 0,
      existingAccounts: [expect.objectContaining({ credentialId: SELECTED, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL" })] });

    // 2. The conveyor persists the visible ACCOUNT_ONLY policy under the locks.
    const policy = await createConveyor(input, key, ownership, forecast);
    expect(policy).toMatchObject({ accountRecovery: { credentialId: SELECTED, mode: "ACCOUNT_ONLY" }, maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0 });

    // 3. Claim preflight: the credential's own expired registration lease does not conflict and is never touched.
    const leases = mailboxLeases();
    const selected = credentialRows()[3]!;
    const preflight = new PlatformConveyorRepository({
      siteAccountCredential: { findUnique: vi.fn(async () => ({ ...selected, site: { domain: DOMAIN, status: "active", automationAllowed: true, disabledUntil: null },
        emailAccount: { ...selected.emailAccount, resourceLeases: [], registrationMailboxLeases: leases.filter((lease) => lease.status === "active" && lease.expiresAt > now) } })) },
      platformAccount: { findFirst: vi.fn(async () => null) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
      targetLink: { findUnique: vi.fn(async () => ({ id: "target-1" })) },
    } as never);
    await expect(preflight.preflightExistingAccount({ attemptId: "attempt-recovery", siteId: SITE, domain: DOMAIN, targetLinkId: "target-1", budgetMaxUsd: .26,
      account: policy.existingAccountsByDomain[DOMAIN], allowSubmittedLoginRecovery: true })).resolves.toMatchObject({ credentialId: SELECTED });

    // 4. Durable fulfillment on the persisted policy (the harness's fixture host stands in for the domain).
    const fixture = harness(() => now);
    Object.assign(fixture.db.attempt, { startedAt: now, leaseExpiresAt: new Date(now.getTime() + 30 * 60_000) });
    const durableCandidate = stagedRegistrationCandidate("site.test");
    Object.assign(fixture.db.attempt, { route: "UNKNOWN", blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-socialb", candidateRef: durableCandidate.candidateRef, candidateHash: durableCandidate.candidateHash } });
    (fixture.db as any).vNextAdapterCandidateDraft = { findUnique: async () => ({ id: "candidate-socialb", siteId: "site-1", status: "CANARY_ELIGIBLE", candidateRef: durableCandidate.candidateRef, contract: durableCandidate }) };
    fixture.db.attempt.conveyor.policy = { ...policy, providerCostForecast: fixture.db.attempt.conveyor.policy.providerCostForecast, existingAccountsByDomain: { "site.test": policy.existingAccountsByDomain[DOMAIN] } };
    fixture.db.credentials.push(...credentialRows().map((row) => ({ ...row, siteId: "site-1" })));
    fixture.db.mutationIntents.push({ ...registrationIntent(), siteId: "site-1" });
    fixture.db.registrationMailboxLeases.push(...mailboxLeases().map((lease) => ({ ...lease, siteId: "site-1" })));
    const accounts: any[] = [];
    (fixture.db as any).platformAccount = { findFirst: async () => null, create: vi.fn(async ({ data }: any) => { accounts.push(data); return { id: "platform-account-1", ...data }; }), update: vi.fn() };
    const intentBefore = structuredClone(fixture.db.mutationIntents[0]);
    const leasesBefore = structuredClone(fixture.db.registrationMailboxLeases);

    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeRef = fixture.queue.effects[0]!;
    const observe = await fixture.repository.claim(observeRef, "worker_one");
    if (!("claim" in observe)) throw new Error("expected an OBSERVE claim");
    expect(observe).toMatchObject({ execution: { accountRouteKind: "EXISTING_CREDENTIAL", existingCredentialRef: SELECTED } });
    await fixture.repository.settle(observeRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef: observeRef, generation: observe.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: passwordVocabularyState(), accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: SELECTED } });
    const loginRef = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!.id;
    const login = await fixture.repository.claim(loginRef, "worker_one");
    if (!("claim" in login)) throw new Error("expected a CLEAN_LOGIN claim");
    expect(login.claim.kind).toBe("CLEAN_LOGIN");
    const proofBase = passwordVocabularyState();
    const proofBody: Omit<StructuredPageState, "hashes"> = { ...proofBase, observationId: "observation-socialb-proof", session: { ...proofBase.session, contextGeneration: 2, mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" } };
    const view = await fixture.repository.settle(loginRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef: loginRef, generation: login.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: { ...proofBody, hashes: computeStructuredPageStateHashes(proofBody, null) }, accountProofRef: "account-proof-socialb", credentialRef: SELECTED,
        authStateRef: "fulfillment_auth_socialb_1", mutationIntentRef: null, freshContextGeneration: 2 } });

    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", next: "NONE", diagnosticRef: "account-recovery:confirmed" } });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").map((event) => event.payload.work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN"]);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "ACCOUNT_PROVEN", accountProven: true, placementWrites: 0, verifiedPublic: false });
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(accounts).toEqual([expect.objectContaining({ siteAccountCredentialId: SELECTED, cleanLoginPassed: true })]);
    const byId = new Map(fixture.db.credentials.map((row) => [row.id, row]));
    expect(byId.get(SELECTED)).toMatchObject({ status: "confirmed", confirmedAt: now, runId: ORIGINAL_RUN, mutationIntentId: INTENT });
    expect(byId.get("legacy-cred-fixture-1")).toMatchObject({ status: "allocated" });
    expect(byId.get("legacy-cred-fixture-2")).toMatchObject({ status: "allocated" });
    expect(byId.get("invalid-cred-fixture-1")).toMatchObject({ status: "invalid" });
    expect(fixture.db.mutationIntents[0]).toEqual(intentBefore);
    expect(fixture.db.registrationMailboxLeases).toEqual(leasesBefore);
  });

  it.each([
    ["a LEGACY allocation that is not provably empty (it has a run)", (rows: any[]) => { rows[0].runId = "run-legacy"; }],
    ["another submitted row", (rows: any[]) => { rows.push({ ...rows[3], id: "credential-second", mutationIntentId: "intent-second" }); }],
    ["a confirmed row", (rows: any[]) => { rows[2] = { ...rows[2], status: "confirmed", confirmedAt: t("2026-09-29T00:00:00.000") }; }],
  ])("still refuses a genuinely competing credential: %s", async (_label, mutate) => {
    const rows = credentialRows();
    mutate(rows);
    const { submittedAccountRecoveryRefusal } = await import("../projects/project-account-capability");
    const selected = rows.find((row) => row.id === SELECTED)!;
    expect(submittedAccountRecoveryRefusal({
      projectId: "project-socialb", siteId: SITE, credential: selected as never, mutation: registrationIntent(),
      expectedSettlementReceiptRef: mutationReconciliationReceiptRef(INTENT, "INDETERMINATE"),
      originalAttempt: { siteId: SITE, status: "TERMINAL", conveyor: { projectRun: { projectId: "project-socialb" } } },
      siteCredentials: rows as never, runningSiteAttempt: false, unfinishedPlatformAccount: false,
    })).toBe("SITE_CREDENTIAL_CONFLICT");
  });
});

import { projectAccountRef } from "../projects/project-account-capability";

describe("K4 explicit registration authority over acknowledged unresolved predecessors", () => {
  const firstSubmittedAt = new Date("2026-08-17T11:50:00.000Z");

  const knownFreshFence = {
    requiredRoute: "KNOWN",
    requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
    adapterVersionId: "version-known",
    accountRouteKind: "FRESH_REGISTRATION",
    executorKind: "BOUNDED_ADAPTIVE_AGENT",
  } as const;

  const candidateFreshFence = {
    requiredRoute: "UNKNOWN",
    requiredReasonCode: "VNEXT_CANDIDATE_READY",
    candidateId: "candidate-k4",
    candidateRef: "adapter-candidate:k4",
    candidateHash: `sha256:${"c".repeat(64)}`,
    executorKind: "BOUNDED_ADAPTIVE_AGENT",
  } as const;

  async function registerClaimWithPolicy(now: Date, policyOverrides: Record<string, unknown> = {}) {
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      executionScope: "FULL_FLOW",
      allowedEffects: "LIVE",
      maxRegistrationSubmissions: 1,
      maxTotalAttemptsPerDomain: 1,
      existingAccountsByDomain: {},
      routeFence: knownFreshFence,
      ...policyOverrides,
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_observe");
    await fixture.repository.settle(observeWorkRef, "worker_observe", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("registration-initial", 1, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(registerWorkRef, "worker_one");
    return { fixture, registerWorkRef };
  }

  function addUnresolvedSubmittedPredecessor(fixture: ReturnType<typeof harness>, id: string, status: "SETTLED" | "RECONCILIATION_REQUIRED" = "SETTLED") {
    const intentId = `intent-${id}`;
    const runId = `run-${id}`;
    fixture.db.credentials.push({
      id,
      siteId: "site-1",
      status: "submitted",
      confirmedAt: null,
      firstSubmittedAt,
      runId,
      sourceLane: "VNEXT",
      mutationIntentId: intentId,
    });
    fixture.db.mutationIntents.push({
      id: intentId,
      runId,
      operation: "REGISTRATION_SUBMIT",
      sourceLane: "VNEXT",
      status,
      reconciliationCode: status === "SETTLED" ? "INDETERMINATE" : null,
      mutationGeneration: 1,
    });
  }

  it.each([
    ["approved FRESH_REGISTRATION fence", knownFreshFence],
    ["candidate UNKNOWN fence", candidateFreshFence],
  ] as const)("admits registrationResourceContext when every unresolved predecessor is acknowledged on the conveyor policy (%s)", async (_label, routeFence) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, registerWorkRef } = await registerClaimWithPolicy(now, {
      routeFence,
      acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-2"), projectAccountRef("credential-ack-1")].sort(),
    });
    addUnresolvedSubmittedPredecessor(fixture, "credential-ack-1", "SETTLED");
    addUnresolvedSubmittedPredecessor(fixture, "credential-ack-2", "RECONCILIATION_REQUIRED");

    await expect(
      fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])),
    ).resolves.toMatchObject({ domain: "site.test" });
  });

  it("refuses registrationResourceContext when acknowledgedRegistrationPredecessors is absent on policy", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, registerWorkRef } = await registerClaimWithPolicy(now);
    addUnresolvedSubmittedPredecessor(fixture, "credential-unacknowledged");

    await expect(
      fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])),
    ).rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
  });

  it("refuses registrationResourceContext when a new unresolved predecessor appears after start outside the acknowledged set", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, registerWorkRef } = await registerClaimWithPolicy(now, {
      acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")],
    });
    addUnresolvedSubmittedPredecessor(fixture, "credential-ack-1");
    addUnresolvedSubmittedPredecessor(fixture, "credential-race-new", "RECONCILIATION_REQUIRED");

    await expect(
      fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])),
    ).rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
  });

  it.each([
    ["raw credential id", { acknowledgedRegistrationPredecessors: ["credential-ack-1"] }],
    ["empty array", { acknowledgedRegistrationPredecessors: [] }],
    ["unsorted duplicate refs", { acknowledgedRegistrationPredecessors: [projectAccountRef("z"), projectAccountRef("a"), projectAccountRef("z")] }],
    ["undefined registration ceiling", { maxRegistrationSubmissions: undefined, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["zero registration ceiling", { maxRegistrationSubmissions: 0, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["missing routeFence", { routeFence: null, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["non-fresh routeFence", { routeFence: { ...knownFreshFence, accountRouteKind: "EXISTING_CREDENTIAL" }, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["login-proof routeFence", { routeFence: { ...knownFreshFence, requiredReasonCode: "VNEXT_LOGIN_PROOF_ADAPTER_READY" }, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["non-FULL_FLOW executionScope", { executionScope: "REGISTRATION_ONLY", acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["accountRecovery marker present", { accountRecovery: { credentialId: "credential-ack-1", mode: "ACCOUNT_ONLY" }, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["accountRecoveryRequestKey present", { accountRecoveryRequestKey: "recovery-req-1", acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["loginEmailConfirmation present", { loginEmailConfirmation: { credentialRef: "credential-ack-1" }, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["bound existing account present", { existingAccountsByDomain: { "site.test": { credentialId: "credential-existing" } }, acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
    ["READONLY effects", { allowedEffects: "READONLY", acknowledgedRegistrationPredecessors: [projectAccountRef("credential-ack-1")] }],
  ] as const)("fails closed on malformed or conflicting policy (%s)", async (_label, badPolicy) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const { fixture, registerWorkRef } = await registerClaimWithPolicy(now);
    Object.assign(fixture.db.attempt.conveyor.policy, badPolicy);
    addUnresolvedSubmittedPredecessor(fixture, "credential-ack-1");

    await expect(
      fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", registrationPrefillState("registration-current", 2, [])),
    ).rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
  });
});
