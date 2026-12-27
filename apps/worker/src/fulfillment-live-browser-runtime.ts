import { observeAccountProofResource, accountLoginProofReference } from "./account-login-proof";
import { ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS, IDENTITY_DISCOVERY_RESULT_RESERVE_MS, identityDiscoveryReference, observeIdentityDiscovery } from "@veriflow/shared";
import { discoveryVerificationPredicate, inspectDiscoveryChallenge, type DiscoveryChallengeDiagnostic } from "./identity-discovery-challenge-diagnostic";
import { createCandidateOtpWindow, otpStorageStatePresent, otpValuePresent } from "./email-verification-otp-window";
import { canonicalOriginCookiesChanged, classifyAccountBoundEmailVerification, classifyEmailVerificationTransition, emailVerificationSignals, type VerificationSignals } from "./email-verification-evidence";
import {
  loginClaimLive,
  boundLoginPostSubmitDiagnostic,
  loginPostSubmitBlockerSuffix,
  loginPostSubmitErrorCategory,
  loginPostSubmitExceptionDiagnostic,
  loginPostSubmitMayRecover,
  loginNavigationIndicator,
  loginReplyDiagnostic,
  type LoginPostSubmitStage,
  type LoginReplyCounts,
  type LoginReplyObservation,
  type LoginReplyStatusClass,
} from "./login-post-submit-evidence";
import { createHash, randomUUID } from "node:crypto";
import type { BrowserContextOptions, ElementHandle, Locator, Page, Response, Route } from "playwright";
import { CAPTCHA_CONTRACT_REASONS, EMAIL_VERIFICATION_CONSUME_ONLY_CODES, EMAIL_VERIFICATION_SHAPES, EMAIL_VERIFICATION_TERMINAL_CODES, toSafeAccessibleName, computeStructuredPageStateHashes, DeterministicExecutor, inspectCurrentRegistrationCapability, parseCaptchaApplicationDiagnostic, parseFulfillmentAdvancedCaptchaAuthority, type BrowserExecutionCommand, type CaptchaApplicationDiagnostic, type CaptchaContractReason, type EvidenceRef, type EmailVerificationShape, type FulfillmentMutationAdmitRequest, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { isBrowserInfrastructureError, markBrowserInfrastructureError, type BrowserPool } from "./browser-pool";
import { BrowserExecutionPreflightError, browserExecutionPreflightDiagnosticCode, isPermanentBrowserExecutionPreflightError, ProductionBrowserExecutionPreflight } from "./browser-execution-preflight";
import { installMainFrameGuard, MAIN_FRAME_GUARD_FAILED, mainFrameGuardFor, type MainFrameGuard } from "./fulfillment-main-frame-guard";
import { bindWorkerMagicLinkVerificationAction, classifyCurrentControlIdentity, extractWorkerStructuredPageState, parseWorkerStructuredPageState, readCurrentControlIdentity, redactWorkerMagicLinkLocation, restateWorkerStructuredPageState, type CurrentControlIdentityVerdict } from "./browser-structured-page-state";
import { FulfillmentSecretResolutionError, resolveFulfillmentCredential, resolveFulfillmentProxy } from "./fulfillment-secret-resolver";
import { withPooledBrowserContext } from "./scenarios/browser-scenario-runtime";
import { canonicalFixtureNetworkHost, type CanonicalControlledFixture } from "./canonical-controlled-fixture";
import { EMAIL_VERIFICATION_ACTIVATION_CODES, PlacementFulfillmentApiError, safeListedPlacementFulfillmentApiDiagnostic, type PlacementFulfillmentApiRepository } from "./placement-fulfillment-api-repository";
import { FulfillmentAuthStateStore, type FulfillmentAuthState } from "./fulfillment-auth-state-store";
import { timeoutAnswerMailDiagnostic } from "./mail-wait-diagnostic";
import { captchaResourceDiagnosticScope, captureCaptchaResourceDiagnostic, type CaptchaResourceDiagnosticConfig } from "./captcha-resource-diagnostic";
import { browserStopEvidenceScope, browserStopRecorder, stopDecisionInputs, withBrowserStopEvidence } from "./browser-stop-evidence";
import { LOGIN_EMAIL_CONFIRMATION_CALLBACK_FAILURE, loginEmailConfirmationCallbackRefusal, LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS, LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS, loginEmailConfirmationCapabilityApplies, parseLoginEmailConfirmationCapability, type LoginEmailConfirmationNotDispatchedReason, type LoginEmailConfirmationLeaseResponse, type LoginEmailConfirmationReport, type LoginEmailConfirmationUnavailableReason, type LoginEmailConfirmationWaitResponse } from "@veriflow/shared";
import { recognizeLoginEmailCodePage, type LoginEmailCodePageRecognition } from "./login-email-code-page";

/** Root2692: claim time kept back from the mail wait for the fill, admission, consume, click and post-click read. */
const LOGIN_EMAIL_CONFIRMATION_RESERVE_MS = 30_000;
/** Root2692: the least claim time left to ask for the confirmation lease at all. */
const LOGIN_EMAIL_CONFIRMATION_LEASE_MIN_MS = 2_000;
/** Root2692: the least claim time left for filling and submitting once a code is in hand. */
const LOGIN_EMAIL_CONFIRMATION_SUBMIT_RESERVE_MS = 10_000;
/** Root3498 M3: after the one confirmation click, the code form is re-read (never re-submitted) at this interval... */
const LOGIN_EMAIL_CONFIRMATION_REREAD_INTERVAL_MS = 500;
/** ...for at most this long... */
const LOGIN_EMAIL_CONFIRMATION_REREAD_MAX_MS = 8_000;
/** ...and never into the last part of the claim. */
const LOGIN_EMAIL_CONFIRMATION_REREAD_CLAIM_MARGIN_MS = 10_000;
/** Root3498 M4: reads of the page after the LOGIN settle (the first one is the read taken before), about this far apart. */
const POST_LOGIN_READS = 3;
const POST_LOGIN_READ_INTERVAL_MS = 1_000;

/**
 * Root3498 review: used ONLY at the two Root3498 call sites (the end of the post-login reads and the challenge check after
 * each discovery GET). A recognised code page counts there only when at least one enabled code control the recogniser
 * itself counts (loose, or in a VERIFICATION surface) is a fillable INPUT; a code-worded link, button or checkbox alone
 * never does. The Root2692 post-login recognition and the confirmation keep the recogniser unchanged.
 */
function codePageWithFillableCodeInput(state: StructuredPageState) {
  if (recognizeLoginEmailCodePage(state).kind !== "CODE_PAGE") return false;
  const verificationSurfaces = new Set(state.surfaces.filter((surface) => surface.role === "VERIFICATION").map((surface) => surface.surfaceId));
  return state.controls.some((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE" && !control.disabled && control.kind === "INPUT"
    && Array.isArray(control.capabilities) && control.capabilities.includes("FILL")
    && (control.surfaceId === null || verificationSurfaces.has(control.surfaceId)));
}

type FulfillmentRuntimeConfig = Partial<CaptchaResourceDiagnosticConfig> & { fulfillmentEmailVerificationMaxPolls?: number };
function hasCaptchaDiagnosticConfig(value: FulfillmentRuntimeConfig): value is CaptchaResourceDiagnosticConfig & FulfillmentRuntimeConfig {
  return typeof value.artifactsDir === "string" && value.artifactsDir.length > 0;
}
import { analyzeGenericRegistrationOutcome, isSuccessfulRegistrationOutcome } from "./scenarios/registration-outcome-analyzer";
import {
  captureFulfillmentCaptchaRequest,
  assertCaptchaPostSolveMutationGuardsClean,
  CaptchaCanonicalActionError,
  FulfillmentCaptchaBrokerError,
  hasCaptchaPostSolveMutationGuards,
  retainRegistrationStepMutationGuard,
  inspectFulfillmentCaptchaContract,
  runCaptchaPostSolveCanonicalAction,
  runCaptchaPostSolveCanonicalActionWithReceipt,
  trackFulfillmentCaptchaResources,
  type CaptchaChallengeExecutionResult,
  type CaptchaHydrationRequestProjection,
  type CaptchaHydrationSessionCookiePolicy,
  type ProductionCaptchaChallengeExecutor,
} from "./captcha-challenge-executor";
import {
  captchaOnlyChallenge,
  classifyRegistrationMutationResponse,
  classifyRegistrationPostSubmit,
  credentialValidationBlocked,
  discoverPublicUrl,
  discoverPublishedContentUrl,
  exactHintUrl,
  expectedPublicAnchor,
  invalidCombinedLoginIdentifierControl,
  invalidCombinedLoginIdentifierRepairAvailable,
  invalidNativeEmailIdentifierControl,
  loginIdentifierValue,
  loginSubmitEffectAbsent,
  loginSurfaceDiscoverable,
  loginSurfaceReady,
  normalizedRuntimePath,
  placementDisplayName,
  placementStartUrl,
  placementSurfaceCandidate,
  placementSurfaceReady,
  registrationActionValue,
  registrationObservation,
  registrationSubmitPendingDiscoverable,
  registrationSurfaceDiscoverable,
  registrationSurfaceReady,
  renderPlacementContent,
  requiredCredentialValidationBlocked,
  runtimeFamilyFingerprint,
  runtimeStateDigest,
  safeJsPlacementLabel,
  visibleRegistrationResponseText,
  type RegistrationCredentialValues,
} from "./fulfillment-live-browser-decisions";
export {
  classifyRegistrationMutationResponse,
  classifyRegistrationPostSubmit,
  discoverPublishedContentUrl,
  expectedPublicAnchor,
  invalidCombinedLoginIdentifierRepairAvailable,
  loginIdentifierValue,
  loginSubmitEffectAbsent,
  placementStartUrl,
  renderPlacementContent,
  requiredCredentialValidationBlocked,
  visibleRegistrationResponseText,
};

type LoadedClaim = any;
/** withPage options: the context options for the pool, plus whether the page must carry the main-frame redirect-hop
 * guard. REQUIRED is used for VERIFY_EMAIL only (LEAD DECISIONS A6); every other work kind keeps the pre-existing
 * page-route guard, which never sees a server-side redirect hop (R10). */
type FulfillmentPageOptions = BrowserContextOptions & Readonly<{ mainFrameGuard?: "REQUIRED" }>;
/** What a withPage task may read about its own page: the navigation the guards refused so far, if any. */
type FulfillmentPageControls = Readonly<{ blockedNavigation(): BrowserExecutionPreflightError | null }>;
const freshEmptyCaptchaPages = new WeakSet<Page>();
/** Pages that may navigate only while their main-frame guard is installed and live. */
const mainFrameGuardRequiredPages = new WeakSet<Page>();
const provenOwnedJsMutationContracts = new WeakMap<Page, Map<string, Readonly<{ expectedUrl: string; expectedMethod: string; expectedBodyDigest: string }>>>();
type MutationActionPreparationCode = "CONTROL_NOT_UNIQUE" | "IDENTITY_MISMATCH" | "IDENTITY_UNREADABLE" | "CONTRACT_INSPECTION_FAILED" | "FORM_MISSING" | "SUBMITTER_UNPROVEN" | "ENCTYPE_UNSUPPORTED" | "FORM_DATA_NON_SERIALIZABLE" | "PRE_SUBMIT_REQUEST_BLOCKED";
class MutationActionPreparationError extends Error {
  readonly name = "MutationActionPreparationError";
  constructor(readonly code: MutationActionPreparationCode, cause?: unknown) {
    super(code === "CONTROL_NOT_UNIQUE" ? "CURRENT_CONTROL_NOT_UNIQUE"
      : code === "IDENTITY_MISMATCH" ? "CURRENT_CONTROL_IDENTITY_MISMATCH"
        : code === "IDENTITY_UNREADABLE" ? "CURRENT_CONTROL_IDENTITY_UNREADABLE"
          : code === "PRE_SUBMIT_REQUEST_BLOCKED" ? "PRE_SUBMIT_REQUEST_BLOCKED"
            : "CAPTCHA_CANONICAL_MUTATION_CONTRACT_UNPROVEN");
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

export function hasCurrentAdvancedCaptchaAuthority(loaded: LoadedClaim, workerId: string, authority: unknown, now = Date.now()) {
  return currentAdvancedCaptchaAuthorityExpiresAt(loaded, workerId, authority, now) !== null;
}

export function currentAdvancedCaptchaAuthorityExpiresAt(loaded: LoadedClaim, workerId: string, authority: unknown, now = Date.now()) {
  if (!authority || loaded?.claim?.allowedEffects !== "LIVE"
    || ["VERIFY_PUBLIC", "RECONCILE"].includes(String(loaded?.claim?.kind))) return null;
  try {
    const parsed = parseFulfillmentAdvancedCaptchaAuthority(authority, {
      claim: loaded.claim,
      conveyorAttemptId: loaded.execution?.conveyorAttemptId,
      leaseGeneration: loaded.execution?.leaseGeneration,
      workerId,
      now,
    });
    return Date.parse(parsed.expiresAt);
  } catch {
    return null;
  }
}

function captchaMutationBodyDigest(body: string | Buffer) {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

export class FulfillmentRuntimeTransientError extends Error {
  override readonly name = "FulfillmentRuntimeTransientError";
}

class FulfillmentPlanningStoppedError extends Error {
  override readonly name = "FulfillmentPlanningStoppedError";
  constructor(
    readonly disposition: "POLICY" | "HUMAN_REQUIRED" | "UNSUPPORTED" | "BUDGET" | "TRANSIENT" | "INDETERMINATE",
    readonly next: "NONE" | "NEW_INTENT" | "RETRY_LATER" | "OPERATOR",
    readonly diagnosticRef: string,
    readonly pageState?: StructuredPageState,
  ) { super(diagnosticRef); }
}

/** Whether a link proven ONLY at a public URL that reconciliation itself
 * discovered (the account's own edit page did not show it) is reported
 * EFFECT_EXISTS. It stays false by policy, not for a durable limitation.
 * Since the 2026-11-02 P2-7 change the durable settle does accept
 * EFFECT_EXISTS after an uncertain placement dispatch (it projects a
 * PERSISTED row and requests anonymous VERIFY_PUBLIC). But such a discovered
 * page could be another account's page on the same site that already links
 * to the target; neither this worker nor the API nor the anonymous exact-href
 * verifier can attribute it to our write. So that case remains one terminal,
 * truthful INDETERMINATE receipt, never a false EFFECT_ABSENT. Do not flip
 * this without an attribution proof (independent review, 2026-11-02). */
export const DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY = false;

/** One generic, worker-owned implementation for the VNext live lane. It
 * consumes only canonical semantic actions and never accepts model
 * selectors, JavaScript, or arbitrary URLs. */
export class FulfillmentLiveBrowserRuntime {
  private readonly executor = new DeterministicExecutor();
  protected readonly discoveredPlacementEffectSettlesDurably: boolean = DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY;

  constructor(
    private readonly browserPool: BrowserPool,
    private readonly repository: PlacementFulfillmentApiRepository,
    private readonly preflight: Pick<ProductionBrowserExecutionPreflight, "assertAllowed"> = new ProductionBrowserExecutionPreflight(),
    private readonly resolveCredential: typeof resolveFulfillmentCredential = resolveFulfillmentCredential,
    private readonly authStates: Pick<FulfillmentAuthStateStore, "save" | "load" | "remove"> = new FulfillmentAuthStateStore(),
    private readonly captchaExecutor: Pick<ProductionCaptchaChallengeExecutor, "executeCurrent"> | null = null,
    private readonly resolveProxy: typeof resolveFulfillmentProxy = resolveFulfillmentProxy,
    private readonly resourceDiagnosticConfig?: FulfillmentRuntimeConfig,
  ) {}

  async diagnoseResource(loaded: LoadedClaim, workerId: string) {
    const config = this.resourceDiagnosticConfig;
    if (config?.captchaResourceDiagnosticPath === undefined) return null;
    const terminal = (diagnosticRef: string) => ({ kind: "WORK_STOPPED" as const, disposition: "UNSUPPORTED" as const, next: "OPERATOR" as const, diagnosticRef });
    if (!hasCaptchaDiagnosticConfig(config)) return terminal("captcha-resource:scope-invalid");
    let scope;
    try {
      scope = captchaResourceDiagnosticScope(config, loaded,
        currentAdvancedCaptchaAuthorityExpiresAt(loaded, workerId, loaded.execution?.advancedCaptchaAuthority));
    } catch { return terminal("captcha-resource:scope-invalid"); }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const fixtureHost = canonicalFixtureNetworkHost(new URL(scope.entryUrl).origin, this.canonicalFixture());
      const operation = withPooledBrowserContext({ browserPool: this.browserPool, deadlineAt: scope.deadlineAt, abortSignal: controller.signal }, {}, async (context, controls) => {
        controls.throwIfAborted();
        if ((await context.cookies()).length !== 0) return "captcha-resource:context-not-empty";
        controls.throwIfAborted();
        const page = await context.newPage(); controls.trackPage(page);
        return captureCaptchaResourceDiagnostic(page, scope, async (deadlineAt) => {
          await this.preflight.assertAllowed(scope.entryUrl, deadlineAt);
          controls.throwIfAborted();
          return page.goto(scope.entryUrl, { waitUntil: "domcontentloaded", timeout: Math.max(1, deadlineAt - Date.now()) });
        }, controller.signal);
      }, fixtureHost ? { controlledPrivateHost: fixtureHost } : {}).catch(() => controller.signal.aborted || Date.now() >= scope.deadlineAt ? "captcha-resource:timeout" : "captcha-resource:runtime-failed");
      const result = await Promise.race([operation, new Promise<string>((resolveTimeout) => {
        timer = setTimeout(() => { controller.abort(); resolveTimeout("captcha-resource:timeout"); }, Math.max(0, scope.deadlineAt - Date.now()));
      })]);
      return terminal(result);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }

  async execute(loaded: LoadedClaim, workerId: string) {
    const diagnostic = await this.diagnoseResource(loaded, workerId);
    if (diagnostic) return diagnostic;
    try {
      if (loaded.claim.kind === "CLEAN_LOGIN") return await this.cleanLogin(loaded, workerId);
      if (loaded.claim.kind === "REGISTER") return await this.register(loaded, workerId);
      if (loaded.claim.kind === "VERIFY_EMAIL") return await this.verifyEmail(loaded, workerId);
      if (loaded.claim.kind === "PLACE") return await this.place(loaded, workerId);
      if (loaded.claim.kind === "VERIFY_PUBLIC") return await this.verifyPublic(loaded, workerId);
      if (loaded.claim.kind === "RECONCILE") return await this.reconcile(loaded, workerId);
      return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: `m3-worker-stage-not-connected:${String(loaded.claim.kind).toLowerCase()}` };
    } catch (error) {
      if (error instanceof FulfillmentSecretResolutionError && error.failureClass === "DETERMINISTIC") {
        return stopped(`SECRET:${error.code}`);
      }
      throw error;
    }
  }

  async exploreGoal(loaded: LoadedClaim, workerId: string) {
    const diagnostic = await this.diagnoseResource(loaded, workerId);
    if (diagnostic) return diagnostic;
    if (loaded.claim.kind !== "OBSERVE_CURRENT_STATE" || loaded.claim.allowedEffects !== "LIVE") return stopped("GOAL_EXPLORATION_SCOPE_INVALID");
    try {
      return await this.withPage(loaded, 1, {}, async (page) => {
        await this.goto(page, new URL(loaded.execution.entryPath, loaded.intent.canonicalOrigin).href, loaded);
        const initial = await this.observe(page, loaded, 1, "OBSERVING", { mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN" });
        const accountRouteKind = loaded.execution.accountRouteKind;
        const accountless = accountRouteKind === "ACCOUNTLESS";
        const explored = await this.exploreSafeNavigation(page, loaded, workerId, initial, {
          contextGeneration: 1, stage: "OBSERVING", session: { mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN" },
          target: (state) => accountless ? placementSurfaceReady(state)
            : accountRouteKind === "EXISTING_CREDENTIAL" ? loginSurfaceDiscoverable(state) && Boolean(loaded.execution.existingCredentialRef) || state.blockers.length > 0
              : accountRouteKind === "FRESH_REGISTRATION" ? registrationSurfaceDiscoverable(state) || registrationSubmitPendingDiscoverable(state) || state.blockers.length > 0
                : loginSurfaceReady(state) && Boolean(loaded.execution.existingCredentialRef) || registrationSurfaceReady(state) || registrationSubmitPendingDiscoverable(state),
        });
        if (explored.kind === "STOPPED") return explored.stop;
        if (accountless) return {
          kind: "OBSERVATION_COMPLETED",
          pageState: explored.state,
          accountRoute: "ACCOUNTLESS",
          registrationPrefillReady: false,
          existingCredentialRef: null,
        };
        if (accountRouteKind === "EXISTING_CREDENTIAL") {
          if (!loaded.execution.existingCredentialRef || !loginSurfaceDiscoverable(explored.state) && !captchaOnlyChallenge(explored.state)) return stopped("GOAL_ACCOUNT_STRATEGY_INVALID", explored.state);
          return { kind: "OBSERVATION_COMPLETED", pageState: explored.state, accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: loaded.execution.existingCredentialRef };
        }
        if (accountRouteKind === "FRESH_REGISTRATION") {
          return registrationSurfaceDiscoverable(explored.state) || registrationSubmitPendingDiscoverable(explored.state) || captchaOnlyChallenge(explored.state) ? registrationObservation(explored.state) : stopped("GOAL_ACCOUNT_STRATEGY_INVALID", explored.state);
        }
        const planned = await this.requestPlan(loaded, workerId, explored.state, "GOAL");
        if (planned?.state === "STOPPED") return planningStopped(planned, explored.state);
        const capabilityIds = (planned?.plan?.nodes ?? []).filter((node: any) => node?.kind === "CAPABILITY_REQUEST").map((node: any) => node.capabilityId);
        if (capabilityIds.length !== 1) return stopped("GOAL_ACCOUNT_STRATEGY_NOT_SELECTED", explored.state);
        if (capabilityIds[0] === "USE_EXISTING_ACCOUNT" && loaded.execution.existingCredentialRef) {
          return { kind: "OBSERVATION_COMPLETED", pageState: explored.state, accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: loaded.execution.existingCredentialRef };
        }
        if (capabilityIds[0] === "REQUEST_FRESH_REGISTRATION" && (registrationSurfaceReady(explored.state) || registrationSubmitPendingDiscoverable(explored.state))) return registrationObservation(explored.state);
        return stopped("GOAL_ACCOUNT_STRATEGY_INVALID", explored.state);
      });
    } catch (error) {
      return runtimeStopped("GOAL_EXPLORATION_RUNTIME", error);
    }
  }

  private async cleanLogin(loaded: LoadedClaim, workerId: string) {
    if (!loaded.execution.credential || loaded.execution.existingCredentialRef !== loaded.execution.credential.credentialId) {
      return stopped("EXISTING_ACCOUNT_CREDENTIAL_NOT_BOUND");
    }
    const recoverySession = loaded.execution.accountProof ? null : await this.loadRegistrationRecoverySession(loaded);
    if (recoverySession) {
      const recoveryGeneration = Math.max(2, recoverySession.contextGeneration + 1);
      try {
        const recovered = await this.withPage(loaded, recoveryGeneration, { storageState: recoverySession.storageState }, async (page, context) => {
          await this.goto(page, new URL(loaded.execution.entryPath, loaded.intent.canonicalOrigin).href, loaded);
          if (!await currentAccountEvidence(page)) return null;
          const pageState = await this.observe(page, loaded, recoveryGeneration, "LOGGING_IN", {
            mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED",
          });
          const authStateRef = await this.authStates.save({
            fulfillmentRef: loaded.claim.fulfillmentRef,
            siteId: loaded.intent.siteId,
            credentialRef: loaded.execution.credential.credentialId,
            contextGeneration: recoveryGeneration,
            storageState: await context.storageState(),
          });
          return {
            kind: "CLEAN_LOGIN_COMPLETED" as const,
            pageState,
            accountProofRef: `account-proof:${digest({ workRef: loaded.claim.workRef, state: pageState.hashes.executionStateHash })}`,
            credentialRef: loaded.execution.credential.credentialId,
            authStateRef,
            mutationIntentRef: null,
            freshContextGeneration: recoveryGeneration,
          };
        });
        if (recovered) return recovered;
      } catch (error) {
        return runtimeStopped("CLEAN_LOGIN_RECOVERY_RUNTIME", error);
      }
    }
    const credential = await this.resolveCredential(loaded.execution.credential);
    const generation = Math.max(2, Number(loaded.current.latestPageState?.session?.contextGeneration ?? 0) + 1);
    const credentialPath = loaded.execution.credential.kind === "REGISTRATION_PROVISIONING" ? "FRESH" as const : "EXISTING_ACCOUNT" as const;
    // Root2616: bounded private evidence of the page at a stop, before the lease closes it. It never changes the result.
    const stopEvidence = browserStopRecorder();
    const stopEvidenceScope = browserStopEvidenceScope(this.resourceDiagnosticConfig, loaded, generation, [credential.password, credential.loginIdentifier, credential.email]);
    try {
      return await this.withPage(loaded, generation, {}, withBrowserStopEvidence(stopEvidenceScope, stopEvidence, async (page, context) => {
        const proof = loaded.execution.accountProof;
        // Root2365: an identity-discovery scope has no descriptor, so it has no oracle baseline and never decides authentication.
        const discovery = proof?.schema === ACCOUNT_IDENTITY_DISCOVERY_SCHEMA;
        if (proof && (await context.cookies()).length !== 0) return stopped("ACCOUNT_PROOF_CONTEXT_NOT_FRESH");
        if (proof && !discovery && !await observeAccountProofResource(page, proof, false, Date.parse(loaded.claim.claimExpiresAt)))
          return stopped("ACCOUNT_PROOF_ANONYMOUS_BASELINE_REFUSED");
        await this.goto(page, new URL(loaded.execution.entryPath, loaded.intent.canonicalOrigin).href, loaded);
        let state = await this.observe(page, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" });
        if (!loginSurfaceReady(state)) {
          const explored = await this.exploreSafeNavigation(page, loaded, workerId, state, {
            contextGeneration: generation, stage: "LOGGING_IN", session: { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" }, target: loginSurfaceReady,
          });
          if (explored.kind !== "FOUND") return explored.stop;
          state = explored.state;
        }
        const captcha = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" });
        if (captcha.kind === "STOPPED") return captcha.stop;
        state = captcha.state;
        if (state.blockers.length) return stopped(`LOGIN_BLOCKED:${state.blockers[0]!.code}`, state);
        const planned = await this.plannedActions(loaded, workerId, state, "LOGIN");
        const identifiers = planned.filter((action) => action.tool === "FILL" && ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME"].includes(String(action.valueRef)));
        const passwords = planned.filter((action) => action.tool === "FILL" && action.valueRef === "PASSWORD");
        if (identifiers.length !== 1 || passwords.length !== 1) return stopped("LOGIN_SURFACE_AMBIGUOUS", state);
        await fillAction(page, state, identifiers[0]!, loginIdentifierValue(state, identifiers[0]!, credential));
        await fillAction(page, state, passwords[0]!, credential.password);
        // Names only, from the filled controls. The reply watch correlates a body by these keys and never records values.
        const loginFieldNames = await boundLoginFieldNames(page, state, [identifiers[0]!, passwords[0]!]);
        await settleCredentialPrefill(page);
        state = await this.observe(page, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" });
        let combinedIdentifierRepair = false;
        if (requiredCredentialValidationBlocked(state, "LOGIN")) {
          combinedIdentifierRepair = invalidCombinedLoginIdentifierRepairAvailable(state, credential);
          if (!await repairInvalidCredentialPrefill(page, state, credential, "LOGIN")) return stopped("LOGIN_PREFILL_VALIDATION_BLOCKED", state);
          await settleCredentialPrefill(page, 2_000);
          state = await this.observe(page, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" });
        }
        if (requiredCredentialValidationBlocked(state, "LOGIN")) {
          return stopped(combinedIdentifierRepair ? "EXISTING_CREDENTIAL_IDENTIFIERS_REJECTED" : "LOGIN_PREFILL_VALIDATION_BLOCKED", state);
        }
        const commitPlan = await this.plannedActions(loaded, workerId, state, "LOGIN");
        const submits = state.actions.filter((action) => action.derivedIntent === "LOGIN_SUBMIT" && commitPlan.some((candidate) => candidate.actionId === action.actionId));
        if (submits.length !== 1) return stopped("LOGIN_SUBMIT_AMBIGUOUS", state);
        // Root2374 r2 (Root 7af minimalContract[2]): a discovery saves NO auth state or session, not even this pre-dispatch snapshot;
        // its uncertainty keeps the mutation reference and holds with a null authStateRef. Proof snapshots are unchanged.
        const preDispatchAuthStateRef = discovery ? null : await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: loaded.execution.credential.credentialId, contextGeneration: generation, storageState: await context.storageState() });
        const admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: submits[0]!.actionId, pageState: state });
        const reply = watchLoginReply(page, loginFieldNames);
        const replyRef = (observation = reply ? reply.observation : null) => observation ? loginReplyDiagnostic(observation) : "login_submit:no_watch";
        const claimDeadline = () => Math.min(Date.parse(loaded.claim.claimExpiresAt), proof ? Date.parse(proof.expiresAt) : Infinity);
        const claimLive = () => loginClaimLive(Date.now(), claimDeadline());
        const authIdentity = { fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: loaded.execution.credential.credentialId, contextGeneration: generation };
        let phase: LoginPostSubmitStage = "submit";
        let authenticated = false;
        let resultState: StructuredPageState | undefined;
        stopEvidence.stage = () => phase;
        stopEvidence.reply = () => reply ? reply.observation : null;
        // One read-only recovery for a destroyed evidence or observe read. A throw here must stay uncertain:
        // the outer CLEAN_LOGIN_RUNTIME catch can fill and click again.
        let recoveredDestruction: { phase: "evidence" | "observe"; error: unknown } | null = null;
        // Root2692: the one finite login e-mail-code report; every fact of this login carries it once it exists.
        let loginEmailConfirmation: LoginEmailConfirmationReport | undefined;
        const withConfirmation = <T extends object>(fact: T) => loginEmailConfirmation ? { ...fact, loginEmailConfirmation } : fact;
        const confirmationApplies = () => loginEmailConfirmationCapabilityApplies(parseLoginEmailConfirmationCapability(loaded.execution?.loginEmailConfirmation),
          { credentialRef: loaded.execution.credential.credentialId, canonicalHost: new URL(loaded.intent.canonicalOrigin).hostname, nowMs: Date.now() });
        const loginUncertain = (pageState: StructuredPageState, diagnosticRef?: string, authStateRef: string | null = preDispatchAuthStateRef) =>
          withConfirmation(uncertain("LOGIN_SUBMIT", pageState, admission.mutationIntentRef, loaded.execution.credential.credentialId, null, null, authStateRef, diagnosticRef));
        const failureDiagnostic = (failedPhase: LoginPostSubmitStage, error: unknown) => {
          const marker = failedPhase === "auth_save" ? null : failedPhase === "observe" ? "state:unobserved" as const : "evidence:unobserved" as const;
          // One read of the watch's observation supplies the reply segment and, for a submit failure only, the navigation
          // token, in this one synchronous call: no listener runs in between, so the two cannot disagree.
          const observation = reply ? reply.observation : null;
          return loginPostSubmitExceptionDiagnostic(replyRef(observation), failedPhase, loginPostSubmitErrorCategory(error), marker, "",
            failedPhase === "submit" ? loginNavigationIndicator(observation) : null);
        };
        const savedAuthRef = () => saveAuthStateSafely(this.authStates, context, authIdentity).then((ref) => ref ?? preDispatchAuthStateRef);
        const recoverDestroyedContext = async (error: unknown) => {
          if (!loginPostSubmitMayRecover({
            alreadyRecovered: recoveredDestruction !== null,
            category: loginPostSubmitErrorCategory(error),
            nowMs: Date.now(),
            deadlineAtMs: claimDeadline(),
          })) return false;
          const loadTimeoutMs = Math.min(3_000, claimDeadline() - Date.now());
          if (loadTimeoutMs > 0) await page.waitForLoadState("domcontentloaded", { timeout: loadTimeoutMs }).catch(() => undefined);
          if (!claimLive()) return false;
          const pauseMs = Math.min(250, claimDeadline() - Date.now());
          if (pauseMs > 0) await page.waitForTimeout(pauseMs).catch(() => undefined);
          return claimLive();
        };
        try {
          if (proof && !claimLive()) return loginUncertain(state, "account-proof-authority-expired", preDispatchAuthStateRef);
          await clickMutationAction(page, state, submits[0]!, claimDeadline());
          phase = "settle";
          if (reply) await settleAfterLoginSubmit(page, reply, claimDeadline());
          else await settleDom(page);
          phase = "evidence";
          if (discovery) {
            // Root2365: observe only; no authentication decision, no auth-state save, never CLEAN_LOGIN_COMPLETED.
            phase = "observe";
            // Root3498 M4: up to POST_LOGIN_READS reads, so a code form shown a moment late is still seen. A read that shows
            // verification evidence ends them and that evidence stays a stop below (it can only add a stop).
            const postLogin = await this.readAfterLoginSettle(page, () => this.observe(page, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" }),
              claimDeadline, () => verificationEvidencePresent(page));
            resultState = postLogin.state;
            // Root2692: a post-login e-mail-code page is recognised positively, before any discovery GET. Without an
            // applicable capability or a usable code it is a typed stop; with both, at most ONE confirmation runs on this
            // same page and discovery then only observes, exactly as before. Nothing here decides authentication.
            const codePage = resultState.blockers.length > 0 ? null : recognizeLoginEmailCodePage(resultState);
            if (codePage?.kind === "CODE_PAGE") {
              stopEvidence.decision = stopDecisionInputs("POST_SUBMIT", resultState.blockers, null);
              const confirmed = await this.confirmLoginEmailCode({ page, loaded, workerId, generation, credentialPath,
                loginMutationIntentRef: admission.mutationIntentRef, state: resultState, recognition: codePage, deadline: claimDeadline });
              loginEmailConfirmation = confirmed.report;
              resultState = confirmed.state;
              if (confirmed.report.state !== "SUBMITTED") {
                return withConfirmation({ kind: "IDENTITY_DISCOVERY_OBSERVED" as const, pageState: resultState, discoveryRef: identityDiscoveryReference(proof, admission.mutationIntentRef),
                  credentialRef: loaded.execution.credential.credentialId, mutationIntentRef: admission.mutationIntentRef, freshContextGeneration: generation,
                  outcome: "CHALLENGE_STOP" as const, pages: [] });
              }
            }
            // Same short-circuit and truthiness as before; the two inputs are only kept for the stop evidence. After the one
            // confirmation, an uncertain click or a code form still shown also stops: there is never a second one.
            const blockedAfterSubmit = resultState.blockers.length > 0;
            // Root3498 M4: evidence already seen by the read that ended the post-login reads stays seen (never cleared by a later read).
            const verificationEvidence = blockedAfterSubmit ? null : postLogin.evidenceSeen || await verificationEvidencePresent(page);
            const confirmationUnsettled = loginEmailConfirmation?.state === "SUBMITTED" && (loginEmailConfirmation.dispatch === "UNCERTAIN" || !loginEmailConfirmation.codeFormCleared);
            const challenged = blockedAfterSubmit || Boolean(verificationEvidence) || confirmationUnsettled;
            stopEvidence.decision = stopDecisionInputs("POST_SUBMIT", resultState.blockers, verificationEvidence);
            let challengeDiagnostic: DiscoveryChallengeDiagnostic | undefined;
            const found = challenged ? { outcome: "CHALLENGE_STOP" as const, pages: [] }
              : await observeIdentityDiscovery(page, proof, { entryPath: proof.entrypointPath, deadline: claimDeadline() - IDENTITY_DISCOVERY_RESULT_RESERVE_MS,
                // Root3470: value-free admission diagnostics for the private stop bundle only (never the fact or a decision).
                diagnostics: (facts) => { stopEvidence.discovery = facts; },
                // Root2374 F1: the SAME bounded blocker/one-time-code inspection as after the submit, after EVERY discovery GET.
                challenge: async (current: Page) => {
                  const observed = await this.observe(current, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" });
                  const blockers = observed.blockers;
                  let verification: "VERIFICATION_SELECTOR" | "VERIFICATION_PATH" | null = null;
                  // Root3498 M4: a GET that lands on an e-mail-code page is also a stop (the positive recogniser, after the two
                  // existing terms). It only adds a stop: never a second confirmation, fill or click. A fillable code input is
                  // required, so a settings page with a code-worded link or checkbox is not a stop.
                  const stopped = blockers.length > 0 || (verification = await discoveryVerificationPredicate(current)) !== null
                    || codePageWithFillableCodeInput(observed);
                  if (!stopped) return false;
                  // Unchanged inputs for the two existing terms; a recogniser-only stop records the predicate as evaluated false.
                  stopEvidence.decision = stopDecisionInputs("DISCOVERY_GET", blockers, blockers.length > 0 ? null : verification !== null, { verificationTerm: blockers.length > 0 ? undefined : verification });
                  // The diagnostic's stopPredicate grammar is closed to the two existing terms and BLOCKERS: a recogniser-only stop has none.
                  if (blockers.length === 0 && verification === null) return true;
                  // Observation is best effort: even malformed unexpected blocker codes must not change the stop.
                  try {
                    const blockerCodes = [...new Set(blockers.map((blocker) => blocker.code))].sort();
                    if (blockerCodes.every((code) => ["CAPTCHA", "MFA", "PHONE", "PAYMENT", "POLICY", "UNSAFE_HOST", "UNSUPPORTED_CONTROL"].includes(code))
                      && (blockers.length === 0 || blockerCodes.length > 0)) {
                      challengeDiagnostic = {
                        stopPredicate: blockers.length > 0 ? "BLOCKERS" : verification!,
                        blockerCodes,
                        inspection: await inspectDiscoveryChallenge(current, loaded.intent.domain, claimDeadline()),
                      };
                    }
                  } catch { challengeDiagnostic = undefined; }
                  return true;
                } });
            return withConfirmation({ kind: "IDENTITY_DISCOVERY_OBSERVED" as const, pageState: resultState, discoveryRef: identityDiscoveryReference(proof, admission.mutationIntentRef),
              credentialRef: loaded.execution.credential.credentialId, mutationIntentRef: admission.mutationIntentRef, freshContextGeneration: generation,
              outcome: found.outcome, pages: found.pages, ...(challengeDiagnostic === undefined ? {} : { challengeDiagnostic }) });
          }
          // Root2692: only under an applicable capability, the page is read BEFORE the authentication check, which can
          // navigate away (a proof's resource GET). Without one, the ordinary sequence below is unchanged.
          const confirmationCapable = confirmationApplies();
          if (confirmationCapable) {
            phase = "observe";
            // Root3498 M4: the same bounded post-login reads as in discovery (reads and waits only).
            const codeState = (await this.readAfterLoginSettle(page, () => this.observe(page, loaded, generation, "LOGGING_IN", { mode: "CREDENTIAL_BOUND", credentialPath, auth: "PENDING" }),
              claimDeadline)).state;
            const codePage = codeState.blockers.length > 0 ? null : recognizeLoginEmailCodePage(codeState);
            if (codePage?.kind === "CODE_PAGE") {
              const confirmed = await this.confirmLoginEmailCode({ page, loaded, workerId, generation, credentialPath,
                loginMutationIntentRef: admission.mutationIntentRef, state: codeState, recognition: codePage, deadline: claimDeadline });
              loginEmailConfirmation = confirmed.report;
              if (confirmed.report.state !== "SUBMITTED" || confirmed.report.dispatch === "UNCERTAIN") {
                return loginUncertain(confirmed.state, reply ? loginReplyDiagnostic(reply.observation) : undefined, await savedAuthRef());
              }
            }
            phase = "evidence";
          }
          try {
            authenticated = proof ? await observeAccountProofResource(page, proof, true, claimDeadline() - ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS) : await currentAccountEvidence(page);
          } catch (error) {
            if (!await recoverDestroyedContext(error) || !claimLive()) throw error;
            recoveredDestruction = { phase: "evidence", error };
            try {
              authenticated = proof ? await observeAccountProofResource(page, proof, true, claimDeadline() - ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS) : await currentAccountEvidence(page);
            } catch (second) {
              throw loginPostSubmitErrorCategory(second) === "execution_context_destroyed" ? error : second;
            }
          }
          phase = "observe";
          const observeSession = () => ({ mode: "AUTHENTICATED_READONLY" as const, credentialPath, auth: authenticated ? "CLEAN_LOGIN_VERIFIED" as const : "FAILED" as const });
          try {
            resultState = await this.observe(page, loaded, generation, "LOGGING_IN", observeSession());
          } catch (error) {
            if (!await recoverDestroyedContext(error) || !claimLive()) throw error;
            recoveredDestruction = { phase: "observe", error };
            try {
              // Recovered document only. The pre-destruction authenticated flag must not complete the login.
              authenticated = proof ? await observeAccountProofResource(page, proof, true, claimDeadline() - ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS) : await currentAccountEvidence(page);
            } catch (second) {
              throw loginPostSubmitErrorCategory(second) === "execution_context_destroyed" ? error : second;
            }
            if (!claimLive()) throw error;
            try {
              resultState = await this.observe(page, loaded, generation, "LOGGING_IN", observeSession());
            } catch (second) {
              throw loginPostSubmitErrorCategory(second) === "execution_context_destroyed" ? error : second;
            }
          }
          const observed = resultState;
          // Root2692: without a capability, an e-mail-code page left by an unauthenticated login is reported as such (the
          // outcome is unchanged: still an uncertain login).
          if (!loginEmailConfirmation && !confirmationCapable && !authenticated && observed.blockers.length === 0 && recognizeLoginEmailCodePage(observed).kind === "CODE_PAGE")
            loginEmailConfirmation = Object.freeze({ state: "REQUIRED_NO_CAPABILITY" as const });
          stopEvidence.decision = stopDecisionInputs("POST_SUBMIT", observed.blockers, null, { authenticated });
          const blocked = loginPostSubmitBlockerSuffix(observed.blockers.map((blocker) => blocker.code));
          // Blockers are checked before the negative reply. A returned read is observed, so neither branch adds an unobserved marker.
          if (blocked) {
            const diagnostic = boundLoginPostSubmitDiagnostic(recoveredDestruction
              ? loginPostSubmitExceptionDiagnostic(replyRef(), recoveredDestruction.phase, loginPostSubmitErrorCategory(recoveredDestruction.error), null, blocked)
              : `${replyRef()}${blocked}`);
            return loginUncertain(observed, diagnostic, await savedAuthRef());
          }
          if (!authenticated) {
            return loginUncertain(observed, reply ? loginReplyDiagnostic(reply.observation) : undefined, await savedAuthRef());
          }
          if (!claimLive()) return loginUncertain(observed, reply ? loginReplyDiagnostic(reply.observation) : undefined, preDispatchAuthStateRef);
          phase = "auth_save";
          try {
            const authStateRef = await this.authStates.save({ ...authIdentity, storageState: await context.storageState() });
            return withConfirmation({
              kind: "CLEAN_LOGIN_COMPLETED", pageState: observed, accountProofRef: proof ? accountLoginProofReference(proof, admission.mutationIntentRef) : `account-proof:${digest({ workRef: loaded.claim.workRef, state: observed.hashes.executionStateHash })}`,
              credentialRef: loaded.execution.credential.credentialId, authStateRef, mutationIntentRef: admission.mutationIntentRef, freshContextGeneration: generation
            });
          } catch (error) {
            return loginUncertain(observed, failureDiagnostic("auth_save", error), preDispatchAuthStateRef);
          }
        } catch (error) {
          if (phase === "auth_save" && resultState) return loginUncertain(resultState, failureDiagnostic("auth_save", error), preDispatchAuthStateRef);
          // Root2365: a failed discovery stays uncertain (held) and never saves the post-login session.
          return loginUncertain(state, failureDiagnostic(phase, error), discovery ? preDispatchAuthStateRef : await savedAuthRef());
        } finally {
          reply?.stop();
        }
      }));
    } catch (error) {
      return runtimeStopped("CLEAN_LOGIN_RUNTIME", error);
    }
  }

  /**
   * Root2692: at most ONE ordinary e-mail-code confirmation on the SAME live page, right after this work's own
   * LOGIN_SUBMIT, inside the same claim, under an applicable explicit capability only. The code comes from the API's
   * wait on the credential's own bound mailbox; it is filled once, admitted as LOGIN_EMAIL_CONFIRMATION_SUBMIT, consumed
   * once and clicked once. No resend, no new login, no navigation, no session save, no authentication decision. It never
   * throws: every exit is one finite report, and the code value goes only into the page and the admit request.
   */
  private async confirmLoginEmailCode(input: {
    page: Page; loaded: LoadedClaim; workerId: string; generation: number; credentialPath: "FRESH" | "EXISTING_ACCOUNT";
    loginMutationIntentRef: string; state: StructuredPageState; recognition: Extract<LoginEmailCodePageRecognition, { kind: "CODE_PAGE" }>; deadline: () => number;
  }): Promise<{ report: LoginEmailConfirmationReport; state: StructuredPageState }> {
    const { page, loaded, workerId, generation } = input;
    const session = { mode: "CREDENTIAL_BOUND" as const, credentialPath: input.credentialPath, auth: "PENDING" as const };
    let state = input.state;
    const unavailable = (reason: LoginEmailConfirmationUnavailableReason) => ({ report: Object.freeze({ state: "UNAVAILABLE" as const, reason }), state });
    // Root2966: a failed callback keeps one closed token of its stage and failure kind (never a code, message or value);
    // Root2997: plus the answer's exact refusal when the repository kept a listed one beside an HTTP-class token.
    const callbackFailed = (stage: "LEASE" | "WAIT" | "ADMIT", error: unknown) => {
      const callbackFailure = loginEmailConfirmationCallbackFailure(stage, error);
      const callbackRefusal = /_HTTP_[45]XX$/u.test(callbackFailure) && error instanceof PlacementFulfillmentApiError ? loginEmailConfirmationCallbackRefusal(error.refusal) : null;
      return { report: Object.freeze({ state: "UNAVAILABLE" as const, reason: "CALLBACK_FAILED" as const, callbackFailure, ...(callbackRefusal ? { callbackRefusal } : {}) }), state };
    };
    const capability = parseLoginEmailConfirmationCapability(loaded.execution?.loginEmailConfirmation);
    if (!loginEmailConfirmationCapabilityApplies(capability, { credentialRef: loaded.execution.credential.credentialId, canonicalHost: new URL(loaded.intent.canonicalOrigin).hostname, nowMs: Date.now() })) {
      return { report: Object.freeze({ state: "REQUIRED_NO_CAPABILITY" as const }), state };
    }
    // Nothing is read from the mailbox unless exactly one code field and one submit can take it.
    if (input.recognition.ambiguous) return unavailable("PAGE_AMBIGUOUS");
    // An ordinary CLEAN_LOGIN claim is shorter than any mail wait: the API binds this confirmation and renews the claim
    // once, BEFORE the wait, and the browser lease and every budget below follow the renewed end (the same rule as a
    // planning renewal). The wait then replays that renewal.
    if (input.deadline() - Date.now() < LOGIN_EMAIL_CONFIRMATION_LEASE_MIN_MS) return unavailable("CLAIM_DEADLINE");
    let lease: LoginEmailConfirmationLeaseResponse;
    try {
      lease = await this.repository.leaseLoginEmailConfirmation(loaded.claim.workRef, { workerId, loginMutationIntentRef: input.loginMutationIntentRef });
    } catch (error) { return callbackFailed("LEASE", error); }
    if (lease.kind !== "READY") return unavailable(lease.reason);
    this.applyRenewedDeadline(loaded, lease.claimExpiresAt);
    const waitMs = Math.floor(Math.min(LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS, input.deadline() - Date.now() - LOGIN_EMAIL_CONFIRMATION_RESERVE_MS));
    if (!(waitMs >= LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS)) return unavailable("CLAIM_DEADLINE");
    const codePageUrl = page.url();
    let answer: LoginEmailConfirmationWaitResponse;
    try {
      answer = await this.repository.waitForLoginEmailConfirmation(loaded.claim.workRef, { workerId, loginMutationIntentRef: input.loginMutationIntentRef, timeoutMs: waitMs });
    } catch (error) { return callbackFailed("WAIT", error); }
    if (answer.kind !== "CODE") return unavailable(answer.reason);
    const { artifactRef, code } = answer;
    // The SAME page: same address, no blocker, one unambiguous code form with the same fingerprint as before the wait.
    const samePage = (current: StructuredPageState, recognition: LoginEmailCodePageRecognition): recognition is Extract<LoginEmailCodePageRecognition, { kind: "CODE_PAGE" }> =>
      page.url() === codePageUrl && current.blockers.length === 0 && recognition.kind === "CODE_PAGE" && !recognition.ambiguous
        && recognition.formFingerprint === input.recognition.formFingerprint;
    if (input.deadline() - Date.now() < LOGIN_EMAIL_CONFIRMATION_SUBMIT_RESERVE_MS) return unavailable("CLAIM_DEADLINE");
    try {
      state = await this.observe(page, loaded, generation, "LOGGING_IN", session);
      const beforeFill = recognizeLoginEmailCodePage(state);
      if (!samePage(state, beforeFill)) return unavailable("PAGE_CHANGED");
      const codeAction = state.actions.find((action) => action.actionId === beforeFill.codeActionIds[0]);
      if (!codeAction) return unavailable("PAGE_CHANGED");
      await fillAction(page, state, codeAction, code);
      state = await this.observe(page, loaded, generation, "LOGGING_IN", session);
    } catch {
      // Before admission: nothing admitted, consumed or submitted. No error text is kept (it could carry the code).
      return unavailable("PAGE_CHANGED");
    }
    const filled = recognizeLoginEmailCodePage(state);
    if (!samePage(state, filled)) return unavailable("PAGE_CHANGED");
    const submit = state.actions.find((action) => action.actionId === filled.submitActionIds[0]);
    if (!submit) return unavailable("PAGE_AMBIGUOUS");
    // Root3302: the code field's name attribute (never its value), so the reply watch below can tell the confirmation
    // request from other traffic; [] when unreadable (the watch then waits on any same-origin body request).
    const replyFieldNames = await boundLoginFieldNames(page, state, state.actions.filter((action) => action.actionId === filled.codeActionIds[0]));
    if (input.deadline() - Date.now() < LOGIN_EMAIL_CONFIRMATION_SUBMIT_RESERVE_MS) return unavailable("CLAIM_DEADLINE");
    const admitted = state;
    let mutationIntentRef: string;
    try {
      mutationIntentRef = (await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: submit.actionId, pageState: admitted, verificationArtifactRef: artifactRef, verificationValue: code })).mutationIntentRef;
    } catch (error) { return callbackFailed("ADMIT", error); }
    const notDispatched = (reason: LoginEmailConfirmationNotDispatchedReason) => ({ report: Object.freeze({ state: "NOT_DISPATCHED" as const, mutationIntentRef, reason }), state: admitted });
    const submitted = (dispatch: "CONFIRMED" | "UNCERTAIN", codeFormCleared: boolean, after: StructuredPageState) =>
      ({ report: Object.freeze({ state: "SUBMITTED" as const, mutationIntentRef, dispatch, codeFormCleared }), state: after });
    try { await this.repository.consumeLoginEmailConfirmation(loaded.claim.workRef, { workerId, artifactRef }); }
    catch { return notDispatched("CONSUME_REFUSED"); }
    if (page.url() !== codePageUrl) return notDispatched("PAGE_CHANGED");
    if (input.deadline() <= Date.now()) return notDispatched("CLAIM_DEADLINE");
    // Root3302: the code submit's reply is awaited exactly like the login's (passive watch armed before the click, the
    // bounded reply-aware settle ending LOGIN_REPLY_CLAIM_MARGIN_MS before the claim); a page without the event API keeps
    // the fixed settle. The watch only observes (nothing is sent, held or repeated) and is stopped on every path below.
    // Still exactly one click: a code form still shown at the decision read stays codeFormCleared false. Root3498 M3: when the
    // settle read still shows it, a bounded re-read window decides (two consecutive reads without it, or the one read after
    // a path change or a new document); otherwise codeFormCleared stays false.
    const reply = watchLoginReply(page, replyFieldNames);
    try {
      try {
        await clickMutationAction(page, admitted, submit, input.deadline());
      } catch (error) {
        // A preparation refusal is before either click path (not dispatched); anything else may have clicked.
        return error instanceof MutationActionPreparationError ? notDispatched("SUBMIT_AMBIGUOUS") : submitted("UNCERTAIN", false, admitted);
      }
      try {
        if (reply) await settleAfterLoginSubmit(page, reply, input.deadline());
        else await settleDom(page);
      } catch { return submitted("UNCERTAIN", false, admitted); }
      let first: StructuredPageState | null = null;
      for (let read = 0; read < 2; read += 1) {
        try {
          first = await this.observe(page, loaded, generation, "LOGGING_IN", session);
          break;
        } catch {
          // One bounded wait for a navigation the click started, then one more read; a second failure stays uncertain.
          const loadMs = Math.min(3_000, input.deadline() - Date.now());
          if (read > 0 || loadMs <= 0) break;
          await page.waitForLoadState("domcontentloaded", { timeout: loadMs }).catch(() => undefined);
        }
      }
      if (!first) return submitted("UNCERTAIN", false, admitted);
      // The settle read alone still decides when it already shows no form (unchanged); otherwise the bounded re-reads do.
      if (recognizeLoginEmailCodePage(first).kind === "NONE") return submitted("CONFIRMED", true, first);
      const reread = await this.rereadAfterLoginEmailConfirmation(page, () => this.observe(page, loaded, generation, "LOGGING_IN", session), input.deadline, first);
      return submitted("CONFIRMED", reread.cleared, reread.state);
    } finally {
      reply?.stop();
    }
  }

  /**
   * Root3498 M3: after the ONE confirmation click and its settle, when the first read still shows the code form, the page
   * is re-read about every LOGIN_EMAIL_CONFIRMATION_REREAD_INTERVAL_MS for at most min(LOGIN_EMAIL_CONFIRMATION_REREAD_MAX_MS,
   * claim left − LOGIN_EMAIL_CONFIRMATION_REREAD_CLAIM_MARGIN_MS). Reads and waits only: no click, fill, resend or navigation
   * of its own. It ends cleared after two consecutive reads without the code form, and at the first read after the path
   * changed or a new document loaded during the window (that read decides). A failed read (a document being replaced)
   * waits for that document inside the window and the next read decides. Returns the last successful read and whether
   * the form counts as cleared (false whenever the window ends otherwise); it never throws.
   */
  private async rereadAfterLoginEmailConfirmation(page: Page, read: () => Promise<StructuredPageState>, deadline: () => number,
    first: StructuredPageState): Promise<{ state: StructuredPageState; cleared: boolean }> {
    const windowMs = Math.min(LOGIN_EMAIL_CONFIRMATION_REREAD_MAX_MS, deadline() - Date.now() - LOGIN_EMAIL_CONFIRMATION_REREAD_CLAIM_MARGIN_MS);
    // `first` still shows the code form (the caller re-reads only then), so no window means not cleared.
    if (!(windowMs >= LOGIN_EMAIL_CONFIRMATION_REREAD_INTERVAL_MS)) return { state: first, cleared: false };
    const end = Date.now() + windowMs;
    // Bounded by count as well as by time, so a page whose waits return at once still reads a finite number of times.
    const maxReads = Math.floor(windowMs / LOGIN_EMAIL_CONFIRMATION_REREAD_INTERVAL_MS);
    const pathOf = () => { try { return new URL(page.url()).pathname; } catch { return null; } };
    const startPath = pathOf();
    // Passive: counts main-document loads during the window only; nothing is held, sent or recorded.
    const events = page as Partial<Pick<Page, "on" | "off">>;
    const listening = typeof events.on === "function" && typeof events.off === "function";
    let loads = 0;
    const onLoaded = () => { loads += 1; };
    if (listening) page.on("domcontentloaded", onLoaded);
    let after = first;
    // Root3498 review: on the same document, the form counts as cleared only after TWO consecutive reads without it, so a
    // form hidden for one sample by a re-render (an error message painting) is not taken as cleared. A failed read resets it.
    let withoutForm = 0;
    let cleared = false;
    try {
      for (let reads = 0; reads < maxReads; reads += 1) {
        const pauseMs = Math.min(LOGIN_EMAIL_CONFIRMATION_REREAD_INTERVAL_MS, end - Date.now());
        if (pauseMs <= 0) break;
        await page.waitForTimeout(pauseMs);
        let current: StructuredPageState;
        try {
          current = await read();
        } catch {
          withoutForm = 0;
          const loadMs = Math.min(3_000, end - Date.now());
          if (loadMs > 0) await page.waitForLoadState("domcontentloaded", { timeout: loadMs }).catch(() => undefined);
          continue;
        }
        after = current;
        const formGone = recognizeLoginEmailCodePage(after).kind === "NONE";
        withoutForm = formGone ? withoutForm + 1 : 0;
        // A path change or a new document still ends the window at once: that one read decides, as before.
        if (loads > 0 || pathOf() !== startPath) { cleared = formGone; break; }
        if (withoutForm >= 2) { cleared = true; break; }
      }
    } catch {
      // A wait that fails (a closed page) ends the window; the reads so far decide.
    } finally {
      if (listening) page.off("domcontentloaded", onLoaded);
    }
    return { state: after, cleared };
  }

  /**
   * Root3498 M4: the read after the LOGIN settle, repeated up to POST_LOGIN_READS times about POST_LOGIN_READ_INTERVAL_MS
   * apart while the claim leaves LOGIN_REPLY_CLAIM_MARGIN_MS. Reads and waits only. The first read is the one taken
   * before (its failure throws exactly as before). It ends early on a read with a blocker, a code page with a fillable
   * code input, or `stops` true (evidence the caller stops on), and once the page is stable: the same address and the same
   * execution-state hash on two consecutive reads.
   * Root3498 review: once the first read has succeeded nothing here throws. The first failure of a later wait, read or
   * `stops` gets ONE bounded load wait and ONE read; if that read fails too, or a later step fails again, the last
   * successful read is returned with evidenceSeen false, exactly the state the run used to continue from. The caller's
   * own checks after this (blockers, verification evidence, each discovery GET's challenge check) still read live.
   */
  private async readAfterLoginSettle(page: Page, read: () => Promise<StructuredPageState>, deadline: () => number,
    stops: () => Promise<boolean> = async () => false): Promise<{ state: StructuredPageState; evidenceSeen: boolean }> {
    let state = await read();
    let url = page.url();
    let previous: { url: string; hash: unknown } | null = null;
    let recovered = false;
    // The one recovery: a bounded wait for the document being replaced, then one read. null when spent or failed.
    const recover = async (): Promise<StructuredPageState | null> => {
      if (recovered) return null;
      recovered = true;
      const loadMs = Math.min(3_000, deadline() - Date.now() - LOGIN_REPLY_CLAIM_MARGIN_MS);
      if (!(loadMs > 0)) return null;
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: loadMs }).catch(() => undefined);
        return await read();
      } catch { return null; }
    };
    for (let reads = 1; ; ) {
      if (state.blockers.length > 0 || codePageWithFillableCodeInput(state)) return { state, evidenceSeen: false };
      let evidence: boolean;
      try {
        evidence = await stops();
      } catch {
        const next = await recover();
        if (!next) return { state, evidenceSeen: false };
        state = next; url = page.url(); previous = null;
        continue;
      }
      if (evidence) return { state, evidenceSeen: true };
      const hash = state.hashes?.executionStateHash;
      if (previous && typeof hash === "string" && previous.hash === hash && previous.url === url) return { state, evidenceSeen: false };
      previous = { url, hash };
      if (reads >= POST_LOGIN_READS || !(deadline() - Date.now() - LOGIN_REPLY_CLAIM_MARGIN_MS >= POST_LOGIN_READ_INTERVAL_MS)) return { state, evidenceSeen: false };
      reads += 1;
      try {
        await page.waitForTimeout(POST_LOGIN_READ_INTERVAL_MS);
        state = await read();
      } catch {
        const next = await recover();
        if (!next) return { state, evidenceSeen: false };
        state = next; previous = null;
      }
      url = page.url();
    }
  }

  private async register(loaded: LoadedClaim, workerId: string) {
    const durable = loaded.current.latestPageState as StructuredPageState | null;
    if (!durable || durable.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY") return stopped("REGISTRATION_PREFILL_READY_REQUIRED");
    const generation = Math.max(2, durable.session.contextGeneration + 1);
    // What the outer catch needs to know about this registration (a holder: written inside the page callback).
    const registration: { page: Page | null; admitting: boolean; admitted: { mutationIntentRef: string; credentialId: string; mailReservationRef: string | null; state: StructuredPageState } | null } = { page: null, admitting: false, admitted: null };
    try {
      return await this.withPage(loaded, generation, {}, async (page, context) => {
        registration.page = page;
        await this.goto(page, new URL(durable.site.location.path, loaded.intent.canonicalOrigin).href, loaded);
        let state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "REGISTERING", { mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN" }), { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } });
        // Bind and resolve every local registration prerequisite before an
        // external CAPTCHA task is dispatched.  The prefill capability
        // explicitly permits CAPTCHA as the only surface blocker, and the
        // durable reducer releases these resources when no submit occurs.
        // This keeps a deterministic resource/planning failure from
        // stranding an already accepted, billed CAPTCHA receipt on redelivery.
        const renewRegistrationResourceClaim = (this.repository as PlacementFulfillmentApiRepository & { renewRegistrationResourceClaim?: (workRef: string, input: { workerId: string }) => Promise<{ claimExpiresAt?: unknown }> }).renewRegistrationResourceClaim;
        if (typeof renewRegistrationResourceClaim === "function") {
          const renewed = await renewRegistrationResourceClaim.call(this.repository, loaded.claim.workRef, { workerId });
          if (typeof renewed?.claimExpiresAt === "string" && Number.isFinite(Date.parse(renewed.claimExpiresAt))) this.applyRenewedDeadline(loaded, renewed.claimExpiresAt);
        }
        const resources = await this.repository.bindRegistrationResources(loaded.claim.workRef, { workerId, pageState: state });
        const credential = await this.resolveCredential(resources.credential);
        let prepared: Awaited<ReturnType<FulfillmentLiveBrowserRuntime["prepareRegistrationForm"]>>;
        try {
          prepared = await this.prepareRegistrationForm(page, loaded, workerId, generation, state, credential);
        } catch (error) {
          // The page itself tried to send the form (or another request) after a label-operated check, and the fence
          // blocked it: a blocked form navigation leaves an error page. That is a deterministic stop, never a transient
          // retry; nothing left the browser.
          if (preSubmitFenceBlocked(page) > 0) return stopped("REGISTRATION_PRE_SUBMIT_REQUEST_BLOCKED", state);
          throw error;
        }
        if (prepared.kind === "STOPPED") return prepared.stop;
        state = prepared.state;
        if (preSubmitFenceBlocked(page) > 0) return stopped("REGISTRATION_PRE_SUBMIT_REQUEST_BLOCKED", state);
        const commitPlan = await this.plannedActions(loaded, workerId, state, "REGISTRATION");
        const commits = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT" && commitPlan.some((candidate) => candidate.actionId === action.actionId));
        if (commits.length !== 1) return stopped("REGISTRATION_SUBMIT_AMBIGUOUS", state);
        const preDispatchAuthStateRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: resources.credential.credentialId, contextGeneration: generation, storageState: await context.storageState() });
        registration.admitting = true;
        const admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: commits[0]!.actionId, pageState: state });
        registration.admitted = { mutationIntentRef: admission.mutationIntentRef, credentialId: resources.credential.credentialId, mailReservationRef: resources.mailReservationRef, state };
        let mutationPhase = "canonical_action";
        try {
          const mutationReceipt = await clickMutationAction(page, state, commits[0]!, Date.parse(loaded.claim.claimExpiresAt), true);
          mutationPhase = "dom_settlement";
          await settleDom(page);
          mutationPhase = "mark_submitted";
          await this.repository.markRegistrationSubmitted(loaded.claim.workRef, { workerId, credentialId: resources.credential.credentialId, mutationIntentRef: admission.mutationIntentRef });
          mutationPhase = "post_submit_evidence";
          const genericEvidence = await genericRegistrationCompletionEvidence(page, new URL(durable.site.location.path, loaded.intent.canonicalOrigin).href);
          const mailboxAvailable = Boolean(resources.mailReservationRef);
          const registrationRejected = genericEvidence.registrationRejected || mutationReceipt.responseSignal === "REJECTED";
          const verificationRequired = await verificationEvidencePresent(page) || genericEvidence.verificationRequired || mutationReceipt.responseSignal === "VERIFICATION_REQUIRED";
          const accountCreated = await currentAccountEvidence(page) || genericEvidence.accountCreated || mutationReceipt.responseSignal === "ACCEPTED";
          const silentMailboxVerificationCandidate = mutationReceipt.responseStatusClass === "2XX" && mailboxAvailable && !verificationRequired && !accountCreated && !registrationRejected;
          const outcome = classifyRegistrationPostSubmit({
            verificationRequired,
            mailboxAvailable,
            accountCreated,
            registrationRejected,
            silentMailboxVerificationCandidate,
          });
          mutationPhase = "post_submit_observation";
          const emailVerificationPending = outcome === "VERIFICATION";
          state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "REGISTERING", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: emailVerificationPending ? "PENDING" : "NOT_REQUIRED" }), { progress: { businessCheckpoint: emailVerificationPending ? "EMAIL_VERIFICATION_REQUIRED" : outcome === "ACCOUNT" ? "REGISTRATION_SUBMITTED" : "REGISTERING", registrationSubmitOutcome: outcome === "UNCERTAIN" ? "UNKNOWN" : outcome, materialTransition: outcome !== "UNCERTAIN" } });
          const authStateRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: resources.credential.credentialId, contextGeneration: generation, storageState: await context.storageState() });
          if (outcome === "UNCERTAIN" || outcome === "REJECTED") {
            const diagnosticRef = outcome === "REJECTED"
              ? `registration_submit:response_rejected:${mutationReceipt.responseStatusClass.toLowerCase()}`
              : `registration_submit:response_unknown:${mutationReceipt.responseStatusClass.toLowerCase()}`;
            return uncertain("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, resources.credential.credentialId, resources.mailReservationRef, null, authStateRef, diagnosticRef);
          }
          return {
            kind: "REGISTRATION_COMPLETED", pageState: state, credentialRef: resources.credential.credentialId,
            mailboxLeaseRef: resources.mailReservationRef, authStateRef, mutationIntentRef: admission.mutationIntentRef, verificationRequired: emailVerificationPending
          };
        } catch (error) {
          const authStateRef = await saveAuthStateSafely(this.authStates, context, { fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: resources.credential.credentialId, contextGeneration: generation }) ?? preDispatchAuthStateRef;
          const diagnosticRef = mutationFailureDiagnostic("REGISTRATION_SUBMIT", mutationPhase, error);
          // After a label-operated click the page may have acted on its own (the fence is released just before the
          // submit click), so "nothing was sent" cannot be proven: the outcome is UNCERTAIN, with the credential and
          // mailbox kept, never a NOT_STARTED that releases them. Resolution is manual (the diagnostic says why).
          if (labelOperatedClickPages.has(page)) {
            return uncertain("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, resources.credential.credentialId, resources.mailReservationRef, null, authStateRef, `label_checked:${diagnosticRef}`.slice(0, 160));
          }
          if (error instanceof MutationActionPreparationError || error instanceof CaptchaCanonicalActionError && error.dispatchState === "NOT_DISPATCHED") {
            return notStarted("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, diagnosticRef);
          }
          return uncertain("REGISTRATION_SUBMIT", state, admission.mutationIntentRef, resources.credential.credentialId, resources.mailReservationRef, null, authStateRef, diagnosticRef);
        }
      });
    } catch (error) {
      if (registration.page && labelOperatedClickPages.has(registration.page)) {
        // After a label-operated click and an admission, a failure (even one thrown after the page call returned, such as
        // a refused navigation) is UNCERTAIN on the admitted intent, never a stop that would leave that intent open.
        const admitted = registration.admitted;
        if (admitted) {
          return uncertain("REGISTRATION_SUBMIT", admitted.state, admitted.mutationIntentRef, admitted.credentialId, admitted.mailReservationRef, null, null, `label_checked:post_callback:${labelCheckedRegistrationFailureCode(error, "post_callback_failed")}`.slice(0, 160));
        }
        // The admission itself may have been committed (a reply lost in transit): crash recovery owns an active intent,
        // and without one the API refuses any further REGISTER claim. Transient, so that path is taken.
        if (registration.admitting) throw transient("REGISTRATION_ADMISSION_UNCERTAIN", error);
        // Before admission: the ordinary outcome (a POLICY or BUDGET stop keeps its disposition), except that a transient
        // one, which would retry and click the label again, is a non-retry stop.
        try {
          const outcome = runtimeStopped("REGISTRATION_RUNTIME", error);
          if ((outcome as { disposition?: string }).disposition !== "TRANSIENT") return outcome;
        } catch { /* transient: below */ }
        return stopped(`REGISTRATION_AFTER_LABEL_CHECK:${labelCheckedRegistrationFailureCode(error, "post_label_check_failed")}`.slice(0, 160));
      }
      return runtimeStopped("REGISTRATION_RUNTIME", error);
    }
  }

  private async prepareRegistrationForm(page: Page, loaded: LoadedClaim, workerId: string, generation: number, initial: StructuredPageState, credential: RegistrationCredentialValues) {
    let state = initial;
    const visited = new Set<string>();
    const session = { mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "PENDING" as const, emailVerification: "PENDING" as const };
    for (let step = 0; step < 12; step += 1) {
      // A captcha that appears after a label-operated check would be solved under the pre-submit fence, which aborts the
      // widget's own requests: a paid solve could be wasted. Stop instead.
      if (preSubmitFences.has(page) && state.blockers.some((blocker) => blocker.code === "CAPTCHA")) {
        return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_CAPTCHA_AFTER_LABEL_CHECK", state) };
      }
      const captcha = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "REGISTERING", session);
      if (captcha.kind === "STOPPED") return captcha;
      state = restateWorkerStructuredPageState(captcha.state, { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } });
      if (state.blockers.length) return { kind: "STOPPED" as const, stop: stopped(`REGISTRATION_BLOCKED:${state.blockers[0]!.code}`, state) };
      if (visited.has(state.hashes.semanticStateHash)) return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_FORM_NO_PROGRESS", state) };
      visited.add(state.hashes.semanticStateHash);
      const source = state;
      if (state.actions.some((action) => action.semanticFamily === "REGISTRATION_CLIENT_STEP")
        && !await retainRegistrationStepMutationGuard(page, Date.parse(loaded.claim.claimExpiresAt))) {
        return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_STEP_GUARD_UNAVAILABLE", state) };
      }
      const planned = await this.plannedActions(loaded, workerId, state, "REGISTRATION");
      for (const action of planned.filter((candidate) => candidate.tool === "FILL")) {
        const value = registrationActionValue(action, credential);
        if (value) await fillAction(page, state, action, value);
      }
      const selects = planned.filter((candidate) => candidate.tool === "SELECT_OPTION");
      if (new Set(selects.map((action) => action.controlId)).size !== selects.length) return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_OPTION_AMBIGUOUS", state) };
      for (const action of selects) await selectCurrentOption(page, state, action);
      for (const action of planned.filter((candidate) => candidate.tool === "CHECK")) {
        try {
          await checkAction(page, state, action);
        } catch (error) {
          // A styled checkbox that cannot be checked safely is a deterministic stop, never a retry of the same click.
          if (error instanceof Error && error.message.startsWith("CHECK_VIA_LABEL_")) {
            return { kind: "STOPPED" as const, stop: stopped(error.message === "CHECK_VIA_LABEL_NOT_CONFIRMED" ? "REGISTRATION_CHECK_NOT_CONFIRMED"
              : error.message === "CHECK_VIA_LABEL_REPEAT_REFUSED" ? "REGISTRATION_CHECK_VIA_LABEL_REPEAT_REFUSED" : "REGISTRATION_CHECK_VIA_LABEL_ABSTAINED", state) };
          }
          throw error;
        }
      }
      await settleCredentialPrefill(page);
      state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "REGISTERING", session), { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } });
      // A checkbox checked through its label must be re-observed as the same control, now checked.
      const labelChecked = planned.filter((candidate) => candidate.tool === "CHECK")
        .map((candidate) => source.controls.find((control) => control.controlId === candidate.controlId))
        .filter((control) => control?.capabilities?.includes("CHECK_VIA_LABEL"));
      if (labelChecked.some((control) => state.controls.find((current) => current.controlId === control!.controlId)?.completion !== "CHECKED")) {
        return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_CHECK_NOT_CONFIRMED", state) };
      }
      if (state.blockers.some((blocker) => blocker.code === "CAPTCHA")) continue;
      if (requiredCredentialValidationBlocked(state, "REGISTRATION")) {
        if (await repairInvalidCredentialPrefill(page, state, credential, "REGISTRATION")) {
          await settleCredentialPrefill(page, 2_000);
          state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "REGISTERING", session), { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } });
        }
        if (requiredCredentialValidationBlocked(state, "REGISTRATION")) {
          if (state.hashes.semanticStateHash !== source.hashes.semanticStateHash) continue;
          return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_PREFILL_VALIDATION_BLOCKED", state) };
        }
      }
      const capability = inspectCurrentRegistrationCapability(state);
      if (!capability.ready) return { kind: "STOPPED" as const, stop: stopped(capability.code, state) };
      if (capability.contract.commitMode !== "CLIENT_STEP") return { kind: "READY" as const, state };
      const action = state.actions.find((candidate) => candidate.actionId === capability.contract.submitActionId)!;
      // Client steps run behind a network mutation fence. A Next button that
      // actually POSTs must obtain a distinct supported mutation contract.
      const fence = preSubmitFences.get(page);
      if (fence) fence.runtimeNavigation = true;
      let stepped: boolean;
      try { stepped = await tryReadonlyExplorationClick(page, state, action, Date.parse(loaded.claim.claimExpiresAt)); } finally { if (fence) fence.runtimeNavigation = false; }
      if (!stepped) return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_STEP_REQUIRES_MUTATION_CONTRACT", state) };
      await settleDom(page);
      const observed = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "REGISTERING", session), { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } });
      await this.repository.recordSemanticTransition(loaded.claim.workRef, { workerId, fromState: state, actionId: action.actionId, toState: observed,
        outcome: observed.hashes.semanticStateHash === state.hashes.semanticStateHash ? "NO_PROGRESS" : "PROGRESS" });
      state = observed;
    }
    return { kind: "STOPPED" as const, stop: stopped("REGISTRATION_FORM_STEP_LIMIT", state) };
  }

  private async place(loaded: LoadedClaim, workerId: string) {
    const accountless = loaded.current.accountRoute === "ACCOUNTLESS" && loaded.current.accountState === "ACCOUNT_NOT_REQUIRED";
    const session = accountless ? null : await this.loadSession(loaded);
    if (!accountless && !session) return stopped("AUTH_SESSION_NOT_AVAILABLE_AFTER_ACCOUNT_PROOF");
    const preferred = exactHintUrl(loaded.execution.placementHint?.preferredEditUrl, loaded.intent.canonicalOrigin);
    const generation = accountless ? Math.max(2, Number(loaded.current.latestPageState?.session?.contextGeneration ?? 0) + 1) : session!.contextGeneration + 1;
    const placementSession = accountless
      ? { mode: "ANONYMOUS" as const, credentialPath: "NONE" as const, auth: "UNPROVEN" as const }
      : { mode: "AUTHENTICATED_READONLY" as const, credentialPath: "EXISTING_ACCOUNT" as const, auth: "CLEAN_LOGIN_VERIFIED" as const };
    try {
      return await this.withPage(loaded, generation, accountless ? {} : { storageState: session!.storageState }, async (page) => {
        await this.goto(page, placementStartUrl({
          preferredEditUrl: preferred,
          entryPath: loaded.execution.entryPath,
          canonicalOrigin: loaded.intent.canonicalOrigin,
        }), loaded);
        let state = await this.observe(page, loaded, generation, "PLACING", placementSession);
        const captcha = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "PLACING", placementSession);
        if (captcha.kind === "STOPPED") return captcha.stop;
        state = captcha.state;
        if (state.blockers.length) return stopped(`PLACEMENT_BLOCKED:${state.blockers[0]!.code}`, state);
        if (!placementSurfaceCandidate(state)) {
          const explored = await this.exploreSafeNavigation(page, loaded, workerId, state, {
            contextGeneration: generation,
            stage: "PLACING",
            session: placementSession,
            target: placementSurfaceCandidate,
          });
          if (explored.kind !== "FOUND") return explored.stop;
          state = explored.state;
        }
        let ownedJsCommit = false;
        if (!placementSurfaceReady(state)) {
          const prepared = await this.proveCurrentOwnedJsPlacementCommit(page, loaded, generation, state, placementSession);
          if (!prepared) return stopped("PLACEMENT_COMMIT_UNPROVEN", state);
          state = prepared;
          ownedJsCommit = true;
        }
        let publicUrl = discoverPublicUrl(state, loaded.intent.canonicalOrigin, loaded.execution.placementHint?.expectedPublicProfileUrl);
        const planned = await this.plannedActions(loaded, workerId, state, "PLACEMENT");
        // A checkbox operated through its label is supported for registration only, never checked during placement:
        // refused before anything on the page is filled or selected.
        if (planned.some((candidate) => candidate.tool === "CHECK" && state.controls.find((control) => control.controlId === candidate.controlId)?.capabilities?.includes("CHECK_VIA_LABEL"))) {
          return stopped("PLACEMENT_CHECK_VIA_LABEL_UNSUPPORTED", state);
        }
        const targetActions = planned.filter((action) => action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)));
        if (!targetActions.length || targetActions.length > 2 || new Set(targetActions.map((action) => action.valueRef)).size !== targetActions.length) return stopped("PLACEMENT_TARGET_ACTION_AMBIGUOUS", state);
        for (const action of planned.filter((candidate) => candidate.tool === "FILL")) {
          const value = action.valueRef === "WEBSITE" ? loaded.execution.targetLink.url
            : action.valueRef === "PLACEMENT_CONTENT" ? renderPlacementContent(loaded.execution.targetLink)
              : action.valueRef === "DISPLAY_NAME" || action.valueRef === "WEBSITE_TITLE" ? placementDisplayName(loaded.execution.targetLink) : null;
          if (value) await fillAction(page, state, action, value);
        }
        for (const action of planned.filter((candidate) => candidate.tool === "SELECT_OPTION")) await selectCurrentOption(page, state, action);
        for (const action of planned.filter((candidate) => candidate.tool === "CHECK")) await checkAction(page, state, action);
        state = ownedJsCommit
          ? await refreshProvenPlacementState(page, state, planned, loaded.execution.targetLink)
          : await this.observe(page, loaded, generation, "PLACING", placementSession);
        const afterFillChallenge = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "PLACING", placementSession);
        if (afterFillChallenge.kind === "STOPPED") return afterFillChallenge.stop;
        state = afterFillChallenge.state;
        if (state.blockers.length) return stopped(`PLACEMENT_BLOCKED:${state.blockers[0]!.code}`, state);
        const commits = state.actions.filter((action) => action.derivedIntent === "PLACEMENT_WRITE" && planned.some((candidate) => candidate.actionId === action.actionId));
        if (commits.length !== 1) return stopped("PLACEMENT_COMMIT_AMBIGUOUS", state);
        const editUrl = page.url();
        if (!accountless) await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: loaded.execution.credential.credentialId, contextGeneration: generation, storageState: session!.storageState });
        const admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: commits[0]!.actionId, pageState: state });
        try {
          const beforePublish = state;
          await clickMutationAction(page, state, commits[0]!, Date.parse(loaded.claim.claimExpiresAt));
          await settleDom(page);
          state = await this.observe(page, loaded, generation, "PLACING", placementSession);
          const articleUrl = targetActions.some((action) => action.valueRef === "PLACEMENT_CONTENT")
            ? discoverPublishedContentUrl(beforePublish, state, page.url(), loaded.intent.canonicalOrigin) : null;
          if (articleUrl) publicUrl = articleUrl;
          publicUrl ??= discoverPublicUrl(state, loaded.intent.canonicalOrigin, loaded.execution.placementHint?.expectedPublicProfileUrl);
          let persisted = false;
          if (articleUrl) {
            await this.goto(page, articleUrl, loaded);
            persisted = Boolean(await exactPublicLink(page, loaded.execution.targetLink.url));
          }
          if (!persisted) {
            await this.goto(page, editUrl, loaded);
            persisted = await exactWebsiteValuePresent(page, loaded.execution.targetLink.url, renderPlacementContent(loaded.execution.targetLink));
          }
          state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "PLACING", placementSession), { progress: { placementPersistence: persisted ? "PROVEN" : "UNCERTAIN", materialTransition: persisted } });
          publicUrl ??= discoverPublicUrl(state, loaded.intent.canonicalOrigin, loaded.execution.placementHint?.expectedPublicProfileUrl);
          if (!publicUrl) return uncertain("PLACEMENT_WRITE", state, admission.mutationIntentRef, loaded.execution.credential?.credentialId ?? null, null, null);
          return {
            kind: "PLACEMENT_COMPLETED", pageState: state, mutationIntentRef: admission.mutationIntentRef, publicUrl,
            persistence: persisted ? "PROVEN" : "UNCERTAIN", dispatch: "CONFIRMED"
          };
        } catch {
          return uncertain("PLACEMENT_WRITE", state, admission.mutationIntentRef, loaded.execution.credential?.credentialId ?? null, null, publicUrl);
        }
      });
    } catch (error) {
      return runtimeStopped("PLACEMENT_RUNTIME", error);
    }
  }

  private static readonly ACTIVATION_WAIT_NOT_STARTED = Symbol("activation-wait-not-started");

  private async waitForVerificationArtifact(loaded: LoadedClaim, workerId: string, activation = false) {
    const claimExpiresAt = Date.parse(loaded.claim.claimExpiresAt);
    const perPollCapMs = 90_000;
    const safetyMs = 30_000;
    // Item 11: an owner-authorized activation spends exactly one wait, whatever the configured poll count.
    const maxPolls = activation ? 1 : this.emailVerificationMaxPolls();
    let lastArtifact: any = { kind: "TIMEOUT" };
    for (let poll = 0; poll < maxPolls; poll += 1) {
      const remainingMs = Number.isFinite(claimExpiresAt) ? claimExpiresAt - Date.now() - safetyMs : perPollCapMs;
      if (remainingMs < 5_000) {
        return activation && poll === 0 ? FulfillmentLiveBrowserRuntime.ACTIVATION_WAIT_NOT_STARTED : lastArtifact;
      }
      const timeoutMs = Math.min(perPollCapMs, remainingMs);
      lastArtifact = await this.repository.waitForVerification(loaded.claim.workRef, { workerId, timeoutMs });
      if (lastArtifact?.kind !== "TIMEOUT" || terminalEmailVerificationMailboxDiagnostic(emailVerificationTimeoutDiagnostic(lastArtifact))) return lastArtifact;
    }
    return lastArtifact;
  }


  private emailVerificationMaxPolls() {
    const value = this.resourceDiagnosticConfig?.fulfillmentEmailVerificationMaxPolls;
    return Number.isInteger(value) && value! > 0 ? Math.min(value!, 20) : 1;
  }

  private async verifyEmail(loaded: LoadedClaim, workerId: string) {
    const prior = loaded.current.latestPageState as StructuredPageState | null;
    // Item 11 (RULINGS section 4): only the explicit activation selection verifies without a saved session; any other
    // value, or a contradicting marker, is the ordinary session-bound flow, which still requires its session.
    const activation = sessionlessActivationSelected(loaded);
    const session = activation ? null : await this.loadSession(loaded);
    if (!prior || (!activation && !session)) return stopped("EMAIL_VERIFICATION_SESSION_REQUIRED");
    let artifact: any;
    try { artifact = await this.waitForVerificationArtifact(loaded, workerId, activation); }
    catch (error) {
      // Item 11 (served): an activation's wait is never retried. A listed refusal is its own operator stop; anything
      // else (transport, 5xx, an unlisted answer) is the fixed mail-error stop, neither thrown nor transient.
      if (activation) return terminalActivationRefusalStop(error, "verification-artifact", prior) ?? activationOperatorStop("email-verification-activation:mail-error", prior);
      // A definite answer of the mail wait is a settled, final stop; anything else (transport, 5xx, a stale claim)
      // stays retryable as before. Only the explicit shared list counts, never a pattern.
      const refusal = emailVerificationRefusalStop(error, "verification-artifact", prior);
      if (refusal) return refusal;
      throw transient("EMAIL_VERIFICATION_MAIL", error);
    }
    if (artifact === FulfillmentLiveBrowserRuntime.ACTIVATION_WAIT_NOT_STARTED) {
      return activationOperatorStop("email-verification-activation:wait-not-started", prior);
    }
    if (artifact?.kind === "TIMEOUT") {
      const diagnosticRef = emailVerificationTimeoutDiagnostic(artifact);
      // W3 (additive): the answer's finite mail diagnostic, rebuilt from the allowlist, travels on the stop fact. The
      // decision and diagnosticRef still come from today's reason only; an answer without one stops exactly as before.
      const mailDiagnostic = timeoutAnswerMailDiagnostic(artifact);
      const carried = mailDiagnostic ? { mailDiagnostic } : {};
      // Item 11 (served): an activation's one wait that found nothing is an operator stop, never transient.
      if (activation) {
        return { ...activationOperatorStop(terminalEmailVerificationMailboxDiagnostic(diagnosticRef) ? diagnosticRef : "email-verification-activation:mail-timeout", prior), ...carried };
      }
      if (terminalEmailVerificationMailboxDiagnostic(diagnosticRef)) {
        return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef, pageState: prior, ...carried };
      }
      return { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef, pageState: prior, ...carried };
    }
    // Item 11 (served): activation takes a link only; a code would need a form on a page, which this mode never opens.
    if (activation && artifact?.kind !== "URL") return activationOperatorStop("email-verification-activation:otp-unsupported", prior);
    // D6: before any page action or fill, the artifact must be one this worker may act on: a well-formed link or
    // code, of a shape the run's route admits when the API states the admitted shapes.
    const shape = actionableEmailVerificationShape(artifact);
    if (!shape) return stopped("EMAIL_VERIFICATION_ARTIFACT_INVALID", prior);
    const admittedShapes = statedAdmittedShapes(artifact);
    if (admittedShapes === "INVALID") return stopped("EMAIL_VERIFICATION_ARTIFACT_INVALID", prior);
    if (admittedShapes && !admittedShapes.includes(shape)) {
      return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_shape_unsupported", pageState: prior };
    }
    const generation = session ? Math.max(session.contextGeneration + 1, prior.session.contextGeneration + 1) : prior.session.contextGeneration + 1;
    // The completion rule is main's, unchanged, for an activation too: the route the wait states decides it (Item 11).
    const observer = emailVerificationObserver(artifact, loaded);
    if (artifact.kind === "URL") {
      // Scope first: a link that is not https on the canonical origin, or carries credentials, never opens a browser.
      const verificationUrl = typeof artifact.url === "string" ? exactHintUrl(artifact.url, loaded.intent.canonicalOrigin) : null;
      if (!verificationUrl) return stopped("EMAIL_VERIFICATION_MAGIC_LINK_SCOPE_INVALID", prior);
      return this.verifyMagicLink(loaded, workerId, session, generation, artifact.artifactId, artifact.url, verificationUrl, observer, activation);
    }
    // Unreachable for an activation (a code stopped above); kept so the session-bound path never runs without one.
    if (!session) return stopped("EMAIL_VERIFICATION_SESSION_REQUIRED", prior);
    return this.verifyOtp(loaded, workerId, session, prior, generation, artifact.artifactId, artifact.otp, observer);
  }

  /** A KNOWN one-time code keeps the historical fill/admit/consume/click ordering (A4). Candidate OTP delegates to
   * its bounded pre-fill admission window below. Both routes retain their existing completion observer. */
  private async verifyOtp(loaded: LoadedClaim, workerId: string, session: FulfillmentAuthState, prior: StructuredPageState, generation: number, artifactId: string, code: string, observer: EmailVerificationObserver) {
    if (observer.route !== "KNOWN") return this.verifyCandidateOtp(loaded, workerId, session, prior, generation, artifactId, code, observer);
    const dispatch: { abandoned: boolean; settle: ((error: unknown) => unknown) | null } = { abandoned: false, settle: null };
    const credentialRef = loaded.execution.credential.credentialId;
    const mailboxLeaseRef = loaded.current.mailboxLeaseRef ?? null;
    const codeSession = { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "CODE_AVAILABLE" } as const;
    try {
      return await this.withPage(loaded, generation, { storageState: session.storageState, mainFrameGuard: "REQUIRED" }, async (page, context, pageControls) => {
        await this.goto(page, new URL(prior.site.location.path, loaded.intent.canonicalOrigin).href, loaded);
        let state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", codeSession), { progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } });
        const challenge = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "VERIFYING_EMAIL", codeSession);
        if (challenge.kind === "STOPPED") return challenge.stop;
        state = challenge.state;
        if (state.blockers.length) return stopped(`EMAIL_VERIFICATION_BLOCKED:${state.blockers[0]!.code}`, state);
        const codes = state.actions.filter((action) => action.tool === "FILL" && action.valueRef === "EMAIL_VERIFICATION_CODE");
        if (codes.length !== 1) return stopped("EMAIL_VERIFICATION_CODE_ACTION_AMBIGUOUS", state);
        // A fill failure is before admission (nothing admitted, consumed or submitted) and keeps today's classes; only
        // a message that can carry the code is replaced by a fixed one.
        try { await fillAction(page, state, codes[0]!, code); }
        catch (error) { throw emailVerificationCodeFillFailure(error); }
        state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", codeSession), { progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } });
        const afterCodeChallenge = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, generation, "VERIFYING_EMAIL", codeSession);
        if (afterCodeChallenge.kind === "STOPPED") return afterCodeChallenge.stop;
        state = afterCodeChallenge.state;
        if (state.blockers.length) return stopped(`EMAIL_VERIFICATION_BLOCKED:${state.blockers[0]!.code}`, state);
        const commits = state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
        if (commits.length !== 1) return stopped("EMAIL_VERIFICATION_SUBMIT_AMBIGUOUS", state);
        const pageRefusal = pageControls.blockedNavigation();
        if (pageRefusal) throw pageRefusal;
        const beforeSignals = await emailVerificationSignals(page);
        const codePageUrl = page.url();
        // Kept in memory for C1 (the cookie comparison after the submit); it is the state this save already stores.
        const preDispatchStorageState = await context.storageState();
        const preDispatchAuthStateRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contextGeneration: generation, storageState: preDispatchStorageState });
        const admitted = state;
        const request: FulfillmentMutationAdmitRequest = { workerId, selectedActionId: commits[0]!.actionId, pageState: admitted, verificationArtifactRef: artifactId, verificationValue: code };
        let admission: Awaited<ReturnType<PlacementFulfillmentApiRepository["admit"]>>;
        try { admission = await this.repository.admit(loaded.claim.workRef, request); }
        catch (error) {
          const refusal = emailVerificationRefusalStop(error, "admit", admitted);
          if (refusal) return refusal;
          throw error;
        }
        const notDispatched = (diagnosticRef: string) => notStartedEmailVerification(admitted, admission.mutationIntentRef, diagnosticRef);
        const unresolved = (diagnosticRef: string) => uncertain("EMAIL_VERIFICATION_SUBMIT", admitted, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, preDispatchAuthStateRef, diagnosticRef);
        const settled = <T>(fact: T) => { dispatch.settle = () => fact; return fact; };
        dispatch.settle = () => notDispatched("email-verification-dispatch:not_started");
        if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
        try {
          await this.repository.consumeVerification(loaded.claim.workRef, { workerId, artifactId });
        } catch (error) {
          return settled(notDispatched(emailVerificationConsumeDiagnostic(error)));
        }
        dispatch.settle = (error) => unresolved(emailVerificationDispatchDiagnostic(error, "email_verification:code_submit_failed"));
        if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
        const refusalsBeforeSubmit = liveMainFrameGuard(page)?.refusals ?? 0;
        // The watcher's listener is removed on every exit from here on (REG-W5-R0-03).
        const navigations = watchMainFrameNavigationUrls(page);
        try {
          try {
            await clickMutationAction(page, admitted, commits[0]!, Date.parse(loaded.claim.claimExpiresAt));
            await settleDom(page);
          } catch (error) {
            return settled(unresolved(emailVerificationDispatchDiagnostic(error, "email_verification:code_submit_failed")));
          }
          try {
            const guard = liveMainFrameGuard(page);
            if (!guard) return settled(unresolved("email_verification:navigation_guard_failed"));
            if (pageControls.blockedNavigation() || guard.refusals > refusalsBeforeSubmit) return settled(unresolved("email_verification:navigation_refused"));
            const afterSignals = await emailVerificationSignals(page);
            const sessionChanged = observer.route === "KNOWN" ? null : canonicalOriginCookiesChanged(preDispatchStorageState, await context.storageState(), loaded.intent.canonicalOrigin);
            const effect = emailVerificationOutcome(observer, beforeSignals, afterSignals, [codePageUrl, ...navigations.urls, page.url()], sessionChanged);
            navigations.stop();
            const resultState = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: effect.verified ? "VERIFIED" : "PENDING" }), { progress: { businessCheckpoint: effect.verified ? "EMAIL_VERIFIED" : "EMAIL_VERIFICATION_REQUIRED", materialTransition: effect.verified } });
            const resultingAuthRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contextGeneration: generation, storageState: await context.storageState() });
            if (!effect.verified) return settled(uncertain("EMAIL_VERIFICATION_SUBMIT", resultState, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, resultingAuthRef, effect.diagnosticRef));
            return { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: resultState, mutationIntentRef: admission.mutationIntentRef, artifactRef: artifactId };
          } catch {
            return settled(unresolved("email_verification:result_observation_failed"));
          }
        } finally {
          navigations.stop();
        }
      });
    } catch (error) {
      dispatch.abandoned = true;
      if (dispatch.settle) return dispatch.settle(error);
      return runtimeStopped("EMAIL_VERIFICATION_RUNTIME", error);
    }
  }

  /** P8: a separate candidate path keeps KNOWN's historical ordering exactly as it was. The request window is
   * always present before author code; admission and single-use consume precede the first possible code exposure. */
  private async verifyCandidateOtp(loaded: LoadedClaim, workerId: string, session: FulfillmentAuthState, prior: StructuredPageState, generation: number, artifactId: string, code: string, observer: EmailVerificationObserver) {
    let codePageUrl: string;
    try {
      const target = new URL(prior.site.location.path, loaded.intent.canonicalOrigin);
      if (target.protocol !== "https:" || target.origin !== loaded.intent.canonicalOrigin || target.username || target.password
        || otpValuePresent(target.href, code) || otpStorageStatePresent(session.storageState, code)) return stopped("EMAIL_VERIFICATION_OTP_PRELOAD_UNSAFE");
      codePageUrl = target.href;
    } catch { return stopped("EMAIL_VERIFICATION_OTP_PRELOAD_UNSAFE"); }
    const dispatch: { abandoned: boolean; settle: ((error: unknown) => unknown) | null } = { abandoned: false, settle: null };
    const credentialRef = loaded.execution.credential.credentialId;
    const mailboxLeaseRef = loaded.current.mailboxLeaseRef ?? null;
    const deadline = Date.parse(loaded.claim.claimExpiresAt);
    try {
      return await this.withPage(loaded, generation, { storageState: session.storageState, mainFrameGuard: "REQUIRED", serviceWorkers: "block" }, async (page, context, pageControls) => {
        const window = await this.prepareCandidateOtpWindow(page, context, loaded.intent.canonicalOrigin, deadline, code);
        const navigations = watchMainFrameNavigationUrls(page);
        try {
          await this.goto(page, codePageUrl, loaded);
          const state = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "CODE_AVAILABLE" }), { progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } });
          // Never return a code-bearing observation, including a short (4/5-digit) code that generic name sanitation
          // does not strip. No CAPTCHA solver or follow-up code/mail attempt is entered on this candidate path.
          if (otpValuePresent(state, code) || otpValuePresent(page.url(), code)) return stopped("EMAIL_VERIFICATION_CODE_PAGE_UNSAFE");
          if (state.blockers.length) return stopped(`EMAIL_VERIFICATION_BLOCKED:${state.blockers[0]!.code}`, state);
          const codes = state.actions.filter(action => action.tool === "FILL" && action.valueRef === "EMAIL_VERIFICATION_CODE");
          const commits = state.actions.filter(action => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
          if (codes.length !== 1 || commits.length !== 1) return stopped("EMAIL_VERIFICATION_CODE_ACTION_AMBIGUOUS", state);
          const codeControl = state.controls.find(control => control.controlId === codes[0]!.controlId);
          const submitControl = state.controls.find(control => control.controlId === commits[0]!.controlId);
          const surfaces = state.surfaces.filter(surface => surface.surfaceId === submitControl?.surfaceId);
          if (!codeControl || codeControl.surfaceId !== submitControl?.surfaceId || surfaces.length !== 1) return stopped("EMAIL_VERIFICATION_CODE_FORM_UNSUPPORTED", state);
          const surface = surfaces[0]!;
          const target = new URL(surface.actionPath, loaded.intent.canonicalOrigin);
          if (surface.method !== "POST" || surface.commit.kind !== "NATIVE_FORM" || surface.commit.method !== "POST"
            || target.protocol !== "https:" || target.origin !== loaded.intent.canonicalOrigin || target.username || target.password || target.search || target.hash
            || target.pathname !== surface.actionPath) return stopped("EMAIL_VERIFICATION_CODE_FORM_UNSUPPORTED", state);
          const binding = { url: target.href, method: "POST" as const };
          const codeLocator = locatorForAction(page, state, codes[0]!);
          const commitLocator = locatorForAction(page, state, commits[0]!);
          if (!await isObservedControl(codeLocator, state, codes[0]!.controlId) || !await isObservedControl(commitLocator, state, commits[0]!.controlId)
            || !await window.prepare(codeLocator, commitLocator, code, binding)) return stopped("EMAIL_VERIFICATION_CODE_FORM_UNSUPPORTED", state);
          if (pageControls.blockedNavigation()) return stopped("EMAIL_VERIFICATION_CODE_FORM_UNSUPPORTED", state);
          const beforeSignals = await emailVerificationSignals(page);
          const beforeUrl = page.url();
          const beforeStorage = await context.storageState();
          if (otpStorageStatePresent(beforeStorage, code)) return stopped("EMAIL_VERIFICATION_CODE_STORAGE_UNSAFE", state);
          const preAuthRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contextGeneration: generation, storageState: beforeStorage });
          let admission: Awaited<ReturnType<PlacementFulfillmentApiRepository["admit"]>>;
          try { admission = await this.repository.admit(loaded.claim.workRef, { workerId, selectedActionId: commits[0]!.actionId, pageState: state, verificationArtifactRef: artifactId, verificationValue: code }); }
          catch (error) {
            const refusal = emailVerificationRefusalStop(error, "admit", state);
            if (refusal) return refusal;
            throw new Error("EMAIL_VERIFICATION_OTP_ADMISSION_FAILED");
          }
          const unresolved = (diagnosticRef: string) => uncertain("EMAIL_VERIFICATION_SUBMIT", state, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, preAuthRef, diagnosticRef);
          const settled = <T>(fact: T) => { dispatch.settle = () => fact; return fact; };
          dispatch.settle = () => notStartedEmailVerification(state, admission.mutationIntentRef, "email-verification-dispatch:not_started");
          if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
          try { await this.repository.consumeVerification(loaded.claim.workRef, { workerId, artifactId }); }
          catch (error) { return settled(notStartedEmailVerification(state, admission.mutationIntentRef, emailVerificationConsumeDiagnostic(error))); }
          // From before the FIRST FILL onward any failure is uncertain, even if no request has yet been observed.
          dispatch.settle = () => unresolved("email_verification:code_submit_failed");
          if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
          const refusalsBefore = liveMainFrameGuard(page)?.refusals ?? 0;
          await window.dispatch();
          await settleVerificationLanding(page, deadline);
          const guard = liveMainFrameGuard(page);
          if (!guard || pageControls.blockedNavigation() || guard.refusals > refusalsBefore || !await window.clean()) return settled(unresolved("email_verification:otp_dispatch_refused"));
          const afterSignals = await emailVerificationSignals(page);
          const effect = emailVerificationOutcome(observer, beforeSignals, afterSignals, [beforeUrl, ...navigations.urls, page.url()], canonicalOriginCookiesChanged(beforeStorage, await context.storageState(), loaded.intent.canonicalOrigin));
          // Post-fill cookies/localStorage are never persisted on OTP. A fresh CLEAN_LOGIN proves the subsequent
          // session. The pre-fill state remains available for uncertain reconciliation, which performs no navigation.
          window.seal();
          const result = restateWorkerStructuredPageState(redactWorkerMagicLinkLocation(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: effect.verified ? "VERIFIED" : "PENDING" })), { progress: { businessCheckpoint: effect.verified ? "EMAIL_VERIFIED" : "EMAIL_VERIFICATION_REQUIRED", materialTransition: effect.verified } });
          if (otpValuePresent(result, code)) return settled(unresolved("email_verification:otp_result_unsafe"));
          if (!await window.clean()) return settled(unresolved("email_verification:otp_dispatch_refused"));
          if (!effect.verified) return settled(uncertain("EMAIL_VERIFICATION_SUBMIT", result, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, preAuthRef, effect.diagnosticRef));
          return settled({ kind: "EMAIL_VERIFICATION_COMPLETED", pageState: result, mutationIntentRef: admission.mutationIntentRef, artifactRef: artifactId });
        } finally { navigations.stop(); window.dispose(); }
      });
    } catch {
      dispatch.abandoned = true;
      if (dispatch.settle) return dispatch.settle(null);
      return stopped("EMAIL_VERIFICATION_OTP_RUNTIME_UNSAFE");
    }
  }

  private prepareCandidateOtpWindow(page: Page, context: any, origin: string, deadlineAt: number, code: string) {
    return createCandidateOtpWindow(page, context, origin, deadlineAt, code);
  }

  /**
   * The mailbox magic link (design section 4.5; LEAD DECISIONS D13, D15):
   * 1. re-observe a fresh anchor at the site root, never the registration or verification page the run saw before
   *    the mail wait (a GET of that page can resend and so invalidate the token), and stop on any anchor blocker;
   * 2. bind the synthesized action to that fresh observation (current capturedAt and observationId, so admission's
   *    60 s evidence rule holds however long the mail took) and to the issued artifact's identity;
   * 3. admit it with the artifact ref and the value exactly as issued; the value crosses only that request body;
   * 4. consume, then navigate the link: the chain must start at the admitted link (WHATWG href without fragment),
   *    the final response must be 2xx, and the effect is proven only by the route's completion rule on the page the
   *    GET reached: KNOWN keeps the before/after completion statement; CANDIDATE (and any route not stated as exactly
   *    KNOWN) needs the account-bound observer (wave 5b, LEAD DECISIONS section 14 and 14.1).
   * The result observation is stored at the redacted location. Nothing here puts the link or the identity into a
   * diagnostic.
   */
  /** `activation` is exactly the owner-authorized session-less activation (Item 11), selected explicitly by the caller
   * and always paired with a null `session`: a fresh context with empty storage, otherwise the identical path (root
   * anchor, guard, preflight, admission, consume, one GET, main's completion rule); its activation refusals are settled
   * by name. */
  private async verifyMagicLink(loaded: LoadedClaim, workerId: string, session: FulfillmentAuthState | null, generation: number, artifactId: string, issuedValue: string, verificationUrl: string, observer: EmailVerificationObserver, activation: boolean) {
    // Q12: the explicit flag and the session must agree (activation iff no session); anything else stops fail closed
    // before a page is opened, so neither mode can run with the other's context.
    if (activation !== (session === null)) return stopped("EMAIL_VERIFICATION_SESSION_REQUIRED", loaded.current.latestPageState as StructuredPageState);
    // LEAD DECISIONS D8: once admission succeeded, every exit settles the intent, so it never stays PREPARED. Until a
    // consume succeeds nothing was navigated (MUTATION_DISPATCH_NOT_STARTED); after it, every exit is
    // MUTATION_DISPATCH_UNCERTAIN with a fixed diagnostic, including a guard or page-route refusal that withPage would
    // otherwise rethrow as a policy stop, a lost browser and the claim deadline. `abandoned` stops a run that outlives
    // its settled outcome (deadline) before it consumes or navigates anything.
    const dispatch: { abandoned: boolean; settle: ((error: unknown) => unknown) | null } = { abandoned: false, settle: null };
    const credentialRef = loaded.execution.credential.credentialId;
    const mailboxLeaseRef = loaded.current.mailboxLeaseRef ?? null;
    // Q12 (activation only): set immediately before the admit call, so the outer catch can tell a failure that happened
    // before admission (nothing admitted or consumed; the single wait is spent) from one of the admit call itself.
    let admitStarted = false;
    try {
      return await this.withPage(loaded, generation, session ? { storageState: session.storageState, mainFrameGuard: "REQUIRED" } : { mainFrameGuard: "REQUIRED" }, async (page, context, pageControls) => {
        await this.goto(page, new URL(MAGIC_LINK_ANCHOR_PATH, loaded.intent.canonicalOrigin).href, loaded);
        const anchorState = restateWorkerStructuredPageState(
          await this.observe(page, loaded, generation, "VERIFYING_EMAIL", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "LINK_AVAILABLE" }),
          { progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } },
        );
        if (anchorState.blockers.length) return stopped(`EMAIL_VERIFICATION_BLOCKED:${anchorState.blockers[0]!.code}`, anchorState);
        const state = bindWorkerMagicLinkVerificationAction(anchorState, artifactId, verificationUrl);
        const action = state.actions.find((candidate) => candidate.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")!;
        const beforeSignals = await emailVerificationSignals(page);
        // Everything that can refuse the link without dispatching it does so before admission: a navigation the
        // anchor page attempted, and preflight (robots, DNS) for the link itself.
        const anchorRefusal = pageControls.blockedNavigation();
        if (anchorRefusal) throw anchorRefusal;
        await this.preflight.assertAllowed(verificationUrl, Date.parse(loaded.claim.claimExpiresAt));
        // Kept in memory for C1 (the cookie comparison after the landing); it is the state this save already stores.
        const preDispatchStorageState = await context.storageState();
        const preDispatchAuthStateRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contextGeneration: generation, storageState: preDispatchStorageState });
        const request: FulfillmentMutationAdmitRequest = { workerId, selectedActionId: action.actionId, pageState: state, verificationArtifactRef: artifactId, verificationValue: issuedValue };
        let admission: Awaited<ReturnType<PlacementFulfillmentApiRepository["admit"]>>;
        if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
        admitStarted = true;
        try { admission = await this.repository.admit(loaded.claim.workRef, request); }
        catch (error) {
          // Item 11: an activation's listed admission refusal is a final operator stop (nothing admitted or consumed).
          // Q12: so is any other DEFINITE refusal of an activation's admission; an uncertain one still throws below.
          const refusal = activation
            ? terminalActivationRefusalStop(error, "admit", anchorState) ?? definiteActivationAdmitRefusalStop(error, anchorState)
            : emailVerificationRefusalStop(error, "admit", anchorState);
          if (refusal) return refusal;
          throw error;
        }
        const notDispatched = (diagnosticRef: string) => notStartedEmailVerification(state, admission.mutationIntentRef, diagnosticRef);
        const unresolved = (diagnosticRef: string) => uncertain("EMAIL_VERIFICATION_SUBMIT", state, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, preDispatchAuthStateRef, diagnosticRef);
        const settled = <T>(fact: T) => { dispatch.settle = () => fact; return fact; };
        dispatch.settle = () => notDispatched("email-verification-dispatch:not_started");
        if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
        try {
          await this.repository.consumeVerification(loaded.claim.workRef, { workerId, artifactId });
        } catch (error) {
          return settled(notDispatched(emailVerificationConsumeDiagnostic(error, activation)));
        }
        dispatch.settle = (error) => unresolved(emailVerificationDispatchDiagnostic(error));
        if (dispatch.abandoned) throw new Error("EMAIL_VERIFICATION_ABANDONED");
        let response: Response | null;
        const refusalsBeforeNavigation = liveMainFrameGuard(page)?.refusals ?? 0;
        // The watcher's listener is removed on every exit from here on (REG-W5-R0-03).
        const navigations = watchMainFrameNavigationUrls(page);
        try {
          try {
            response = await runCaptchaPostSolveCanonicalAction(page, {
              kind: "MUTATION", expectedUrl: verificationUrl, expectedMethod: "GET", navigationRequired: true,
              deadlineAt: Date.parse(loaded.claim.claimExpiresAt),
            }, () => this.gotoVerificationLink(page, verificationUrl, loaded));
          } catch (error) {
            // Playwright can report a navigation interrupted by a refused one (a meta refresh or script that leaves the
            // origin) before the guard or page route has recorded that refusal: give it a moment, so the fixed
            // diagnostic names the refusal. The outcome is uncertain either way.
            const recorded = await recordedNavigationRefusal(page, pageControls, refusalsBeforeNavigation);
            return settled(unresolved(recorded ?? emailVerificationDispatchDiagnostic(error)));
          }
          if (!navigationBoundToVerificationUrl(response, verificationUrl, page.url(), loaded.intent.canonicalOrigin)) return settled(unresolved("email_verification:navigation_unbound"));
          // Dispatched, so the effect may exist; but a failure status is not its proof, whatever the page says.
          if (!verificationFinalResponseAcceptable(response)) return settled(unresolved("email_verification:final_status_not_ok"));
          try {
            // Let the landing page finish loading, so a script or meta refresh that leaves the origin right after a
            // same-origin verify is refused (by the guard or the page route) before the result is read.
            const refusalsAfterNavigation = liveMainFrameGuard(page)?.refusals ?? 0;
            await settleVerificationLanding(page, Date.parse(loaded.claim.claimExpiresAt));
            const guard = liveMainFrameGuard(page);
            if (!guard) return settled(unresolved("email_verification:navigation_guard_failed"));
            if (pageControls.blockedNavigation() || guard.refusals > refusalsAfterNavigation) return settled(unresolved("email_verification:navigation_refused"));
            const afterSignals = await emailVerificationSignals(page);
            const sessionChanged = observer.route === "KNOWN" ? null : canonicalOriginCookiesChanged(preDispatchStorageState, await context.storageState(), loaded.intent.canonicalOrigin);
            const effect = emailVerificationOutcome(observer, beforeSignals, afterSignals, verificationNavigatedUrls([issuedValue, verificationUrl], response, page.url(), navigations.urls), sessionChanged);
            navigations.stop();
            const resultState = restateWorkerStructuredPageState(
              redactWorkerMagicLinkLocation(await this.observe(page, loaded, generation, "VERIFYING_EMAIL", { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: effect.verified ? "VERIFIED" : "PENDING" })),
              { progress: { businessCheckpoint: effect.verified ? "EMAIL_VERIFIED" : "EMAIL_VERIFICATION_REQUIRED", materialTransition: effect.verified } },
            );
            const resultingAuthRef = await this.authStates.save({ fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef, contextGeneration: generation, storageState: await context.storageState() });
            if (!effect.verified) return settled(uncertain("EMAIL_VERIFICATION_SUBMIT", resultState, admission.mutationIntentRef, credentialRef, mailboxLeaseRef, null, resultingAuthRef, effect.diagnosticRef));
            return { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: resultState, mutationIntentRef: admission.mutationIntentRef, artifactRef: artifactId };
          } catch {
            return settled(unresolved("email_verification:result_observation_failed"));
          }
        } finally {
          navigations.stop();
        }
      });
    } catch (error) {
      dispatch.abandoned = true;
      if (dispatch.settle) return dispatch.settle(error);
      // Q12 (activation only): a failure before the admit call admitted and consumed nothing, and a retry could never
      // succeed (the single wait is spent): a truthful operator stop instead of a throw. Main's path otherwise.
      if (activation && !admitStarted) return activationPreAdmissionStop(error, loaded.current.latestPageState as StructuredPageState);
      return runtimeStopped("EMAIL_VERIFICATION_RUNTIME", error);
    }
  }

  private async verifyPublic(loaded: LoadedClaim, workerId: string) {
    const publicUrl = exactHintUrl(loaded.current.candidatePublicUrl, loaded.intent.canonicalOrigin);
    if (!publicUrl) return stopped("PUBLIC_URL_NOT_BOUND");
    const generation = Math.max(4, Number(loaded.current.latestPageState?.session?.contextGeneration ?? 0) + 1);
    try {
      const renewed = await this.repository.renewPublicVerification(loaded.claim.workRef, { workerId });
      this.applyRenewedDeadline(loaded, renewed?.claimExpiresAt);
      return await this.withPage(loaded, generation, {}, async (page, context) => {
        const anonymous = await initialAnonymousContextEvidence(page, context);
        const response = await this.goto(page, publicUrl, loaded);
        const observedLink = await exactPublicLink(page, loaded.execution.targetLink.url);
        if (!observedLink) return { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-link-not-observed" };
        const robotsIndexable = await pageIndexable(page, response);
        const fact = await this.repository.verify(loaded.claim.workRef, {
          workerId,
          verification: {
            siteId: loaded.intent.siteId, canonicalOrigin: loaded.intent.canonicalOrigin, publicUrl,
            targetUrl: loaded.execution.targetLink.url, observedHref: observedLink.href,
            observedRel: observedLink.rel,
            expectedAnchor: expectedPublicAnchor(loaded.execution.targetLink),
            observedAnchor: observedLink.anchor,
            httpStatus: response?.status() ?? 0, robotsIndexable,
            context: { mode: "ANONYMOUS", generation, initialCookieCount: anonymous.cookieCount, initialStorageEntryCount: anonymous.storageEntryCount, authStateLoaded: false }, checkedAt: new Date().toISOString()
          }
        });
        if (loaded.execution.executorKind !== "TYPED_API" && typeof loaded.execution.authStateRef === "string") {
          await this.authStates.remove(loaded.execution.authStateRef).catch(() => undefined);
        }
        return fact;
      });
    } catch (error) {
      if (error instanceof PlacementFulfillmentApiError && error.failureClass === "DETERMINISTIC") {
        return {
          kind: "WORK_STOPPED",
          disposition: "INDETERMINATE",
          next: "OPERATOR",
          diagnosticRef: safeCode(error),
        };
      }
      return { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: `public-runtime:${safeCode(error)}` };
    }
  }

  private async reconcile(loaded: LoadedClaim, workerId: string) {
    const operation = loaded.current.pendingReconciliation;
    if (operation === "PUBLIC_VERIFICATION") {
      const verification = await this.verifyPublic(loaded, workerId);
      if (verification.kind === "PUBLIC_VERIFICATION_TRANSIENT") throw new FulfillmentRuntimeTransientError(verification.diagnosticRef);
      return verification;
    }
    const prior = loaded.current.latestPageState as StructuredPageState | null;
    if (!operation || !prior) return stopped("RECONCILIATION_CONTEXT_REQUIRED");
    // A page read cannot prove an e-mail verification, and re-requesting a link or its landing page could repeat or
    // reveal it: reconciliation of EMAIL_VERIFICATION_SUBMIT never navigates and is always INDETERMINATE (design 4.5
    // item 8; the API also downgrades any EFFECT_EXISTS for it).
    if (operation === "EMAIL_VERIFICATION_SUBMIT") {
      return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: null };
    }
    const session = await this.loadSession(loaded);
    if (operation !== "PLACEMENT_WRITE") {
      const targetPath = operation === "LOGIN_SUBMIT" ? loaded.execution.entryPath : prior.site.location.path;
      // Neither synthetic magic-link path is a page any site serves; it is never a navigation target.
      if (targetPath === MAILBOX_MAGIC_LINK_NAVIGATION_PATH || targetPath === MAILBOX_MAGIC_LINK_RESULT_PATH) {
        return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: null };
      }
      if (!session) return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: null };
      const generation = Math.max(session.contextGeneration + 1, prior.session.contextGeneration + 1);
      try {
        return await this.withPage(loaded, generation, { storageState: session.storageState }, async (page) => {
          const target = operation === "LOGIN_SUBMIT"
            ? new URL(loaded.execution.entryPath, loaded.intent.canonicalOrigin).href
            : new URL(prior.site.location.path, loaded.intent.canonicalOrigin).href;
          await this.goto(page, target, loaded);
          const genericEvidence = operation === "REGISTRATION_SUBMIT"
            ? await genericRegistrationCompletionEvidence(page, new URL(prior.site.location.path, loaded.intent.canonicalOrigin).href)
            : { accountCreated: false, verificationRequired: false };
          const account = await currentAccountEvidence(page) || genericEvidence.accountCreated;
          const verification = await verificationEvidencePresent(page) || genericEvidence.verificationRequired;
          const stage = operation === "LOGIN_SUBMIT" ? "LOGGING_IN" as const : "REGISTERING" as const;
          const pageState = restateWorkerStructuredPageState(await this.observe(page, loaded, generation, stage, {
            mode: account ? "AUTHENTICATED_READONLY" : "CREDENTIAL_BOUND", credentialPath: prior.session.credentialPath,
            auth: account ? "CLEAN_LOGIN_VERIFIED" : "UNPROVEN", emailVerification: verification ? "PENDING" : "NOT_REQUIRED",
          }), operation === "REGISTRATION_SUBMIT" ? { progress: {
            businessCheckpoint: verification ? "EMAIL_VERIFICATION_REQUIRED" : account ? "REGISTRATION_SUBMITTED" : "REGISTERING",
            registrationSubmitOutcome: verification ? "VERIFICATION" : account ? "ACCOUNT" : "UNKNOWN", materialTransition: verification || account,
          } } : {});
          const effectExists = operation === "LOGIN_SUBMIT" ? account
            : verification && Boolean(loaded.current.mailboxLeaseRef) || account;
          const effectAbsent = operation === "LOGIN_SUBMIT" ? loginSubmitEffectAbsent(pageState)
            : prior.progress.registrationSubmitOutcome === "REJECTED";
          return { kind: "RECONCILIATION_COMPLETED", operation, outcome: effectExists ? "EFFECT_EXISTS" : effectAbsent ? "EFFECT_ABSENT" : "INDETERMINATE", pageState, publicUrl: null };
        });
      } catch (error) {
        throw transient(`RECONCILIATION_${operation}`, error);
      }
    }
    const preferred = exactHintUrl(loaded.execution.placementHint?.preferredEditUrl, loaded.intent.canonicalOrigin)
      ?? exactHintUrl(`${loaded.intent.canonicalOrigin}${prior.site.location.path}`, loaded.intent.canonicalOrigin);
    let publicUrl = exactHintUrl(loaded.current.candidatePublicUrl, loaded.intent.canonicalOrigin);
    const accountless = loaded.current.accountRoute === "ACCOUNTLESS" && loaded.execution.accountRouteKind === "ACCOUNTLESS";
    if ((!session && !accountless) || !preferred) {
      return { kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl };
    }
    const generation = accountless ? prior.session.contextGeneration + 1 : Math.max(session!.contextGeneration + 1, prior.session.contextGeneration + 1);
    const placementSession = accountless
      ? { mode: "ANONYMOUS" as const, credentialPath: "NONE" as const, auth: "UNPROVEN" as const }
      : { mode: "AUTHENTICATED_READONLY" as const, credentialPath: prior.session.credentialPath, auth: "CLEAN_LOGIN_VERIFIED" as const };
    try {
      return await this.withPage(loaded, generation, accountless ? {} : { storageState: session!.storageState }, async (page) => {
        await this.goto(page, preferred, loaded);
        let persisted = await exactWebsiteValuePresent(page, loaded.execution.targetLink.url, renderPlacementContent(loaded.execution.targetLink));
        if (!persisted && publicUrl) {
          await this.goto(page, publicUrl, loaded);
          persisted = Boolean(await exactPublicLink(page, loaded.execution.targetLink.url));
        }
        let observed = await this.observe(page, loaded, generation, "PLACING", placementSession);
        // An uncertain write may have no bound public URL (for example when
        // discovery failed after submit). Before settling EFFECT_ABSENT, read
        // the URL the normal discovery yields here and check it for the exact
        // link. Only that visited URL may prove the effect; anonymous public
        // verification still follows through VERIFY_PUBLIC.
        let discoveredUrl: string | null = null;
        let provenAtDiscoveredUrl = false;
        if (!persisted && !publicUrl && loaded.current.candidatePublicUrl == null) {
          discoveredUrl = discoverPublicUrl(observed, loaded.intent.canonicalOrigin, loaded.execution.placementHint?.expectedPublicProfileUrl);
          if (discoveredUrl) {
            await this.goto(page, discoveredUrl, loaded);
            persisted = Boolean(await exactPublicLink(page, loaded.execution.targetLink.url));
            if (persisted) { publicUrl = discoveredUrl; provenAtDiscoveredUrl = true; }
            observed = await this.observe(page, loaded, generation, "PLACING", placementSession);
          }
        }
        const pageState = restateWorkerStructuredPageState(observed, { progress: { placementPersistence: persisted ? "PROVEN" : "FAILED", materialTransition: persisted } });
        publicUrl ??= discoveredUrl ?? discoverPublicUrl(pageState, loaded.intent.canonicalOrigin, loaded.execution.placementHint?.expectedPublicProfileUrl);
        // See DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY: never report a
        // proven link as absent, and never emit a receipt the durable settle
        // is known to reject.
        const outcome = persisted && publicUrl
          ? provenAtDiscoveredUrl && !this.discoveredPlacementEffectSettlesDurably ? "INDETERMINATE" : "EFFECT_EXISTS"
          : persisted ? "INDETERMINATE" : "EFFECT_ABSENT";
        return { kind: "RECONCILIATION_COMPLETED", operation, outcome, pageState, publicUrl };
      });
    } catch (error) {
      throw transient("RECONCILIATION_PLACEMENT_WRITE", error);
    }
  }

  private async loadSession(loaded: LoadedClaim): Promise<FulfillmentAuthState | null> {
    if (!loaded.execution.credential || typeof loaded.execution.authStateRef !== "string") return null;
    try { return await this.authStates.load(loaded.execution.authStateRef, { fulfillmentRef: loaded.claim.fulfillmentRef, siteId: loaded.intent.siteId, credentialRef: loaded.execution.credential.credentialId }); }
    catch (error) {
      if (deterministicAuthStateLoadFailure(error)) return null;
      throw transient("AUTH_STATE_LOAD", error);
    }
  }

  private async loadRegistrationRecoverySession(loaded: LoadedClaim): Promise<FulfillmentAuthState | null> {
    const recovery = loaded.execution.registrationRecoveryAuthState;
    if (!loaded.execution.credential || !recovery || typeof recovery !== "object"
      || typeof recovery.authStateRef !== "string" || !/^fulfillment_auth_[a-f0-9]{40}$/u.test(recovery.authStateRef)
      || typeof recovery.fulfillmentRef !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u.test(recovery.fulfillmentRef)) return null;
    try {
      return await this.authStates.load(recovery.authStateRef, {
        fulfillmentRef: recovery.fulfillmentRef,
        siteId: loaded.intent.siteId,
        credentialRef: loaded.execution.credential.credentialId,
      });
    } catch (error) {
      if (deterministicAuthStateLoadFailure(error)) return null;
      throw transient("REGISTRATION_RECOVERY_AUTH_STATE_LOAD", error);
    }
  }

  private async exploreSafeNavigation(
    page: Page,
    loaded: LoadedClaim,
    workerId: string,
    initialState: StructuredPageState,
    input: {
      contextGeneration: number;
      stage: StructuredPageState["stage"];
      session: Partial<StructuredPageState["session"]>;
      target: (state: StructuredPageState) => boolean;
    },
  ): Promise<{ kind: "FOUND"; state: StructuredPageState } | { kind: "STOPPED"; stop: ReturnType<typeof stopped> }> {
    let state = initialState;
    const attemptedByState = new Map<string, Set<string>>();
    const traversedNavigation = new Set<string>();
    const navigationKey = (source: StructuredPageState, action: StructuredPageState["actions"][number]) =>
      action.tool === "NAVIGATE" && action.navigation
        ? `${source.site.location.origin}${source.site.location.path}\n${action.navigation.path}` : null;
    for (let generation = 1; generation <= 12; generation += 1) {
      if (input.target(state)) return { kind: "FOUND", state };
      const directedPathClass = input.stage === "LOGGING_IN" ? "LOGIN"
        : input.stage === "REGISTERING" ? "REGISTER"
          : null;
      const semanticHashBeforeCaptcha = state.hashes.semanticStateHash;
      const attemptedBeforeCaptcha = attemptedByState.get(semanticHashBeforeCaptcha) ?? new Set<string>();
      const directedNavigations = directedPathClass === null ? [] : state.actions.filter((action) =>
        !attemptedBeforeCaptcha.has(action.actionId)
        && action.tool === "NAVIGATE"
        && action.derivedIntent === "NAVIGATION"
        && action.navigation?.sameOrigin
        && action.navigation.pathClass === directedPathClass,
      );
      const directedPaths = [...new Set(directedNavigations.map((action) => action.navigation!.path))];
      if (state.blockers.some((blocker) => blocker.code === "CAPTCHA") && directedPaths.length === 1) {
        const action = directedNavigations.find((candidate) => candidate.navigation!.path === directedPaths[0])!;
        await this.goto(page, new URL(action.navigation!.path, loaded.intent.canonicalOrigin).href, loaded);
        const observed = await this.observe(page, loaded, input.contextGeneration, input.stage, input.session);
        const semanticOutcome = observed.hashes.semanticStateHash === state.hashes.semanticStateHash ? "NO_PROGRESS"
          : attemptedByState.has(observed.hashes.semanticStateHash) ? "REENTRY" : "PROGRESS";
        await this.repository.recordSemanticTransition(loaded.claim.workRef, {
          workerId, fromState: state, actionId: action.actionId, toState: observed, outcome: semanticOutcome,
        });
        attemptedBeforeCaptcha.add(action.actionId);
        attemptedByState.set(semanticHashBeforeCaptcha, attemptedBeforeCaptcha);
        state = observed;
        continue;
      }
      // CLEAN_LOGIN only, on a blocker-free page that is not itself a login page: follow its one current same-origin
      // LOGIN navigation instead of asking GOAL planning, which cannot choose between login and registration links
      // without the model. The API grants it only where GOAL planning has no replay route of its own (and never on a
      // login-proof, account-proof, or login-email-confirmation run). Missing, several or already-traversed LOGIN
      // paths keep the GOAL request; a CAPTCHA state never reaches this branch.
      if (directedLoginStep(loaded, input, state, directedPaths)) {
        const action = directedNavigations.find((candidate) => candidate.navigation!.path === directedPaths[0])!;
        const edge = navigationKey(state, action)!;
        if (!traversedNavigation.has(edge)) {
          await this.goto(page, new URL(action.navigation!.path, loaded.intent.canonicalOrigin).href, loaded);
          const observed = await this.observe(page, loaded, input.contextGeneration, input.stage, input.session);
          const semanticOutcome = observed.hashes.semanticStateHash === state.hashes.semanticStateHash ? "NO_PROGRESS"
            : attemptedByState.has(observed.hashes.semanticStateHash) ? "REENTRY" : "PROGRESS";
          await this.repository.recordSemanticTransition(loaded.claim.workRef, {
            workerId, fromState: state, actionId: action.actionId, toState: observed, outcome: semanticOutcome,
          });
          attemptedBeforeCaptcha.add(action.actionId);
          attemptedByState.set(semanticHashBeforeCaptcha, attemptedBeforeCaptcha);
          traversedNavigation.add(edge);
          state = observed;
          continue;
        }
      }
      const captcha = await this.solveCaptchaIfCurrent(page, loaded, workerId, state, input.contextGeneration, input.stage, input.session);
      if (captcha.kind === "STOPPED") return captcha;
      state = captcha.state;
      if (input.target(state)) return { kind: "FOUND", state };
      if (state.blockers.length) return { kind: "STOPPED", stop: stopped(`EXPLORATION_BLOCKED:${state.blockers[0]!.code}`, state) };
      const semanticHash = state.hashes.semanticStateHash;
      const attempted = attemptedByState.get(semanticHash) ?? new Set<string>();
      for (const action of state.actions) {
        const key = navigationKey(state, action);
        if (key && traversedNavigation.has(key)) attempted.add(action.actionId);
      }
      state = restateWorkerStructuredPageState(state, { progress: { failedTransitionIds: [...attempted].slice(-64) } });
      const unexplored = state.actions.filter((action) => !attempted.has(action.actionId) && (action.derivedIntent === "NAVIGATION" && action.navigation?.sameOrigin || action.tool === "CLICK" && action.derivedIntent === "NON_MUTATING_CONTROL"));
      if (!unexplored.length) return { kind: "STOPPED", stop: stopped(attempted.size ? "SEMANTIC_EXPLORATION_EXHAUSTED" : "SAFE_ROUTE_NOT_FOUND", state) };
      // A failed-transition hint alone does not prevent the model from
      // selecting it again. Offer only the remaining observed actions.
      const { hashes: _hashes, ...planningBody } = state;
      const remainingBody = { ...planningBody, actions: state.actions.filter((action) => !attempted.has(action.actionId)) };
      const remainingState = parseWorkerStructuredPageState({ ...remainingBody, hashes: computeStructuredPageStateHashes(remainingBody, state.hashes.familyFingerprint) });
      const planned = await this.requestPlan(loaded, workerId, remainingState, "GOAL");
      if (planned?.state === "STOPPED") return { kind: "STOPPED", stop: planningStopped(planned, state) };
      const planningState = planned.planningState ? parseWorkerStructuredPageState(planned.planningState) : remainingState;
      // A registration request cannot be executed by this readonly explorer.
      // If its form is not ready, report the real mismatch instead of replaying
      // the same blocked capability plan until the navigation budget expires.
      if ((planned.plan as TypedExecutionPlan).nodes.some((node) => node.kind === "CAPABILITY_REQUEST" && node.capabilityId === "REQUEST_FRESH_REGISTRATION")) {
        const registration = inspectCurrentRegistrationCapability(planningState);
        return { kind: "STOPPED", stop: stopped(registration.ready ? "EXPLORATION_CAPABILITY_SCOPE_MISMATCH" : registration.code, state) };
      }
      const result = await this.executor.execute(planned.plan as TypedExecutionPlan, planningState, {
        executeReadonly: async ({ action, state: source }) => {
          const edge = navigationKey(source, action);
          if (edge && traversedNavigation.has(edge)) return { outcome: "BLOCKED", pageState: source };
          if (action.tool === "NAVIGATE" && action.derivedIntent === "NAVIGATION" && action.navigation?.sameOrigin) await this.goto(page, new URL(action.navigation.path, loaded.intent.canonicalOrigin).href, loaded);
          else if (action.tool === "CLICK" && action.derivedIntent === "NON_MUTATING_CONTROL") {
            if (!await tryReadonlyExplorationClick(page, source, action, Date.parse(loaded.claim.claimExpiresAt))) return { outcome: "BLOCKED", pageState: source };
            await settleDom(page);
          }
          else return { outcome: "BLOCKED", pageState: source };
          if (edge) traversedNavigation.add(edge);
          const observed = await this.observe(page, loaded, input.contextGeneration, input.stage, input.session);
          const semanticOutcome = observed.hashes.semanticStateHash === source.hashes.semanticStateHash ? "NO_PROGRESS" : attemptedByState.has(observed.hashes.semanticStateHash) ? "REENTRY" : "PROGRESS";
          await this.repository.recordSemanticTransition(loaded.claim.workRef, { workerId, fromState: source, actionId: action.actionId, toState: observed, outcome: semanticOutcome });
          return { outcome: semanticOutcome === "PROGRESS" ? "APPLIED_PROGRESS" : "APPLIED_NO_PROGRESS", pageState: observed };
        },
        dispatchMutation: async () => { throw new Error("GOAL_EXPLORATION_MUTATION_FORBIDDEN"); },
      });
      for (const step of result.steps) if (step.actionId) attempted.add(step.actionId);
      attemptedByState.set(semanticHash, attempted);
      state = result.finalState;
      if (input.target(state)) return { kind: "FOUND", state };
      if (result.replanRequired && result.replanReason === "PLAN_BLOCKED") continue;
    }
    return { kind: "STOPPED", stop: stopped("EXPLORATION_LIMIT_REACHED", state) };
  }

  private async solveCaptchaIfCurrent(
    page: Page,
    loaded: LoadedClaim,
    workerId: string,
    state: StructuredPageState,
    contextGeneration: number,
    stage: StructuredPageState["stage"],
    session: Partial<StructuredPageState["session"]>,
  ): Promise<{ kind: "READY"; state: StructuredPageState } | { kind: "STOPPED"; stop: ReturnType<typeof stopped> }> {
    if (!state.blockers.some((blocker) => blocker.code === "CAPTCHA")) return { kind: "READY", state };
    if (!this.captchaExecutor) return { kind: "STOPPED", stop: stopped("CAPTCHA_EXECUTOR_NOT_CONFIGURED", state) };
    try {
      const sessionCookiePolicy: CaptchaHydrationSessionCookiePolicy | undefined = loaded.claim.kind === "REGISTER"
        && loaded.execution.accountRouteKind === "FRESH_REGISTRATION"
        && loaded.current.accountRoute === "FRESH_REGISTRATION"
        && loaded.current.accountState === "NONE"
        && session.mode === "ANONYMOUS"
        && session.credentialPath === "NONE"
        && session.auth === "UNPROVEN"
        && freshEmptyCaptchaPages.has(page)
        ? Object.freeze({ kind: "fresh-registration", emptyContextProven: true })
        : undefined;
      // CAPTCHA topology inspection may keep the browser callback busy longer
      // than the ordinary claim window. Extend only this active CAPTCHA claim;
      // all other work retains the normal short lease.
      let captchaClaimExpiresAt = loaded.claim.claimExpiresAt;
      let advancedCaptchaAuthority: unknown = loaded.execution?.advancedCaptchaAuthority;
      const renewCaptchaClaim = (this.repository as PlacementFulfillmentApiRepository & { renewCaptchaClaim?: (workRef: string, input: { workerId: string }) => Promise<{ claimExpiresAt?: unknown; advancedCaptchaAuthority?: unknown }> }).renewCaptchaClaim;
      if (typeof renewCaptchaClaim === "function") {
        const renewed = await renewCaptchaClaim.call(this.repository, loaded.claim.workRef, { workerId });
        if (typeof renewed?.claimExpiresAt === "string" && Number.isFinite(Date.parse(renewed.claimExpiresAt))) {
          captchaClaimExpiresAt = renewed.claimExpiresAt;
        }
        if ("advancedCaptchaAuthority" in renewed) advancedCaptchaAuthority = renewed.advancedCaptchaAuthority;
      }
      const advancedCaptchaAuthorityExpiresAt = currentAdvancedCaptchaAuthorityExpiresAt(
        loaded,
        workerId,
        advancedCaptchaAuthority,
      );
      const advancedCaptchaEnabled = advancedCaptchaAuthorityExpiresAt !== null;
      let maxCaptchaAttempts = 1;
      if (advancedCaptchaEnabled) {
        try {
          maxCaptchaAttempts = parseFulfillmentAdvancedCaptchaAuthority(advancedCaptchaAuthority, {
            claim: loaded.claim,
            conveyorAttemptId: loaded.execution?.conveyorAttemptId,
            leaseGeneration: loaded.execution?.leaseGeneration,
            workerId,
          }).maxSolves;
        } catch { /* The existing authority check below remains fail-closed. */ }
      }
      const planned = await this.requestPlan(loaded, workerId, state, "GOAL");
      if (planned?.state === "STOPPED") return { kind: "STOPPED", stop: planningStopped(planned, state) };
      const planningState = planned.planningState ? parseWorkerStructuredPageState(planned.planningState) : state;
      const proxy = loaded.execution.proxy ? (await this.resolveProxy(loaded.execution.proxy)).captcha : undefined;
      let captchaResult: CaptchaChallengeExecutionResult | null = null;
      const executed = await this.executor.execute(planned.plan as TypedExecutionPlan, planningState, {
        executeReadonly: async ({ state: source }) => ({ outcome: "BLOCKED", pageState: source }),
        dispatchMutation: async () => { throw new Error("CAPTCHA_PLAN_MUTATION_FORBIDDEN"); },
        requestCapability: async ({ capabilityId, state: source }) => {
          if (capabilityId !== "SOLVE_CURRENT_CAPTCHA") return { outcome: "BLOCKED", pageState: source };
          let observed = source;
          for (let attempt = 1; attempt <= maxCaptchaAttempts; attempt += 1) {
            const attemptResult = await this.captchaExecutor!.executeCurrent(page, {
              workRef: loaded.claim.workRef,
              workerId,
              pageState: observed,
              deadlineAt: Date.parse(captchaClaimExpiresAt),
              repository: this.repository,
              advancedCaptchaEnabled,
              ...(advancedCaptchaAuthorityExpiresAt === null ? {} : { advancedCaptchaAuthorityExpiresAt }),
              ...(proxy ? { proxy } : {}),
              ...(sessionCookiePolicy ? { sessionCookiePolicy } : {}),
            });
            captchaResult = attemptResult;
            await settleDom(page);
            observed = await this.observe(page, loaded, contextGeneration, stage, session);
            const retryRejectedAnswer = attemptResult.kind === "BLOCKED"
              && attemptResult.reason === "CAPTCHA_VERIFY_RESPONSE_REJECTED"
              && observed.blockers.some((blocker) => blocker.code === "CAPTCHA")
              && attempt < maxCaptchaAttempts
              && advancedCaptchaAuthorityExpiresAt !== null
              && Date.now() + 5_000 < Math.min(Date.parse(captchaClaimExpiresAt), advancedCaptchaAuthorityExpiresAt);
            if (!retryRejectedAnswer) break;
            await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
          }
          const finalResult = captchaResult;
          if (!finalResult) return { outcome: "BLOCKED", pageState: observed };
          const captchaStillBlocking = observed.blockers.some((blocker) => blocker.code === "CAPTCHA");
          const confirmedApplied = finalResult.kind === "CLEARED"
            || finalResult.kind === "UNCERTAIN" && finalResult.receipt?.applied === true;
          const disappearedBeforeDispatch = finalResult.kind === "BLOCKED"
            && finalResult.reason === "NO_CHALLENGE"
            && !captchaStillBlocking;
          if (captchaStillBlocking || !confirmedApplied && !disappearedBeforeDispatch) {
            return { outcome: "BLOCKED", pageState: observed };
          }
          return {
            outcome: observed.hashes.semanticStateHash === source.hashes.semanticStateHash ? "APPLIED_NO_PROGRESS" : "APPLIED_PROGRESS",
            pageState: observed,
          };
        },
      });
      const observed = executed.finalState;
      const finalCaptchaResult = captchaResult as CaptchaChallengeExecutionResult | null;
      if (finalCaptchaResult?.kind === "BLOCKED"
        && (finalCaptchaResult.reason !== "NO_CHALLENGE" || observed.blockers.some((blocker) => blocker.code === "CAPTCHA"))) {
        return { kind: "STOPPED", stop: stopped(`CAPTCHA:${finalCaptchaResult.reason}`, observed) };
      }
      if (finalCaptchaResult?.kind === "UNCERTAIN"
        && (!finalCaptchaResult.receipt?.applied || observed.blockers.some((blocker) => blocker.code === "CAPTCHA"))) {
        return {
          kind: "STOPPED",
          stop: {
            kind: "WORK_STOPPED",
            disposition: "INDETERMINATE",
            next: "OPERATOR",
            diagnosticRef: captchaApplicationFailureRef(finalCaptchaResult),
            pageState: observed,
          },
        };
      }
      if (observed.blockers.some((blocker) => blocker.code === "CAPTCHA")) return { kind: "STOPPED", stop: stopped("CAPTCHA_NOT_CLEARED", observed) };
      return { kind: "READY", state: observed };
    } catch (error) {
      if (error instanceof FulfillmentCaptchaBrokerError
        && (error.code !== "PROVIDER_FAILED" || (error.dispatchState === "NOT_DISPATCHED" && !error.receipt))) {
        const observed = await this.observe(page, loaded, contextGeneration, stage, session).catch(() => state);
        if (error.dispatchState === "NOT_DISPATCHED" && error.reason === "NO_CHALLENGE") {
          if (!observed.blockers.some((blocker) => blocker.code === "CAPTCHA")) return { kind: "READY", state: observed };
        }
        return { kind: "STOPPED", stop: stopped(`CAPTCHA:${error.code}:${error.reason}${error.diagnosticSuffix ? `:${error.diagnosticSuffix}` : ""}`, observed, error.diagnosticProjection) };
      }
      throw transient("CAPTCHA_RUNTIME", error);
    }
  }

  /** Rehearses one JavaScript placement button with every network request
   * blocked. Only the single observed same-origin write request becomes
   * canonical commit evidence; its body is retained only as a digest. */
  private async proveCurrentOwnedJsPlacementCommit(
    page: Page,
    loaded: LoadedClaim,
    generation: number,
    source: StructuredPageState,
    session: Partial<StructuredPageState["session"]>,
  ): Promise<StructuredPageState | null> {
    const surface = source.surfaces.find((candidate) => candidate.active && candidate.role === "PLACEMENT" && !candidate.blockers.length);
    if (!surface || !["NONE", "UNKNOWN"].includes(surface.commit.kind)) return null;
    const targetActions = source.actions.filter((action) => action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)) && source.controls.some((control) => control.controlId === action.controlId && control.surfaceId === surface.surfaceId));
    const controls = source.controls.filter((control) => control.surfaceId === surface.surfaceId && control.kind === "BUTTON" && !control.disabled && control.capabilities.includes("CLICK") && safeJsPlacementLabel(control.accessibleName));
    if (!targetActions.length || targetActions.length > 2 || new Set(targetActions.map((action) => action.valueRef)).size !== targetActions.length || controls.length !== 1) return null;
    const control = controls[0]!;
    const locator = locatorForControl(page, source, control.controlId);
    if (await locator.count() !== 1 || !await isObservedControl(locator, source, control.controlId) || !await locator.evaluate((element) => {
      const value = element as HTMLElement & { type?: string; onclick?: ((event: MouseEvent) => unknown) | null };
      return value.closest("form") !== null && (value.tagName.toLowerCase() === "button" || value.getAttribute("role") === "button")
        && String(value.type ?? value.getAttribute("type") ?? "").toLowerCase() === "button"
        && (typeof value.onclick === "function" || Boolean(value.getAttribute("onclick")));
    })) return null;

    const observed: Array<{ method: string; url: string; phase: "FILL" | "CLICK"; bodyDigest: string }> = [];
    let phase: "FILL" | "CLICK" = "FILL";
    const probeRoute = async (route: Route) => {
      const request = route.request();
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) observed.push({
        method: request.method(),
        url: request.url(),
        phase,
        bodyDigest: captchaMutationBodyDigest(typeof request.postDataBuffer === "function" ? request.postDataBuffer() ?? Buffer.alloc(0) : Buffer.alloc(0)),
      });
      await route.abort("blockedbyclient");
    };
    await page.route("**/*", probeRoute);
    await page.evaluate(() => {
      const scope = window as typeof window & { __veriflowMutationProbe?: { webSocketSend?: typeof WebSocket.prototype.send; sendBeacon?: typeof navigator.sendBeacon } };
      if (scope.__veriflowMutationProbe) throw new Error("MUTATION_PROBE_ALREADY_ACTIVE");
      scope.__veriflowMutationProbe = {
        ...(typeof WebSocket !== "undefined" ? { webSocketSend: WebSocket.prototype.send } : {}),
        ...(typeof navigator.sendBeacon === "function" ? { sendBeacon: navigator.sendBeacon.bind(navigator) } : {}),
      };
      if (typeof WebSocket !== "undefined") WebSocket.prototype.send = function () { throw new Error("VERIFLOW_BLOCKED_WEBSOCKET_MUTATION"); };
      if (typeof navigator.sendBeacon === "function") navigator.sendBeacon = () => false;
    });
    let clickDispatched = false;
    try {
      for (const action of targetActions) {
        const value = action.valueRef === "WEBSITE" ? loaded.execution.targetLink.url : renderPlacementContent(loaded.execution.targetLink);
        await fillAction(page, source, action, value);
      }
      // The rehearsal fills may have changed the form; the finally below still restores routing and the probe, also
      // when an unreadable identity throws here instead of the click.
      if (await locator.count() !== 1 || !await isObservedControl(locator, source, control.controlId)) return null;
      phase = "CLICK";
      await locator.click({ timeout: 5_000, noWaitAfter: true });
      clickDispatched = true;
      await page.waitForTimeout(350);
    } finally {
      await page.unroute("**/*", probeRoute);
      await page.evaluate(() => {
        const scope = window as typeof window & { __veriflowMutationProbe?: { webSocketSend?: typeof WebSocket.prototype.send; sendBeacon?: typeof navigator.sendBeacon } };
        const saved = scope.__veriflowMutationProbe;
        if (saved?.webSocketSend && typeof WebSocket !== "undefined") WebSocket.prototype.send = saved.webSocketSend;
        if (saved?.sendBeacon) navigator.sendBeacon = saved.sendBeacon;
        delete scope.__veriflowMutationProbe;
      }).catch(() => undefined);
    }
    if (!clickDispatched || observed.length !== 1 || observed[0]!.phase !== "CLICK" || !["POST", "PUT", "PATCH"].includes(observed[0]!.method)) return null;
    const requestUrl = new URL(observed[0]!.url);
    if (requestUrl.origin !== loaded.intent.canonicalOrigin || requestUrl.username || requestUrl.password) return null;

    await this.goto(page, new URL(source.site.location.path, loaded.intent.canonicalOrigin).href, loaded);
    const reset = await this.observe(page, loaded, generation, "PLACING", session);
    const resetControl = reset.controls.find((candidate) => candidate.controlId === control.controlId);
    const resetSurface = resetControl?.surfaceId ? reset.surfaces.find((candidate) => candidate.surfaceId === resetControl.surfaceId) : null;
    if (!resetControl || resetControl.kind !== "BUTTON" || !resetSurface?.active || resetSurface.role !== "PLACEMENT" || reset.evidence.length >= 256) return null;
    const actionPath = normalizedRuntimePath(requestUrl.pathname);
    const method = observed[0]!.method as "POST" | "PUT" | "PATCH";
    const evidenceDigest = runtimeStateDigest({ source: "BLOCKED_CURRENT_OWNED_JS_PLACEMENT_COMMIT", observationId: reset.observationId, controlId: resetControl.controlId, surfaceId: resetSurface.surfaceId, method, actionPath, observedMutationCount: 1, blocked: true });
    const evidenceRef = `ev:${evidenceDigest.slice("sha256:".length)}` as EvidenceRef;
    const commit = { kind: "OWNED_JS_ACTION" as const, method, sameOrigin: true as const, current: true as const, evidenceRefs: [evidenceRef] };
    const action = {
      actionId: `action-${runtimeStateDigest({ controlId: resetControl.controlId, intent: "PLACEMENT_WRITE", evidenceRef }).slice(-32)}`,
      tool: "CLICK" as const, controlId: resetControl.controlId, navigationRef: null, navigation: null, valueRef: null,
      semanticFamily: "COMMIT:PLACEMENT", derivedIntent: "PLACEMENT_WRITE" as const, evidenceRefs: [evidenceRef],
    };
    const contracts = provenOwnedJsMutationContracts.get(page) ?? new Map();
    contracts.set(action.actionId, Object.freeze({
      expectedUrl: requestUrl.href,
      expectedMethod: method,
      expectedBodyDigest: observed[0]!.bodyDigest,
    }));
    provenOwnedJsMutationContracts.set(page, contracts);
    const { hashes: _hashes, ...withoutHashes } = reset;
    const body = {
      ...withoutHashes,
      surfaces: reset.surfaces.map((candidate) => candidate.surfaceId === resetSurface.surfaceId ? {
        ...candidate, method, actionPath, readiness: { ...candidate.readiness, commitAvailable: candidate.readiness.blocking === 0 }, commit,
      } : candidate),
      actions: [...reset.actions.filter((candidate) => candidate.controlId !== resetControl.controlId || candidate.derivedIntent !== "PLACEMENT_WRITE"), action],
      evidence: [...reset.evidence, { ref: evidenceRef, class: "DOM" as const, digest: evidenceDigest }],
    };
    return parseWorkerStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, runtimeFamilyFingerprint(body)) });
  }

  private async withPage<T>(loaded: LoadedClaim, generation: number, pageOptions: FulfillmentPageOptions, run: (page: Page, context: any, pageControls: FulfillmentPageControls) => Promise<T>) {
    const { mainFrameGuard, ...options } = pageOptions;
    const proxy = loaded.execution.proxy ? (await this.resolveProxy(loaded.execution.proxy)).browser : undefined;
    const contextOptions = proxy ? { ...options, proxy } : options;
    const fixtureHost = canonicalFixtureNetworkHost(loaded.intent.canonicalOrigin, this.canonicalFixture());
    return withPooledBrowserContext({ browserPool: this.browserPool, deadlineAt: () => Date.parse(loaded.claim.claimExpiresAt) }, contextOptions, async (context, controls) => {
      const clientCertificates = (options as BrowserContextOptions & { clientCertificates?: unknown }).clientCertificates;
      const freshEmptyContext = options.storageState === undefined
        && options.httpCredentials === undefined
        && clientCertificates === undefined
        && (await context.cookies()).length === 0;
      const page = await context.newPage(); controls.trackPage(page);
      let blockedNavigation: BrowserExecutionPreflightError | null = null;
      if (mainFrameGuard === "REQUIRED") {
        // Before anything can navigate: every main-frame request and redirect hop, and every popup, is checked before
        // it is sent, against the canonical origin, the lease's own request policy and preflight. Installation
        // refuses without the lease policy, and gotoDirect refuses this page without a live guard (fail closed).
        mainFrameGuardRequiredPages.add(page);
        await installMainFrameGuard(context, page, {
          canonicalOrigin: loaded.intent.canonicalOrigin,
          assertAllowed: (url) => this.preflight.assertAllowed(url, Date.parse(loaded.claim.claimExpiresAt)),
          requestPolicy: controls.requestPolicy,
          onBlocked: (error) => { if (error instanceof BrowserExecutionPreflightError) blockedNavigation = error; },
        });
      }
      if (freshEmptyContext) freshEmptyCaptchaPages.add(page);
      await trackFulfillmentCaptchaResources(page);
      await page.route("**/*", async (route) => {
        const request = route.request();
        await captureFulfillmentCaptchaRequest(page, request);
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          let url: URL;
          try { url = new URL(request.url()); }
          catch {
            blockedNavigation = new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID");
            await route.abort("blockedbyclient"); return;
          }
          if (url.protocol !== "https:" || url.username || url.password || url.origin !== loaded.intent.canonicalOrigin) {
            blockedNavigation = new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID");
            await route.abort("blockedbyclient"); return;
          }
          try { await this.preflight.assertAllowed(url.href, Date.parse(loaded.claim.claimExpiresAt)); }
          catch (error) {
            await route.abort("blockedbyclient");
            if (error instanceof BrowserExecutionPreflightError) { blockedNavigation = error; return; }
            throw error;
          }
        }
        await route.fallback();
      });
      try {
        const result = await run(page, context, { blockedNavigation: () => blockedNavigation });
        if (blockedNavigation) throw blockedNavigation;
        if (!await assertCaptchaPostSolveMutationGuardsClean(page)) throw new Error("CAPTCHA_POST_SOLVE_MUTATION_GUARD_REJECTED");
        return result;
      } catch (error) {
        if (blockedNavigation) throw blockedNavigation;
        throw error;
      }
    }, fixtureHost ? { controlledPrivateHost: fixtureHost } : {});
  }

  private canonicalFixture(): CanonicalControlledFixture | undefined {
    return (this.resourceDiagnosticConfig as { canonicalControlledFixture?: CanonicalControlledFixture } | undefined)?.canonicalControlledFixture;
  }

  private async plannedActions(loaded: LoadedClaim, workerId: string, state: StructuredPageState, planType: "REGISTRATION" | "LOGIN" | "PLACEMENT"): Promise<StructuredPageState["actions"]> {
    const result = await this.requestPlan(loaded, workerId, state, planType);
    if (result?.state === "STOPPED") {
      throw new FulfillmentPlanningStoppedError(result.disposition, result.next, String(result.diagnosticRef ?? "planning-stopped"), state);
    }
    const ids = new Set((result?.plan?.nodes ?? []).filter((node: any) => node?.kind === "BROWSER_ACTION" && typeof node.actionId === "string").map((node: any) => node.actionId));
    const planningState = result?.planningState ? parseWorkerStructuredPageState(result.planningState) : state;
    const actions = planningState.actions.filter((action) => ids.has(action.actionId));
    if (!actions.length) throw new Error("FULFILLMENT_PLAN_HAS_NO_CURRENT_ACTION");
    return actions;
  }

  private async requestPlan(loaded: LoadedClaim, workerId: string, state: StructuredPageState, planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT") {
    const prepared = await this.repository.preparePlan(loaded.claim.workRef, { workerId, pageState: state, planType });
    this.applyRenewedDeadline(loaded, prepared?.claimExpiresAt);
    const result = await this.repository.plan(loaded.claim.workRef, { workerId, pageState: state, planType });
    this.applyRenewedDeadline(loaded, result?.claimExpiresAt);
    return result;
  }

  private applyRenewedDeadline(loaded: LoadedClaim, rawDeadline: unknown) {
    const renewed = Date.parse(String(rawDeadline ?? ""));
    if (Number.isFinite(renewed) && renewed > Date.parse(loaded.claim.claimExpiresAt) && renewed <= Date.now() + 60 * 60_000) {
      loaded.claim.claimExpiresAt = new Date(renewed).toISOString();
    }
  }

  private async goto(page: Page, url: string, loaded: LoadedClaim) {
    return runCaptchaPostSolveCanonicalAction(page, {
      kind: "READ_NAVIGATION", expectedUrl: url, deadlineAt: Date.parse(loaded.claim.claimExpiresAt),
    }, () => this.gotoDirect(page, url, loaded));
  }

  private async gotoDirect(page: Page, url: string, loaded: LoadedClaim) {
    const target = new URL(url);
    if (target.origin !== loaded.intent.canonicalOrigin || target.username || target.password) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_ORIGIN_INVALID");
    const guarded = mainFrameGuardRequiredPages.has(page);
    if (guarded && !liveMainFrameGuard(page)) throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    await this.preflight.assertAllowed(target.href, Date.parse(loaded.claim.claimExpiresAt));
    // Preflight (robots, DNS) can take a while: a guard lost meanwhile stops this GET too, also while its page has
    // not closed yet, because without the guard a redirect hop would be followed unchecked.
    if (guarded && !liveMainFrameGuard(page)) throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    const response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: Math.max(1, Math.min(30_000, Date.parse(loaded.claim.claimExpiresAt) - Date.now())) });
    if (new URL(page.url()).origin !== loaded.intent.canonicalOrigin) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID");
    if (guarded && !safeFinalUrl(page.url(), loaded.intent.canonicalOrigin)) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID");
    const interruption = await classifyFulfillmentNavigationInterruption(page, response);
    if (interruption) throw new FulfillmentRuntimeTransientError(`BROWSER_NAVIGATION_TRANSIENT:${interruption}`);
    return response;
  }

  /** The admitted, secret-bearing magic link: an ordinary browser GET on a page whose main-frame guard checks the
   * link and every redirect hop before it is sent, so Chromium keeps its own TLS validation, cookies and redirect
   * handling. Every failure is a fixed code: Playwright's message, which names the link, never escapes. */
  private async gotoVerificationLink(page: Page, url: string, loaded: LoadedClaim) {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.origin !== loaded.intent.canonicalOrigin || target.username || target.password) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_ORIGIN_INVALID");
    const guard = liveMainFrameGuard(page);
    if (!guard || !mainFrameGuardRequiredPages.has(page)) throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    const deadlineAt = Date.parse(loaded.claim.claimExpiresAt);
    await this.preflight.assertAllowed(target.href, deadlineAt);
    // As in gotoDirect: a guard lost while preflight ran never lets the link go out, even before its page closed.
    if (guard.failed) throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    const refusalsBefore = guard.refusals;
    let response: Response | null;
    try { response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: Math.max(1, Math.min(30_000, deadlineAt - Date.now())) }); }
    catch (error) {
      const netError = /net::(ERR_[A-Z_]+)/u.exec(error instanceof Error ? error.message : "")?.[1] ?? "";
      throw new BrowserExecutionPreflightError("POLICY_REJECTED", guard.failed ? MAIN_FRAME_GUARD_FAILED
        : guard.refusals > refusalsBefore || CHROMIUM_REDIRECT_REFUSALS.has(netError) ? "FULFILLMENT_NAVIGATION_REDIRECT_INVALID"
          : "FULFILLMENT_VERIFICATION_NAVIGATION_FAILED");
    }
    if (guard.failed) throw new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    if (guard.refusals > refusalsBefore || !safeFinalUrl(page.url(), loaded.intent.canonicalOrigin)) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID");
    const interruption = await classifyFulfillmentNavigationInterruption(page, response);
    if (interruption) throw new FulfillmentRuntimeTransientError(`BROWSER_NAVIGATION_TRANSIENT:${interruption}`);
    return response;
  }

  private async observe(page: Page, loaded: LoadedClaim, contextGeneration: number, stage: StructuredPageState["stage"], session: Partial<StructuredPageState["session"]>) {
    const url = new URL(page.url());
    const command: BrowserExecutionCommand = {
      schemaVersion: "browser-execution-command/v1", executionRef: `obs_${digest({ workRef: loaded.claim.workRef, contextGeneration, url: url.href, at: Date.now() })}`,
      operation: "OBSERVE_SAME_ORIGIN", siteId: loaded.intent.siteId, runId: loaded.claim.runId, intentId: loaded.intent.ref,
      policyVersion: loaded.intent.policyVersion, requestedAt: new Date().toISOString(), deadlineAt: loaded.claim.claimExpiresAt, contextGeneration,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: loaded.execution.conveyorAttemptId, leaseOwner: loaded.execution.leaseOwner, leaseGeneration: loaded.execution.leaseGeneration },
      target: { canonicalOrigin: loaded.intent.canonicalOrigin, path: url.pathname }
    };
    return restateWorkerStructuredPageState(await extractWorkerStructuredPageState(page, command, new Date().toISOString()), { stage, session });
  }
}

/** Classifies only secret-free transport/CDN state. CAPTCHA pages continue
 * only when the canonical capability inspector proves an executable contract. */
export async function classifyFulfillmentNavigationInterruption(
  page: Page,
  response: Pick<Response, "status"> | null,
  inspectCaptcha: typeof inspectFulfillmentCaptchaContract = inspectFulfillmentCaptchaContract,
) {
  const signals = await page.evaluate(() => {
    const cloudflareDiagnosticShell = Boolean(document.querySelector("#cf-error-details, .cf-error-details, .cf-error-overview"));
    const trustedCloudflareLink = Array.from(document.querySelectorAll("a[href]"))
      .some((node) => {
        try {
          const url = new URL(node.getAttribute("href") ?? "", location.href);
          return url.protocol === "https:" && (url.hostname === "cloudflare.com" || url.hostname.endsWith(".cloudflare.com"));
        } catch { return false; }
      });
    return { cloudflareDiagnostic: cloudflareDiagnosticShell && trustedCloudflareLink };
  });
  const status = response?.status() ?? 0;
  const interruption = [408, 425, 429].includes(status) || status >= 500 && status <= 599
    ? `upstream_http_${status}`
    : signals.cloudflareDiagnostic ? "cdn_diagnostic_page" : null;
  if (!interruption) return null;
  const captcha = await inspectCaptcha(page);
  return captcha.status === "SUPPORTED" ? null : interruption;
}

const VISIBLE_FORM_SELECTOR = "form:visible";
const VISIBLE_CONTROL_SELECTOR = ":is(input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]):visible";
const LOOSE_CONTROL_SELECTOR = ":is(input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]):visible:not(form *)";

function hasBrowserDomHandles(page: Page) {
  return typeof (page as { mainFrame?: unknown }).mainFrame === "function"
    && typeof (page as { evaluateHandle?: unknown }).evaluateHandle === "function";
}

async function fillAction(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number], value: string) {
  const target = await targetForAction(page, state, action);
  if (await target.count() !== 1) throw new Error("CURRENT_CONTROL_NOT_UNIQUE");
  if (!(target instanceof BoundControl) && !await isObservedControl(target, state, action.controlId)) throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
  await target.fill(value);
}

/**
 * Whether a positional control locator whose count is already 1 still resolves to the control observed in `state`.
 * One self-contained page read (readCurrentControlIdentity) is compared with the snapshot control's kind and
 * accessible name, the extractor's visibility predicate and the extractor's position for that control
 * (classifyCurrentControlIdentity). It refuses and never selects another index, form or label, and it never retries.
 * This is not DOM identity: two visible controls with the same kind and the same accessible name (both null included)
 * are not distinguished, and the page can still change after the read.
 *
 * A read that throws (a navigation destroyed the context, the page closed, evaluate is unavailable) or that is not a
 * well-formed record is UNREADABLE: it establishes neither identity nor its absence. Its error text never leaves this
 * function; callers see only the verdict. A throw that the browser pool's own isBrowserInfrastructureError recognizes
 * (a protocol error, a closed or disconnected browser) is UNREADABLE_BROWSER instead: still unreadable, plus that one
 * finite category, so the pool can retire the browser as it did when the raw failure reached lease release.
 */
type ObservedControlIdentity = CurrentControlIdentityVerdict | "UNREADABLE_BROWSER";
async function observedControlIdentityWithRead(locator: Locator, state: StructuredPageState, controlId: string | null): Promise<{ verdict: ObservedControlIdentity; tag: string; type: string }> {
  if (!controlId) return { verdict: "MISMATCH", tag: "", type: "" };
  let position: ReturnType<typeof currentControlPosition>;
  try { position = currentControlPosition(state, controlId); } catch { return { verdict: "MISMATCH", tag: "", type: "" }; }
  const { control, surfaceIndex, controlIndex } = position;
  let read: unknown;
  try { read = await locator.evaluate(readCurrentControlIdentity, { surfaceIndex, controlIndex }); } catch (error) {
    return { verdict: isBrowserInfrastructureError(error) ? "UNREADABLE_BROWSER" : "UNREADABLE", tag: "", type: "" };
  }
  const verdict = classifyCurrentControlIdentity(read, control);
  const typed = verdict === "MATCH" ? read as { tag: string; type: string } : { tag: "", type: "" };
  return { verdict, tag: typed.tag, type: typed.type };
}

async function observedControlIdentity(locator: Locator, state: StructuredPageState, controlId: string | null): Promise<ObservedControlIdentity> {
  return (await observedControlIdentityWithRead(locator, state, controlId)).verdict;
}

/**
 * {@link observedControlIdentity} for the callers that act before mutation admission: true on a match, false on an
 * observed mismatch (the caller then refuses permanently or returns its own refusal). An unreadable identity throws the
 * fixed, private-safe CURRENT_CONTROL_IDENTITY_UNREADABLE instead, so the runtime catch keeps the transient class a
 * failing browser read or action had before this check existed, and nothing is acted on. Callers that must not throw
 * (exploration, login name binding) already catch it as a refusal. For UNREADABLE_BROWSER the same fixed error is also
 * marked (markBrowserInfrastructureError: membership only, no property, raw text or cause), so withPooledBrowserContext's
 * lease release still retires the browser, while an ordinary read failure (a navigation) keeps it.
 */
async function isObservedControl(locator: Locator, state: StructuredPageState, controlId: string | null) {
  const verdict = await observedControlIdentity(locator, state, controlId);
  if (verdict === "UNREADABLE") throw new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE");
  if (verdict === "UNREADABLE_BROWSER") throw markBrowserInfrastructureError(new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE"));
  return verdict === "MATCH";
}

const MAX_REGISTRATION_PREFILL_REPAIR_FIELDS = 4;

export async function repairInvalidCredentialPrefill(page: Page, state: StructuredPageState, credential: RegistrationCredentialValues, role: "REGISTRATION" | "LOGIN") {
  const active = state.surfaces.find((surface) => surface.active && surface.role === role);
  if (!active) return false;
  const invalid = state.controls.filter((control) => control.surfaceId === active.surfaceId && credentialValidationBlocked(control));
  if (!invalid.length || invalid.length > MAX_REGISTRATION_PREFILL_REPAIR_FIELDS) return false;
  const planned = invalid.map((control) => {
    const action = state.actions.find((candidate) => candidate.tool === "FILL" && candidate.controlId === control.controlId);
    const combinedLoginIdentifier = role === "LOGIN" && invalidCombinedLoginIdentifierControl(control, action, credential);
    const nativeEmailIdentifier = role === "REGISTRATION" && invalidNativeEmailIdentifierControl(control, action, credential);
    const value = combinedLoginIdentifier || nativeEmailIdentifier ? credential.email : action ? registrationActionValue(action, credential) : null;
    return action && value ? { action, controlId: control.controlId, value } : null;
  });
  if (!planned.every((item): item is { action: StructuredPageState["actions"][number]; controlId: string; value: string } => Boolean(item))) return false;
  // All or nothing: every target is unique and still the observed control before the first repair mutates the page.
  // The page can react to each repair's own keystrokes, so every target is checked again right before its clearing
  // fill and right before its credential is typed. A mismatch stops with no further keystroke; earlier repairs (and the
  // current clear) stay done. On false, login stops and registration stops or takes its next bounded step, whose
  // control actions are identity-checked again before they act. An unreadable identity throws the fixed transient token
  // instead, at the same point and with no further keystroke, as a failing fill or keystroke did before this check.
  const repairs: Array<{ target: ControlTarget; controlId: string; value: string }> = [];
  for (const item of planned) {
    try {
      const target = await targetForAction(page, state, item.action);
      repairs.push({ target, controlId: item.controlId, value: item.value });
    } catch (error) {
      if (error instanceof Error && ["CURRENT_CONTROL_IDENTITY_MISMATCH", "CURRENT_CONTROL_MAPPING_INVALID"].includes(error.message)) return false;
      throw error;
    }
  }
  const stillRepairable = async (repair: { target: ControlTarget; controlId: string }) => {
    if (await repair.target.count() !== 1) return false;
    return repair.target instanceof BoundControl ? repair.target.stillObserved() : isObservedControl(repair.target, state, repair.controlId);
  };
  for (const repair of repairs) if (!await stillRepairable(repair)) return false;
  for (const repair of repairs) {
    if (!await stillRepairable(repair)) return false;
    await repair.target.fill("");
    if (!await stillRepairable(repair)) return false;
    await repair.target.pressSequentially(repair.value, { delay: 10 });
    await repair.target.press("Tab");
  }
  return true;
}

async function clickMutationAction(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number], deadlineAt: number, classifyRegistrationResponse = false) {
  // A request the page tried to send between a label-operated check and this submit (a timer, a handler) was blocked:
  // the page state is not what was admitted, so nothing is clicked.
  if (await releasePreSubmitFence(page) > 0) throw new MutationActionPreparationError("PRE_SUBMIT_REQUEST_BLOCKED");
  let target: ControlTarget;
  try {
    target = await targetForAction(page, state, action);
  } catch (error) {
    if (error instanceof Error && error.message === "CURRENT_CONTROL_IDENTITY_UNREADABLE") throw new MutationActionPreparationError("IDENTITY_UNREADABLE", error);
    if (error instanceof Error && ["CURRENT_CONTROL_MAPPING_INVALID", "CURRENT_CONTROL_IDENTITY_MISMATCH"].includes(error.message)) {
      throw new MutationActionPreparationError("IDENTITY_MISMATCH", error);
    }
    throw error;
  }
  if (await target.count() !== 1) throw new MutationActionPreparationError("CONTROL_NOT_UNIQUE");
  // After admission: a mismatching or unreadable target is refused before either click path as not dispatched.
  // UNREADABLE_BROWSER is IDENTITY_UNREADABLE here, unmarked: every flow's post-admission catch returns a fact, so the
  // pool never saw a post-admission click failure (base) and does not see this refusal either.
  // A native-form registration submit was observed as a native submitter (only those get REGISTRATION_SUBMIT there).
  // The bound element is the same one, but the page may since have changed what it is (type=button, type=reset):
  // then nothing is clicked.
  const surface = state.surfaces.find((candidate) => candidate.surfaceId === state.controls.find((control) => control.controlId === action.controlId)?.surfaceId);
  const nativeSubmitter = action.derivedIntent === "REGISTRATION_SUBMIT" && surface?.commit.kind === "NATIVE_FORM";
  if (target instanceof BoundControl) {
    await target.revalidateForMutation();
    if (nativeSubmitter && !await target.currentNativeSubmitter()) throw new MutationActionPreparationError("SUBMITTER_UNPROVEN");
  } else {
    const checked = await observedControlIdentityWithRead(target, state, action.controlId);
    if (checked.verdict !== "MATCH") throw new MutationActionPreparationError(checked.verdict === "MISMATCH" ? "IDENTITY_MISMATCH" : "IDENTITY_UNREADABLE");
    if (nativeSubmitter && !(["button", "input"].includes(checked.tag) && ["submit", "image"].includes(checked.type))) {
      throw new MutationActionPreparationError("SUBMITTER_UNPROVEN");
    }
  }
  if (!hasCaptchaPostSolveMutationGuards(page)) {
    if (target instanceof BoundControl) {
      await target.revalidateForMutation();
      await target.rawClick();
    } else {
      await target.click();
    }
    return Object.freeze({ dispatchState: "NOT_DISPATCHED" as const, responseStatus: null, responseStatusClass: "NONE" as const, responseSignal: null });
  }
  const ownedJsContract = provenOwnedJsMutationContracts.get(page)?.get(action.actionId) ?? null;
  const contract = await target.evaluate(async (node) => {
    const control = node as HTMLElement & { form?: HTMLFormElement | null; formAction?: string; formMethod?: string; type?: string };
    const form = control.form ?? control.closest("form");
    if (!form) return { ok: false as const, reason: "FORM_MISSING" as const };
    const type = String(control.type ?? control.getAttribute("type") ?? "submit").toLowerCase();
    if (!control.matches("button,input") || type !== "submit" && type !== "image") return { ok: false as const, reason: "SUBMITTER_UNPROVEN" as const };
    const expectedUrl = control.hasAttribute("formaction")
      ? new URL(control.getAttribute("formaction") || location.href, location.href).href
      : form.action || new URL(form.getAttribute("action") || location.href, location.href).href;
    const expectedMethod = control.hasAttribute("formmethod")
      ? String(control.getAttribute("formmethod") || "get").toUpperCase()
      : String(form.method || form.getAttribute("method") || "get").toUpperCase();
    const enctype = String(form.enctype || form.getAttribute("enctype") || "application/x-www-form-urlencoded").toLowerCase();
    if (expectedMethod !== "GET" && expectedMethod !== "HEAD"
      && !["application/x-www-form-urlencoded", "multipart/form-data"].includes(enctype)) return { ok: false as const, reason: "ENCTYPE_UNSUPPORTED" as const };
    const submitter = node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node : undefined;
    const body = new URLSearchParams();
    const entries: Array<readonly [string, string]> = [];
    let serializable = true;
    new FormData(form, submitter).forEach((value, name) => {
      if (typeof value !== "string" || entries.length >= 256) serializable = false;
      else {
        const normalized: readonly [string, string] = [name.replace(/\r\n|\r|\n/gu, "\r\n"), value.replace(/\r\n|\r|\n/gu, "\r\n")];
        body.append(normalized[0], normalized[1]);
        entries.push(normalized);
      }
    });
    if (node instanceof HTMLInputElement && node.type.toLowerCase() === "image" && node.name) {
      const normalizedName = node.name.replace(/\r\n|\r|\n/gu, "\r\n");
      if (!body.has(`${normalizedName}.x`)) { body.append(`${normalizedName}.x`, "0"); entries.push([`${normalizedName}.x`, "0"]); }
      if (!body.has(`${normalizedName}.y`)) { body.append(`${normalizedName}.y`, "0"); entries.push([`${normalizedName}.y`, "0"]); }
    }
    if (!serializable) return { ok: false as const, reason: "FORM_DATA_NON_SERIALIZABLE" as const };
    if (expectedMethod === "GET" || expectedMethod === "HEAD") {
      const targetUrl = new URL(expectedUrl);
      targetUrl.search = body.toString();
      return { ok: true as const, expectedUrl: targetUrl.href, expectedMethod, expectedPostData: "", expectedBodyFormDigest: null };
    }
    if (enctype === "multipart/form-data") {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(entries)));
      const expectedBodyFormDigest = `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      return { ok: true as const, expectedUrl, expectedMethod, expectedPostData: null, expectedBodyFormDigest };
    }
    return { ok: true as const, expectedUrl, expectedMethod, expectedPostData: body.toString(), expectedBodyFormDigest: null };
  }).catch((error) => { throw new MutationActionPreparationError("CONTRACT_INSPECTION_FAILED", error); });
  if (!ownedJsContract && !contract.ok) throw new MutationActionPreparationError(contract.reason);
  const exactContract = ownedJsContract ? { ...ownedJsContract, expectedBodyFormDigest: null } : (contract.ok ? {
    expectedUrl: contract.expectedUrl,
    expectedMethod: contract.expectedMethod,
    expectedBodyDigest: contract.expectedPostData === null ? null : captchaMutationBodyDigest(contract.expectedPostData),
    expectedBodyFormDigest: contract.expectedBodyFormDigest,
  } : null);
  if (!exactContract) throw new MutationActionPreparationError("CONTRACT_INSPECTION_FAILED");
  const result = await runCaptchaPostSolveCanonicalActionWithReceipt(page, {
    kind: "MUTATION",
    expectedUrl: exactContract.expectedUrl,
    expectedMethod: exactContract.expectedMethod,
    ...(exactContract.expectedBodyDigest ? { expectedBodyDigest: exactContract.expectedBodyDigest } : {}),
    ...(exactContract.expectedBodyFormDigest ? { expectedBodyFormDigest: exactContract.expectedBodyFormDigest } : {}),
    allowFollowupReadNavigation: true,
    deadlineAt,
    ...(classifyRegistrationResponse ? { classifyPrimaryResponse: classifyRegistrationMutationResponse } : {}),
  }, async () => {
    try {
      if (target instanceof BoundControl) {
        // One page call: the identity check and the native click, so nothing can change in between.
        if (!await target.clickIfStillObserved(nativeSubmitter)) throw new MutationActionPreparationError("IDENTITY_MISMATCH");
      } else {
        await target.evaluate((node) => {
          if (!(node instanceof HTMLElement)) throw new Error("CURRENT_CONTROL_NOT_HTML_ELEMENT");
          node.click();
        });
      }
    } catch (error) {
      if (error instanceof MutationActionPreparationError) throw error;
      if (!/Execution context was destroyed|navigation|Target page, context or browser has been closed/iu.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  });
  return result.receipt;
}

export async function tryReadonlyExplorationClick(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number], deadlineAt?: number) {
  try {
    const target = await targetForAction(page, state, action);
    if (await target.count() !== 1 || !(target instanceof BoundControl) && !await isObservedControl(target, state, action.controlId)) return false;
    const beforeUrl = typeof page.url === "function" ? page.url() : null;
    const expectedUrl = typeof (target as ControlTarget & { evaluate?: Locator["evaluate"] }).evaluate === "function" ? await target.evaluate((node) => {
      const anchor = node instanceof HTMLAnchorElement ? node : node.closest<HTMLAnchorElement>("a[href]");
      if (anchor) {
        const rawHref = anchor.getAttribute("href")?.trim() ?? "";
        if (!rawHref || rawHref === "#" || /^javascript:/iu.test(rawHref)) return null;
        const nextUrl = new URL(rawHref, location.href);
        const current = new URL(location.href);
        const sameDocument = nextUrl.origin === current.origin && nextUrl.pathname === current.pathname
          && nextUrl.search === current.search;
        return sameDocument ? null : nextUrl.href;
      }
      const control = node as HTMLElement & { type?: string };
      const type = String(control.type ?? control.getAttribute("type") ?? "").toLowerCase();
      if (!control.matches("button,input") || type !== "submit" && type !== "image") return null;
      const form = node.closest("form");
      if (!(form instanceof HTMLFormElement)) return null;
      const nextUrl = new URL(form.action || form.getAttribute("action") || location.href, location.href);
      if (String(form.method || "get").toUpperCase() === "GET") {
        const body = new URLSearchParams();
        const submitter = node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node : undefined;
        let serializable = true;
        new FormData(form, submitter).forEach((value, name) => {
          if (typeof value !== "string") serializable = false;
          else body.append(name.replace(/\r\n|\r|\n/gu, "\r\n"), value.replace(/\r\n|\r|\n/gu, "\r\n"));
        });
        if (!serializable) return null;
        nextUrl.search = body.toString();
      }
      return nextUrl.href;
    }) : null;
    await runCaptchaPostSolveCanonicalAction(
      page,
      { kind: "READ_NAVIGATION", ...(expectedUrl ? { expectedUrl } : {}), ...(deadlineAt ? { deadlineAt } : {}) },
      () => target.click({ timeout: 5_000 }),
    );
    if (!expectedUrl && beforeUrl) {
      const before = new URL(beforeUrl);
      const after = new URL(page.url());
      if (before.origin !== after.origin || before.pathname !== after.pathname || before.search !== after.search) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function selectCurrentOption(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number]) {
  if (action.tool !== "SELECT_OPTION" || !action.selection) throw new Error("SELECT_OPTION_BINDING_REQUIRED");
  const target = await targetForAction(page, state, action);
  if (await target.count() !== 1) throw new Error("CURRENT_CONTROL_NOT_UNIQUE");
  if (!(target instanceof BoundControl) && !await isObservedControl(target, state, action.controlId)) throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
  const options = await target.evaluate((node) => node instanceof HTMLSelectElement && !node.multiple
    ? Array.from(node.options).filter((option) => !option.disabled && !option.parentElement?.matches("optgroup[disabled]")).map((option) => ({ label: option.label, value: option.value })) : []);
  const matching = options.filter((option) => `sha256:${createHash("sha256").update(JSON.stringify(option.value)).digest("hex")}` === action.selection!.valueHash && toSafeAccessibleName(option.label) === action.selection!.label);
  if (matching.length !== 1) throw new Error("SELECT_OPTION_NOT_CURRENT");
  await target.selectOption(matching[0]!.value);
  if (await target.inputValue() !== matching[0]!.value) throw new Error("SELECT_OPTION_NOT_APPLIED");
}

async function checkAction(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number]) {
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  if (control?.capabilities?.includes("CHECK_VIA_LABEL")) return checkThroughLabel(page, state, control);
  const target = await targetForAction(page, state, action);
  if (await target.count() !== 1) throw new Error("CURRENT_CONTROL_NOT_UNIQUE");
  if (!(target instanceof BoundControl) && !await isObservedControl(target, state, action.controlId)) throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
  if (!await target.isChecked()) await target.check();
}

/**
 * A styled checkbox (CHECK_VIA_LABEL): the input is not visible, so it is checked the way a person does it, by a real
 * pointer click on a plain-text point of its one visible label (never on a link or another control inside it). The
 * checkbox is found with the extractor's own rule, and must still carry the observed label text; the click is refused
 * unless the point hits the label itself, and it counts only if the checkbox is then checked and the page did not
 * navigate. Anything else abstains: nothing is clicked.
 */
async function checkThroughLabel(page: Page, state: StructuredPageState, control: StructuredPageState["controls"][number]) {
  if (typeof (page as { mainFrame?: unknown }).mainFrame !== "function" || typeof (page as { route?: unknown }).route !== "function") throw new Error("CHECK_VIA_LABEL_UNSUPPORTED");
  const surfaceIndex = state.surfaces.findIndex((surface) => surface.surfaceId === control.surfaceId);
  const styled = state.controls.filter((candidate) => candidate.surfaceId === control.surfaceId && candidate.capabilities?.includes("CHECK_VIA_LABEL"));
  const position = styled.findIndex((candidate) => candidate.controlId === control.controlId);
  if (!control.surfaceId || surfaceIndex < 0 || position < 0 || !control.accessibleName) throw new Error("CURRENT_CONTROL_MAPPING_INVALID");
  const arg: LabelOperatedCheckboxArg = { surfaceIndex, position, name: control.accessibleName, click: true };
  const before = page.url();
  let opened = 0;
  const onPage = () => { opened += 1; };
  const target = await page.evaluate(labelOperatedCheckbox, arg);
  if (!target) throw new Error("CHECK_VIA_LABEL_ABSTAINED");
  if (target.checked) return;
  // The point is computed twice, the second time with the label already scrolled into view: only a point that did not
  // move, and still hits the label's plain text, is clicked. The same page call arms a hit-target guard: from then until
  // it is disarmed, a pointer event whose target is not the label's plain text (or its own checkbox, which the label's
  // activation clicks) is cancelled before the page sees it, so an element put over the point, or around the label, in
  // the gap before the mouse click is never activated.
  const guard = randomUUID();
  const settled = await page.evaluate(labelOperatedCheckbox, { ...arg, guard });
  if (!target.point || !settled?.point || Math.abs(settled.point.x - target.point.x) > 1 || Math.abs(settled.point.y - target.point.y) > 1) {
    await page.evaluate(disarmLabelClickGuard, guard).catch(() => undefined);
    throw new Error("CHECK_VIA_LABEL_ABSTAINED");
  }
  // The pre-submit fence (holdPreSubmitFence) covers what the event guard cannot: the page's own handler for a click on
  // the label's text, now or later (a script that submits the form, an XHR or fetch POST, a timer). It is held from
  // here until the registration submit; during the click and its settle it also refuses every navigation.
  let fence: PreSubmitFence;
  try { fence = await holdPreSubmitFence(page); } catch {
    await page.evaluate(disarmLabelClickGuard, guard).catch(() => undefined);
    throw new Error("CHECK_VIA_LABEL_ABSTAINED");
  }
  const blockedBefore = fence.blocked;
  page.context().on("page", onPage);
  let after: Awaited<ReturnType<typeof labelOperatedCheckbox>>;
  let clickGuard: Awaited<ReturnType<typeof disarmLabelClickGuard>> | undefined;
  try {
    fence.clickWindow = true;
    // At most one label-operated click per page (a consent click is never repeated, not even for a box the page
    // unticked); the mark also makes every later outcome of this registration UNCERTAIN or a non-retry stop.
    if (labelOperatedClickPages.has(page)) throw new Error("CHECK_VIA_LABEL_REPEAT_REFUSED");
    labelOperatedClickPages.add(page);
    await page.mouse.click(settled.point.x, settled.point.y);
    clickGuard = await page.evaluate(disarmLabelClickGuard, guard);
    // A window opened by the click is registered asynchronously: give it a moment to appear before judging.
    if (typeof page.waitForTimeout === "function") await page.waitForTimeout(300);
    after = await page.evaluate(labelOperatedCheckbox, { ...arg, click: false });
  } catch (error) {
    if (error instanceof Error && error.message === "CHECK_VIA_LABEL_REPEAT_REFUSED") throw error;
    // Once the click may have happened, any failure (a navigation it started, a closed page) is a deterministic stop:
    // never a transient error that would lead to clicking again.
    throw new Error("CHECK_VIA_LABEL_NOT_CONFIRMED");
  } finally {
    fence.clickWindow = false;
    page.context().off("page", onPage);
    if (!clickGuard) await page.evaluate(disarmLabelClickGuard, guard).catch(() => undefined);
  }
  // Exactly this checkbox changed (every other checkbox of the form is as it was), no navigation and no new window.
  const othersUnchanged = Boolean(after) && after!.others.length === settled.others.length && after!.others.every((checked, index) => checked === settled.others[index]);
  if (fence.blocked > blockedBefore || !clickGuard?.armed || clickGuard.intercepted || page.url() !== before || opened > 0 || !after?.checked || !othersUnchanged) throw new Error("CHECK_VIA_LABEL_NOT_CONFIRMED");
}

type LabelOperatedCheckboxArg = { surfaceIndex: number; position: number; name: string; click: boolean; guard?: string };

/** Pages on which a label-operated (consent) click has been made. */
const labelOperatedClickPages = new WeakSet<Page>();

/**
 * Held from a label-operated check until the registration submit: checking a box sends nothing, and nothing but the
 * admitted submit may send the form. Every request of this page that carries a body or is not GET/HEAD is aborted
 * before it leaves the browser, and so is every main-frame navigation the runtime did not start itself (a client-step
 * click); during the label click (clickWindow) every navigation. A blocked request of the
 * page's own origin, or a blocked navigation, is counted: the check is then not confirmed, and the submit is not
 * started. Blocked requests to other origins (analytics beacons) are aborted but not counted. It is released just
 * before the registration submit is clicked (releasePreSubmitFence), so the page's own submit handler (an AJAX form)
 * still works then.
 */
type PreSubmitFence = { blocked: number; clickWindow: boolean; runtimeNavigation: boolean; handler: (route: Route) => Promise<void> };
const preSubmitFences = new WeakMap<Page, PreSubmitFence>();
async function holdPreSubmitFence(page: Page): Promise<PreSubmitFence> {
  const held = preSubmitFences.get(page);
  if (held) return held;
  const origin = new URL(page.url()).origin;
  const fence: PreSubmitFence = {
    blocked: 0,
    clickWindow: false,
    runtimeNavigation: false,
    handler: async (route: Route) => {
      const request = route.request();
      let navigation = true;
      let mainFrame = true;
      try { navigation = request.isNavigationRequest(); mainFrame = request.frame() === page.mainFrame(); } catch { /* unknown: treated as a main-frame navigation */ }
      const mutating = !["GET", "HEAD"].includes(request.method().toUpperCase()) || request.postDataBuffer() !== null;
      // Navigations: every one during the label click (an iframe over the point included); a main-frame one at any
      // time while the fence is held, except the runtime's own client-step click.
      const refusedNavigation = navigation && (fence.clickWindow || mainFrame && !fence.runtimeNavigation);
      if (!mutating && !refusedNavigation) return route.fallback();
      let sameOrigin = true;
      try { sameOrigin = new URL(request.url()).origin === origin; } catch { /* unknown: counted */ }
      if (sameOrigin || navigation) fence.blocked += 1;
      await route.abort("blockedbyclient").catch(() => undefined);
    },
  };
  await page.route("**/*", fence.handler);
  preSubmitFences.set(page, fence);
  return fence;
}
function preSubmitFenceBlocked(page: Page) { return preSubmitFences.get(page)?.blocked ?? 0; }
/** Releases the pre-submit fence, if one is held, and returns how many counted requests it blocked. */
async function releasePreSubmitFence(page: Page) {
  const fence = preSubmitFences.get(page);
  if (!fence) return 0;
  preSubmitFences.delete(page);
  await page.unroute("**/*", fence.handler).catch(() => undefined);
  return fence.blocked;
}

/** In the page: removes the hit-target guard armed by labelOperatedCheckbox and reports whether it was armed and whether
 * it cancelled any event (either one means the click did not land only on the label). */
function disarmLabelClickGuard(guard: string) {
  const store = window as unknown as Record<string, { disarm(): boolean } | undefined>;
  const armed = store[guard];
  if (!armed) return { armed: false, intercepted: false };
  delete store[guard];
  return { armed: true, intercepted: armed.disarm() };
}

/**
 * In the page, self-contained: the extractor's styled-checkbox rule (browser-structured-page-state.ts, labelOperated),
 * the observed identity (its one label's text is the observed accessible name), and, with click, a hit-tested point.
 */
function labelOperatedCheckbox(arg: LabelOperatedCheckboxArg) {
  const visible = (node: Element) => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
  };
  const blocked = (node: Element) => Boolean(node.closest("[inert], [aria-disabled='true'], fieldset[disabled]"));
  const LABEL_INTERACTIVE = "a, area, button, input, select, textarea, summary, [role=link], [role=button], [role=checkbox], [role=switch], [role=menuitem], [role=tab], [onclick], [contenteditable]";
  const plainText = (label: Element) => {
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement?.closest(LABEL_INTERACTIVE);
      if (!node.textContent?.trim() || owner && label.contains(owner)) continue;
      nodes.push(node as Text);
    }
    return nodes;
  };
  const rects = (node: Text) => { const range = document.createRange(); range.selectNodeContents(node); return Array.from(range.getClientRects()).filter((rect) => rect.width >= 4 && rect.height >= 4); };
  const form = Array.from(document.querySelectorAll("form")).filter(visible).slice(0, 16)[arg.surfaceIndex];
  if (!form) return null;
  const styled = Array.from(form.querySelectorAll("input[type=checkbox]")).filter((node) => {
    const input = node as HTMLInputElement;
    if (input.disabled || visible(input) || blocked(input)) return false;
    const labels = Array.from(input.labels ?? []);
    const label = labels[0];
    return labels.length === 1 && !!label && form.contains(label) && visible(label) && !blocked(label) && !label.closest(LABEL_INTERACTIVE)
      && Array.from(label.querySelectorAll("input, select, textarea, button, [role=button], [role=checkbox], [role=switch]")).every((inner) => inner === input)
      && plainText(label).some((text) => rects(text).length > 0);
  }).slice(0, 4) as HTMLInputElement[];
  const input = styled[arg.position];
  if (!input) return null;
  const others = Array.from(form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).filter((box) => box !== input).map((box) => box.checked);
  const label = input.labels![0]!;
  // The extractor's label name: collapsed, NFKC and bounded like toSafeAccessibleName (a redacted name never matches:
  // such a label abstains).
  const text = [...[...(label.textContent ?? "").replace(/\s+/gu, " ").trim()].slice(0, 256).join("").normalize("NFKC").replace(/\s+/gu, " ").trim()].slice(0, 96).join("").trim();
  if (text !== arg.name || input.getAttribute("aria-label") || input.getAttribute("placeholder") || input.getAttribute("title")) return null;
  if (input.checked || !arg.click) return { checked: input.checked, point: null, others };
  label.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" as ScrollBehavior });
  for (const node of plainText(label)) {
    for (const rect of rects(node)) {
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit && label.contains(hit) && !hit.closest(LABEL_INTERACTIVE)) {
        if (arg.guard) {
          let intercepted = false;
          const events = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "contextmenu"];
          const check = (event: Event) => {
            const at = event.target;
            if (at === input) return;
            if (at instanceof Element && label.isConnected && label.contains(at) && !at.closest(LABEL_INTERACTIVE)) return;
            intercepted = true;
            event.preventDefault();
            event.stopImmediatePropagation();
          };
          for (const type of events) window.addEventListener(type, check, true);
          Object.defineProperty(window, arg.guard, { configurable: true, enumerable: false, value: {
            disarm() { for (const type of events) window.removeEventListener(type, check, true); return intercepted; },
          } });
        }
        return { checked: false, point: { x, y }, others };
      }
    }
  }
  return null;
}

export function locatorForAction(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number]): Locator {
  if (!action.controlId) throw new Error("CURRENT_CONTROL_REQUIRED");
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  if (!control) throw new Error("CURRENT_CONTROL_REQUIRED");
  if (!control.surfaceId) {
    if (action.tool !== "CLICK" || action.derivedIntent !== "NON_MUTATING_CONTROL") throw new Error("CURRENT_SURFACE_REQUIRED");
  }
  return locatorForControl(page, state, control.controlId);
}

function locatorForControl(page: Page, state: StructuredPageState, controlId: string): Locator {
  const { surfaceIndex, controlIndex } = currentControlPosition(state, controlId);
  if (surfaceIndex === null) return page.locator(LOOSE_CONTROL_SELECTOR).nth(controlIndex);
  return page.locator(VISIBLE_FORM_SELECTOR).nth(surfaceIndex).locator(VISIBLE_CONTROL_SELECTOR).nth(controlIndex);
}

export async function targetForAction(page: Page, state: StructuredPageState, action: StructuredPageState["actions"][number]): Promise<ControlTarget> {
  if (!action.controlId) throw new Error("CURRENT_CONTROL_REQUIRED");
  const control = state.controls.find((candidate) => candidate.controlId === action.controlId);
  if (!control) throw new Error("CURRENT_CONTROL_REQUIRED");
  if (!control.surfaceId) {
    if (action.tool !== "CLICK" || action.derivedIntent !== "NON_MUTATING_CONTROL") throw new Error("CURRENT_SURFACE_REQUIRED");
  }
  return targetForControl(page, state, control.controlId);
}

async function targetForControl(page: Page, state: StructuredPageState, controlId: string): Promise<ControlTarget> {
  const { control, surfaceIndex, controlIndex } = currentControlPosition(state, controlId);
  if (!hasBrowserDomHandles(page)) {
    return surfaceIndex === null
      ? page.locator(LOOSE_CONTROL_SELECTOR).nth(controlIndex)
      : page.locator(VISIBLE_FORM_SELECTOR).nth(surfaceIndex).locator(VISIBLE_CONTROL_SELECTOR).nth(controlIndex);
  }
  return bindObservedControl(page, surfaceIndex, controlIndex, control);
}

/** The observed control and its positional indexes in `state`: the form among state.surfaces (null for a loose
 * control) and the control among the controls of that form (or among the loose controls). */
function currentControlPosition(state: StructuredPageState, controlId: string) {
  const control = state.controls.find((candidate) => candidate.controlId === controlId);
  if (!control) throw new Error("CURRENT_CONTROL_REQUIRED");
  if (!control.surfaceId) {
    const controlIndex = state.controls.filter((candidate) => !candidate.surfaceId).findIndex((candidate) => candidate.controlId === control.controlId);
    if (controlIndex < 0) throw new Error("CURRENT_CONTROL_MAPPING_INVALID");
    return { control, surfaceIndex: null, controlIndex };
  }
  // A styled checkbox is not among the visible controls: it is never located, and only checkThroughLabel acts on it.
  // The visible controls are indexed without it (the extractor appends styled checkboxes after them).
  if (control.capabilities?.includes("CHECK_VIA_LABEL")) throw new Error("CURRENT_CONTROL_MAPPING_INVALID");
  const surfaceIndex = state.surfaces.findIndex((surface) => surface.surfaceId === control.surfaceId);
  const controlIndex = state.controls.filter((candidate) => candidate.surfaceId === control.surfaceId && !candidate.capabilities?.includes("CHECK_VIA_LABEL"))
    .findIndex((candidate) => candidate.controlId === control.controlId);
  if (surfaceIndex < 0 || controlIndex < 0) throw new Error("CURRENT_CONTROL_MAPPING_INVALID");
  return { control, surfaceIndex, controlIndex };
}

/** What an action may do with a located control; a Playwright Locator (test doubles) or a bound element. */
export type ControlTarget = Locator | BoundControl;

type BoundControlIdentity = { surfaceIndex: number | null; index: number; kind: string };

/**
 * On a real browser page, binds the exact DOM element observed by the extractor (using the extractor's own visibility
 * rule rather than Playwright's `:visible`, which counts `opacity:0` and `aria-hidden` controls such as visually-hidden
 * styled checkboxes) and verifies its current identity via `readCurrentControlIdentity` + `classifyCurrentControlIdentity`.
 */
async function bindObservedControl(page: Page, surfaceIndex: number | null, index: number, control: StructuredPageState["controls"][number]): Promise<BoundControl> {
  let handle: ElementHandle<Element> | null = null;
  let read: unknown;
  try {
    handle = (await page.evaluateHandle(observedControlElement, { surfaceIndex, index })).asElement();
    if (handle) read = await handle.evaluate(readCurrentControlIdentity, { surfaceIndex, controlIndex: index });
  } catch (error) {
    throw isBrowserInfrastructureError(error)
      ? markBrowserInfrastructureError(new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE"))
      : new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE");
  }
  const verdict = handle ? classifyCurrentControlIdentity(read, control) : "MISMATCH";
  if (verdict === "UNREADABLE") throw new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE");
  if (!handle || verdict !== "MATCH") throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
  return new BoundControl(handle, { surfaceIndex, index, kind: control.kind });
}

class BoundControl {
  constructor(private readonly handle: ElementHandle<Element>, private readonly identity: BoundControlIdentity) {}
  async stillObserved() {
    let ok: unknown;
    try { ok = await this.handle.evaluate(stillObservedControl, { ...this.identity, atIndex: false }); } catch (error) {
      throw isBrowserInfrastructureError(error)
        ? markBrowserInfrastructureError(new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE"))
        : new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE");
    }
    if (typeof ok !== "boolean") throw new Error("CURRENT_CONTROL_IDENTITY_UNREADABLE");
    return ok;
  }
  private async revalidate() {
    if (!await this.stillObserved()) throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
  }
  async revalidateForMutation() {
    try { await this.revalidate(); } catch (error) {
      if (error instanceof Error && error.message === "CURRENT_CONTROL_IDENTITY_UNREADABLE") throw new MutationActionPreparationError("IDENTITY_UNREADABLE", error);
      throw new MutationActionPreparationError("IDENTITY_MISMATCH", error);
    }
  }
  async currentNativeSubmitter() {
    try {
      return Boolean(await this.handle.evaluate(stillObservedControl, { ...this.identity, atIndex: false, nativeSubmitter: true }));
    } catch (error) {
      throw new MutationActionPreparationError("IDENTITY_UNREADABLE", error);
    }
  }
  /**
   * The native click, only if the bound element is still the observed control, in one page call. false means the check
   * failed and nothing was clicked. A rejected page call (a navigation the click itself may have started) is NOT turned
   * into false: it propagates to the caller's navigation handling, because the click may already have happened.
   */
  async clickIfStillObserved(nativeSubmitter = false) {
    return this.handle.evaluate(stillObservedControl, { ...this.identity, atIndex: false, click: true, nativeSubmitter });
  }
  async rawClick(options?: Parameters<Locator["click"]>[0]) { await this.handle.click(options as Parameters<ElementHandle["click"]>[0]); }
  async count() { return await this.handle.evaluate((element) => element.isConnected).catch(() => false) ? 1 : 0; }
  async fill(value: string) { await this.revalidate(); await this.handle.fill(value); }
  async click(options?: Parameters<Locator["click"]>[0]) { await this.revalidate(); await this.handle.click(options as Parameters<ElementHandle["click"]>[0]); }
  async check() { await this.revalidate(); await this.handle.check(); }
  async isChecked() { await this.revalidate(); return this.handle.isChecked(); }
  async pressSequentially(text: string, options?: { delay?: number }) { await this.revalidate(); await this.handle.type(text, options); }
  async press(key: string) { await this.revalidate(); await this.handle.press(key); }
  async inputValue() { await this.revalidate(); return this.handle.inputValue(); }
  selectOption = (async (values: unknown, options?: unknown) => {
    await this.revalidate();
    return this.handle.selectOption(values as never, options as never);
  }) as unknown as Locator["selectOption"];
  evaluate = (async (pageFunction: unknown, arg?: unknown) => {
    await this.revalidate();
    return this.handle.evaluate(pageFunction as never, arg as never);
  }) as unknown as Locator["evaluate"];
}

// In the page, self-contained (Playwright serializes these functions): the extractor's visibility rule and control
// lists (visible forms, then each form's visible controls; or the loose visible controls).
function observedControlElement(arg: { surfaceIndex: number | null; index: number }): Element | null {
  const visible = (node: Element) => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
  };
  const selector = "input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]";
  if (arg.surfaceIndex === null) return Array.from(document.querySelectorAll(selector)).filter((node) => !node.closest("form") && visible(node)).slice(0, 96)[arg.index] ?? null;
  const form = Array.from(document.querySelectorAll("form")).filter(visible).slice(0, 16)[arg.surfaceIndex];
  return form ? Array.from(form.querySelectorAll(selector)).filter(visible).slice(0, 96)[arg.index] ?? null : null;
}

function stillObservedControl(located: Element, arg: BoundControlIdentity & { atIndex: boolean; click?: boolean; nativeSubmitter?: boolean }) {
  const visible = (node: Element) => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
  };
  const selector = "input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]";
  if (!located.isConnected || !visible(located)) return false;
  // Form ownership: the observed form (or none, for a loose control), still at its observed position among forms.
  const forms = Array.from(document.querySelectorAll("form")).filter(visible).slice(0, 16);
  const owner = located.closest("form");
  if (arg.surfaceIndex === null ? owner !== null : !owner || forms[arg.surfaceIndex] !== owner) return false;
  // At binding: exactly the observed position. Later: the same bound element, wherever it is now.
  if (arg.atIndex) {
    const list = arg.surfaceIndex === null ? Array.from(document.querySelectorAll(selector)).filter((node) => !node.closest("form") && visible(node))
      : Array.from(owner!.querySelectorAll(selector)).filter(visible);
    if (list.slice(0, 96)[arg.index] !== located) return false;
  }
  const element = located as HTMLElement & { type?: string };
  const type = String(element.type ?? element.getAttribute("type") ?? "").toLowerCase();
  const role = String(element.getAttribute("role") ?? "").toLowerCase();
  const tag = element.tagName.toLowerCase();
  const kind = type === "checkbox" || role === "checkbox" ? "CHECKBOX" : tag === "select" || role === "combobox" ? "SELECT"
    : tag === "button" || role === "button" || ["submit", "button"].includes(type) ? "BUTTON" : tag === "a" ? "LINK" : "INPUT";
  if (kind !== arg.kind) return false;
  if (arg.nativeSubmitter && !(located.matches("button, input") && ["submit", "image"].includes(type))) return false;
  // With click: the native click happens here, in the same page call as the checks, only when they all passed.
  if (arg.click) (located as HTMLElement).click();
  return true;
}

async function refreshProvenPlacementState(page: Page, state: StructuredPageState, planned: StructuredPageState["actions"], target: LoadedClaim["execution"]["targetLink"]) {
  const proven = parseWorkerStructuredPageState(state);
  const filled = new Set<string>();
  for (const action of planned.filter((candidate) => candidate.tool === "FILL")) {
    if (!action.controlId) throw new Error("PLACEMENT_FILL_CONTROL_REQUIRED");
    const expected = action.valueRef === "WEBSITE" ? target.url
      : action.valueRef === "PLACEMENT_CONTENT" ? renderPlacementContent(target)
        : action.valueRef === "DISPLAY_NAME" || action.valueRef === "WEBSITE_TITLE" ? placementDisplayName(target) : null;
    if (!expected) throw new Error("PLACEMENT_FILL_NOT_CURRENT");
    const controlTarget = await targetForControl(page, proven, action.controlId);
    if (await controlTarget.count() !== 1) throw new Error("CURRENT_CONTROL_NOT_UNIQUE");
    // A shifted node's value must not mark the observed control SATISFIED.
    if (!(controlTarget instanceof BoundControl) && !await isObservedControl(controlTarget, proven, action.controlId)) throw new Error("CURRENT_CONTROL_IDENTITY_MISMATCH");
    if (!await controlTarget.evaluate((element, value) => "value" in element && String((element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value) === value, expected)) {
      throw new Error("PLACEMENT_FILL_NOT_CURRENT");
    }
    filled.add(action.controlId);
  }
  const controls = proven.controls.map((control) => filled.has(control.controlId) ? { ...control, completion: "SATISFIED" as const } : control);
  const surfaces = proven.surfaces.map((surface) => {
    const required = controls.filter((control) => control.surfaceId === surface.surfaceId && control.required);
    const satisfied = required.filter((control) => ["SATISFIED", "CHECKED"].includes(control.completion)).length;
    const blocking = Math.max(0, required.length - satisfied);
    return { ...surface, readiness: { ...surface.readiness, required: required.length, satisfied, blocking, commitAvailable: !["NONE", "UNKNOWN"].includes(surface.commit.kind) && blocking === 0 } };
  });
  const { hashes: _hashes, ...withoutHashes } = proven;
  const body = { ...withoutHashes, controls, surfaces };
  return parseWorkerStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, runtimeFamilyFingerprint(body)) });
}

async function currentAccountEvidence(page: Page) {
  const snapshot = await page.evaluate(() => {
    const visible = (node: Element) => { const style = getComputedStyle(node as HTMLElement); const box = (node as HTMLElement).getBoundingClientRect(); return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0; };
    const passwordVisible = Array.from(document.querySelectorAll('input[type="password"]')).some(visible);
    const logoutVisible = Array.from(document.querySelectorAll('a[href*="logout" i], form[action*="logout" i], a[href*="signout" i], form[action*="signout" i], [aria-label*="log out" i], [aria-label*="sign out" i]')).some(visible);
    return { passwordVisible, logoutVisible, path: location.pathname };
  });
  if (snapshot.passwordVisible || snapshot.logoutVisible) return snapshot.logoutVisible && !snapshot.passwordVisible;
  if (!/^\/(?:account|dashboard|settings|profile|user|users|member|members|home)(?:\/|$)/iu.test(snapshot.path)) return false;
  const cookies = await page.context().cookies(page.url()).catch(() => []);
  return cookies.some((cookie) => /(?:^|[_-])(?:sid|session(?:id)?|sess(?:ion)?(?:id)?|phpsessid|auth(?:entication)?|login|logged|user|member|account|jwt|token)(?:$|[_-])/iu.test(cookie.name));
}

async function verificationEvidencePresent(page: Page) {
  return page.evaluate(() => Boolean(document.querySelector('input[autocomplete="one-time-code"], input[name*="verification" i], input[name*="otp" i], [data-verification-required="true"]')) || /verify|activate|confirm/i.test(location.pathname));
}

export async function genericRegistrationCompletionEvidence(page: Page, registrationUrl: string) {
  const snapshot = await page.evaluate(() => {
    const visible = (node: Element) => {
      const style = getComputedStyle(node as HTMLElement);
      const box = (node as HTMLElement).getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && box.width > 0 && box.height > 0;
    };
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/gu, " ").trim();
    const forms = Array.from(document.querySelectorAll("form")).filter(visible) as HTMLFormElement[];
    const formLabel = (form: HTMLFormElement) => normalize(`${form.action} ${form.id} ${form.className} ${Array.from(form.querySelectorAll("button,input[type='submit']")).map((node) => `${node.textContent ?? ""} ${node.getAttribute("value") ?? ""}`).join(" ")}`).toLowerCase();
    const registrationForm = forms.find((form) => {
      const passwords = form.querySelectorAll('input[type="password"]').length;
      return passwords >= 2 || passwords > 0 && /sign.?up|register|join|create.?account|new.?account/iu.test(formLabel(form));
    });
    const loginForm = !registrationForm ? forms.find((form) => form.querySelector('input[type="password"]') && /log.?in|sign.?in|authenticate/iu.test(formLabel(form))) : undefined;
    const statusSelector = "[role='status'], [role='alert'], [aria-live], .success, .alert-success, .message, .notice, .notification, [class*='success' i], [class*='complete' i], [class*='welcome' i]";
    const successMessages = Array.from(document.querySelectorAll(statusSelector)).filter(visible)
      .map((node) => normalize(node.textContent)).filter((value) => value.length > 0 && value.length <= 500).slice(0, 8);
    const accountNavigation = Array.from(document.querySelectorAll("a,button,[role='button'],nav,header")).filter(visible)
      .map((node) => normalize(`${node.textContent ?? ""} ${node.getAttribute("href") ?? ""}`).toLowerCase())
      .filter((value) => /\b(?:log.?out|sign.?out|my account|account settings|profile|my profile|dashboard)\b|\/(?:logout|signout|profile|account|dashboard)(?:\/|$)/iu.test(value)).slice(0, 8);
    const pageText = normalize(document.body?.innerText).toLowerCase().slice(0, 50_000);
    const captchaSelector = ["iframe[src*='captcha']", "iframe[src*='recaptcha']", "iframe[src*='hcaptcha']", ".g-recaptcha", ".h-captcha", ".cf-turnstile", "[class*='captcha' i]", "[id*='captcha' i]"]
      .find((selector) => Array.from(document.querySelectorAll(selector)).some(visible));
    const authenticatedSignal = accountNavigation.find((value) => /log.?out|sign.?out|\/logout|\/signout/iu.test(value));
    return {
      captchaSelector,
      registrationForm: registrationForm ? "visible-registration-form" : undefined,
      loginForm: loginForm ? "visible-login-form" : undefined,
      authenticatedSignal,
      accountCreatedSignal: ["account created", "account has been created", "registration successful", "registration complete", "successfully registered", "your account is ready", "account has been validated", "account validated"].find((value) => pageText.includes(value)),
      registrationRejected: /(?:registration|sign.?up|account|user(?:name)?|e-?mail|blog\s*name).{0,80}(?:failed|invalid|already exists|already registered|already in use|not available|unavailable|taken|rejected|required)|(?:failed|invalid|already exists|already registered|already in use|not available|unavailable|taken|rejected|required).{0,80}(?:registration|sign.?up|account|user(?:name)?|e-?mail|blog\s*name)/iu.test(pageText),
      emailConfirmationRequired: !authenticatedSignal && /check (?:your )?e-?mail|verify (?:your )?e-?mail|confirmation (?:link|email)|activation (?:link|email)|email (?:verification|activation)/iu.test(pageText),
      successMessages,
      accountNavigation,
    };
  });
  const cookies = await page.context().cookies(page.url()).catch(() => []);
  const evidence = analyzeGenericRegistrationOutcome({
    registrationUrl,
    currentUrl: page.url(),
    snapshot,
    captchaSolvedRecently: true,
    cookieSignals: {
      totalCookieCount: cookies.length,
      sessionLikeCookieCount: cookies.filter((cookie) => /(?:^|[_-])(?:sid|session|sess|auth|login|user|member|account|jwt)(?:$|[_-])/iu.test(cookie.name)).length,
    },
  });
  const authenticatedRedirect = evidence.outcome === "redirect_success"
    && evidence.signals.includes("redirected")
    && (Boolean(snapshot.authenticatedSignal)
      || evidence.signals.includes("authenticated_only_page") && evidence.signals.includes("session_like_cookies_present")
      || evidence.signals.includes("account_navigation") && evidence.signals.includes("session_like_cookies_present"));
  const strongSuccess = isSuccessfulRegistrationOutcome(evidence.outcome)
    && (evidence.signals.includes("success_banner") || Boolean(snapshot.authenticatedSignal) || authenticatedRedirect);
  return {
    accountCreated: strongSuccess,
    verificationRequired: evidence.outcome === "email_verification_required",
    registrationRejected: !strongSuccess && Boolean(snapshot.registrationRejected),
  };
}

async function exactWebsiteValuePresent(page: Page, targetUrl: string, expectedContent?: string) {
  return page.evaluate(({ selector, expected, content }) => {
    const values = Array.from(document.querySelectorAll(selector)).filter((node) => {
      const element = node as HTMLInputElement; const basis = `${element.type} ${element.name} ${element.autocomplete} ${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("placeholder") ?? ""}`.toLowerCase();
      return element.type === "url" || /website|homepage|profile.url/u.test(basis);
    }).map((node) => (node as HTMLInputElement).value);
    const persistedContent = content && Array.from(document.querySelectorAll("textarea")).some((node) => node.value === content);
    return values.filter((value) => value === expected).length === 1 || Boolean(persistedContent);
  }, { selector: "input, textarea", expected: targetUrl, content: expectedContent });
}

async function exactPublicLink(page: Page, targetUrl: string) {
  return page.evaluate(({ targetUrl: expectedHref }) => {
    const normalized = (value: string) => { const url = new URL(value, location.href); url.hash = ""; return url.href; };
    const match = Array.from(document.querySelectorAll("a[href]")).map((node) => {
    const link = node as HTMLAnchorElement;
      return { href: link.href, anchor: (link.textContent ?? "").normalize("NFKC").trim(), rel: Array.from(link.relList).map((value) => value.toLowerCase()) };
    }).find((candidate) => normalized(candidate.href) === normalized(expectedHref));
    return match ?? null;
  }, { targetUrl });
}

async function initialAnonymousContextEvidence(page: Page, context: { cookies(urls?: string | string[]): Promise<Array<unknown>> }) {
  const cookies = await context.cookies();
  const storageEntryCount = await page.evaluate(() => { try { return window.localStorage.length + window.sessionStorage.length; } catch { return 0; } });
  return { cookieCount: cookies.length, storageEntryCount };
}

async function pageIndexable(page: Page, response: { headers(): Record<string, string> | Promise<Record<string, string>> } | null) {
  const metaNoIndex = await page.evaluate(() => Array.from(document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i]'))
    .some((node) => /(?:^|,)\s*noindex\b/iu.test(node.getAttribute("content") ?? "")));
  const headers = response ? await response.headers() : {};
  return !metaNoIndex && !/(?:^|,)\s*noindex\b/iu.test(headers["x-robots-tag"] ?? "");
}

async function settleDom(page: Page) { await page.waitForTimeout(500); await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined); }
async function settleCredentialPrefill(page: Page, waitMs = 750) {
  if (typeof page.evaluate === "function") await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); }).catch(() => undefined);
  if (typeof page.waitForTimeout === "function") await page.waitForTimeout(waitMs);
}

/**
 * Passive post-submit watch (no route: nothing is sent, held, or repeated). Records counts and an HTTP status class
 * only — never a URL, body, header, cookie, value, or page text. A 2xx is the transport class, not login success.
 * A same-origin body request is the login only when its body carries a bound field name; other requests are waited
 * on only when no login request was seen. Cross-origin, WebSocket, and service-worker traffic are not seen.
 * Returns null when the page has no event API; the fixed settle then applies.
 */
type LoginReplyWatch = { readonly observation: LoginReplyObservation; busy(): boolean; replied(): boolean; stop(): void };
const LOGIN_REPLY_MAX_WAIT_MS = 10_000;
const LOGIN_REPLY_CLAIM_MARGIN_MS = 5_000;
const LOGIN_REPLY_ACT_MS = 1_000;
const LOGIN_REPLY_BODY_MAX_BYTES = 65_536;
type PageRequest = ReturnType<Route["request"]>;
/** The bound login controls' name attributes (read, never their values); [] when one cannot be read. */
async function boundLoginFieldNames(page: Page, state: StructuredPageState, actions: StructuredPageState["actions"]) {
  const names: string[] = [];
  for (const action of actions) {
    try {
      const locator = locatorForAction(page, state, action);
      // A node that is no longer the observed control (shifted, hidden, renamed) contributes no name.
      if (!await isObservedControl(locator, state, action.controlId)) continue;
      const name = await locator.evaluate((node) => String((node as HTMLInputElement).name ?? ""));
      if (typeof name === "string" && name.length > 0 && name.length <= 128) names.push(name);
    } catch { /* unreadable: the login request then stays uncorrelated */ }
  }
  return names;
}
/**
 * Whether a request body carries one of the names as a form key, by its declared type only: a multipart part header
 * (Content-Disposition: form-data; name="..."), a top-level JSON key, or an urlencoded key (no content type, or
 * application/x-www-form-urlencoded). Any other type (text/plain beacons) never matches. Only a boolean leaves this.
 */
function carriesLoginField(request: PageRequest, names: readonly string[]) {
  if (!names.length) return false;
  const body = request.postDataBuffer();
  if (!body || body.length > LOGIN_REPLY_BODY_MAX_BYTES) return false;
  const text = body.toString("utf8");
  const type = String(request.headers()["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "multipart/form-data") {
    const parts = new Set([...text.matchAll(/^content-disposition:[ \t]*form-data;[ \t]*name="([^"\r\n]*)"/gimu)].map((match) => match[1]));
    return names.some((name) => parts.has(name));
  }
  if (type === "application/json" || type.endsWith("+json")) {
    try {
      const value = JSON.parse(text) as unknown;
      return Boolean(value) && typeof value === "object" && !Array.isArray(value) && names.some((name) => Object.prototype.hasOwnProperty.call(value, name));
    } catch { return false; }
  }
  if (type !== "" && type !== "application/x-www-form-urlencoded") return false;
  try { const form = new URLSearchParams(text); return names.some((name) => form.has(name)); } catch { return false; }
}
function watchLoginReply(page: Page, loginFieldNames: readonly string[]): LoginReplyWatch | null {
  const events = page as Partial<Pick<Page, "on" | "off" | "url" | "mainFrame">>;
  if (typeof events.on !== "function" || typeof events.off !== "function" || typeof events.url !== "function" || typeof events.mainFrame !== "function") return null;
  let origin: string;
  try { origin = new URL(page.url()).origin; } catch { return null; }
  const counts = (): LoginReplyCounts => ({ requests: 0, finished: 0, failed: 0, pending: 0, statusClass: "NONE" });
  const observation: LoginReplyObservation = { login: counts(), other: counts(), navigations: 0 };
  const sent = new Map<PageRequest, LoginReplyCounts>();
  const navigating = new Set<PageRequest>();
  const pending = (into: LoginReplyCounts) => { into.pending = [...sent.values()].filter((value) => value === into).length; };
  const onRequest = (request: PageRequest) => {
    let into: LoginReplyCounts;
    try {
      if (request.isNavigationRequest()) {
        if (request.frame() === page.mainFrame()) { navigating.add(request); observation.navigations += 1; }
        return;
      }
      if (new URL(request.url()).origin !== origin) return;
      if (["GET", "HEAD"].includes(request.method().toUpperCase()) && request.postDataBuffer() === null) return;
      into = carriesLoginField(request, loginFieldNames) ? observation.login : observation.other;
    } catch { return; }
    sent.set(request, into); into.requests += 1; pending(into);
  };
  // Settled only once its status is read, so a wait that sees nothing pending also sees the status class.
  const onFinished = (request: PageRequest) => {
    const into = sent.get(request);
    if (!into) return;
    void request.response().then((response) => response?.status() ?? 0, () => 0).then((status) => {
      if (status >= 100 && status <= 599) into.statusClass = `${Math.floor(status / 100)}XX` as LoginReplyStatusClass;
      if (sent.delete(request)) into.finished += 1;
      pending(into);
    });
  };
  const onFailed = (request: PageRequest) => {
    navigating.delete(request);
    const into = sent.get(request);
    if (into && sent.delete(request)) { into.failed += 1; pending(into); }
  };
  // A navigation (with its redirect hops) is done when the new document is parsed.
  const onLoaded = () => { navigating.clear(); };
  page.on("request", onRequest);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  page.on("domcontentloaded", onLoaded);
  const uncorrelated = () => observation.login.requests === 0;
  return {
    observation,
    busy: () => observation.login.pending > 0 || navigating.size > 0 || uncorrelated() && observation.other.pending > 0,
    replied: () => observation.login.finished > 0 || uncorrelated() && observation.other.finished > 0,
    stop: () => {
      page.off("request", onRequest);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
      page.off("domcontentloaded", onLoaded);
    },
  };
}
/** The fixed settle, then (bounded, and ending well before the claim) the page's reply and any navigation it started; after
 * a script reply, a moment for the page to act on it (start a redirect), and that navigation's load. */
async function settleAfterLoginSubmit(page: Page, watch: LoginReplyWatch, deadlineAt: number) {
  const end = Math.min(Date.now() + LOGIN_REPLY_MAX_WAIT_MS, (Number.isFinite(deadlineAt) ? deadlineAt : Number.POSITIVE_INFINITY) - LOGIN_REPLY_CLAIM_MARGIN_MS);
  const pause = (ms: number) => page.waitForTimeout(Math.max(0, Math.min(ms, end - Date.now())));
  await pause(500);
  while (Date.now() < end && watch.busy()) await pause(100);
  if (watch.replied()) {
    const navigations = watch.observation.navigations;
    const acted = Math.min(end, Date.now() + LOGIN_REPLY_ACT_MS);
    while (Date.now() < acted && watch.observation.navigations === navigations) await pause(100);
    while (Date.now() < end && watch.busy()) await pause(100);
  }
  await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, Math.min(5_000, end - Date.now())) }).catch(() => undefined);
}
function emailVerificationTimeoutDiagnostic(artifact: unknown) {
  const raw = typeof artifact === "object" && artifact !== null && "reason" in artifact ? String((artifact as { reason?: unknown }).reason ?? "") : "";
  const reason = raw.toLowerCase().replace(/[^a-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
  return reason ? `email-verification-mail-timeout:${reason}` : "email-verification-mail-timeout";
}

function terminalEmailVerificationMailboxDiagnostic(diagnosticRef: string) {
  return /(?:^|:)imap_(?:auth|tls)_failed(?:$|:)/u.test(diagnosticRef) || /(?:^|:)imap_command_(?:failed|timeout):login(?:$|:)/u.test(diagnosticRef);
}

/** The e-mail verification shape an artifact from the mail wait stands for, or null when it is not a well-formed
 * link or code this worker can act on: a URL artifact carries a string link, an OTP artifact a 4-12 digit code. */
function actionableEmailVerificationShape(artifact: any): EmailVerificationShape | null {
  if (!artifact || typeof artifact !== "object" || typeof artifact.artifactId !== "string" || !artifact.artifactId) return null;
  if (artifact.kind === "URL") return typeof artifact.url === "string" ? "MAGIC_LINK" : null;
  if (artifact.kind === "OTP") return typeof artifact.otp === "string" && /^\d{4,12}$/u.test(artifact.otp) ? "OTP" : null;
  return null;
}

/** The shapes the run's route admits, when the mail wait states them (admittedShapes, LEAD DECISIONS D6); null when it
 * does not, and INVALID when the statement is malformed. */
function statedAdmittedShapes(artifact: any): ReadonlyArray<EmailVerificationShape> | "INVALID" | null {
  if (!artifact || !("admittedShapes" in artifact) || artifact.admittedShapes === undefined) return null;
  const stated: unknown = artifact.admittedShapes;
  if (!Array.isArray(stated) || !stated.every((shape) => (EMAIL_VERIFICATION_SHAPES as readonly unknown[]).includes(shape))) return "INVALID";
  return stated as EmailVerificationShape[];
}

/**
 * The completion rule of one VERIFY_EMAIL run (wave 5b; LEAD DECISIONS section 14 and 14.1; contract a). The route is
 * the mail wait's additive answer field: only exactly "KNOWN" keeps the legacy before/after rule (A4, residual R1);
 * anything else (absent, "candidate", 1, null) is the strict CANDIDATE rule, so an older API fails closed (R9). The
 * identity is the claim's non-secret credential.email and credential.loginIdentifier: no secret is resolved here.
 */
type EmailVerificationObserver = Readonly<{ route: "KNOWN" | "CANDIDATE"; email: unknown; loginIdentifier: unknown }>;
function emailVerificationObserver(artifact: any, loaded: LoadedClaim): EmailVerificationObserver {
  const route = artifact !== null && typeof artifact === "object" && artifact.route === "KNOWN" ? "KNOWN" : "CANDIDATE";
  const credential = loaded?.execution?.credential;
  return { route, email: credential?.email ?? null, loginIdentifier: credential?.loginIdentifier ?? null };
}

/** Whether the page the dispatch reached completes the verification under the run's rule, and otherwise the fixed
 * diagnostic of the uncertain outcome. KNOWN: today's transition and codes (C1 is not read; sessionChanged is null
 * there), except that since 2026-11-02 the shared rejection-text reading also sees rejection words split by
 * default-ignorable characters (e.g. "in&shy;valid"), so such a page can now read rejected/uncertain instead of
 * verified on KNOWN too: refusal-only, deliberately kept. CANDIDATE: the account-bound observer's fixed reason (rejected, preexisting_session,
 * account_status_unproven, effect_unproven, echo_unverifiable or session_unchanged). */
function emailVerificationOutcome(observer: EmailVerificationObserver, before: VerificationSignals, after: VerificationSignals, navigatedUrls: ReadonlyArray<string>, sessionChanged: boolean | null) {
  if (observer.route === "KNOWN") {
    const effect = classifyEmailVerificationTransition(before, after);
    return { verified: effect.verified, diagnosticRef: effect.rejected ? "email_verification:rejected" : "email_verification:effect_unproven" };
  }
  const effect = classifyAccountBoundEmailVerification(before, after, { email: observer.email, loginIdentifier: observer.loginIdentifier, navigatedUrls, sessionChanged });
  return { verified: effect.verified, diagnosticRef: effect.reason ?? "email_verification:effect_unproven" };
}

/** Records, in memory only, the URL of every main-frame navigation request the page sends from now on, redirect hops
 * and script or meta-refresh navigations included, for the echo rule (A5). Passive: it navigates, clicks and sends
 * nothing. A page without event support records nothing (the redirect chain and the final URL are still read). */
function watchMainFrameNavigationUrls(page: Page) {
  const urls: string[] = [];
  const events = page as Partial<Pick<Page, "on" | "off" | "mainFrame">>;
  if (typeof events.on !== "function" || typeof events.off !== "function" || typeof events.mainFrame !== "function") return { urls, stop: () => undefined };
  const onRequest = (request: PageRequest) => {
    try { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) urls.push(request.url()); } catch { /* unreadable: nothing recorded */ }
  };
  page.on("request", onRequest);
  let stopped = false;
  // Idempotent: the observation path stops it before reading on, and every exit stops it again in a finally.
  return { urls, stop: () => { if (stopped) return; stopped = true; try { page.off("request", onRequest); } catch { /* the page is gone */ } } };
}

/** The URLs one magic-link dispatch navigated: the issued value as issued and as bound, every hop of the main-frame
 * redirect chain (response.request().redirectedFrom()), every main-frame navigation the page sent, and the final URL. */
function verificationNavigatedUrls(issued: ReadonlyArray<string>, response: Pick<Response, "request"> | null, finalUrl: string, watched: ReadonlyArray<string>) {
  const urls = [...issued];
  try {
    for (let request = response?.request() ?? null; request; request = request.redirectedFrom()) urls.push(request.url());
  } catch { /* the bound navigation was already checked; an unreadable chain adds nothing */ }
  return [...urls, ...watched, finalUrl];
}

/** The fixed refusals that end an e-mail verification attempt truthfully, for exactly two calls: the mail wait
 * (verification-artifact) and admission (admit). Both answer before anything is consumed or navigated. Only an HTTP
 * 409 whose message is in the shared EMAIL_VERIFICATION_TERMINAL_CODES list counts (an explicit list, not a pattern,
 * so for example EMAIL_VERIFICATION_CLAIM_STALE keeps its retry path). A refused consume is not handled here: it
 * settles the admitted intent as not dispatched (LEAD DECISIONS D8). */
function emailVerificationRefusalStop(error: unknown, operation: "verification-artifact" | "admit", pageState: StructuredPageState) {
  if (!(error instanceof PlacementFulfillmentApiError) || error.operation !== operation || error.failureClass !== "DETERMINISTIC" || error.status !== 409) return null;
  const code = error.code.startsWith("API_409:") ? error.code.slice("API_409:".length) : "";
  if (!(EMAIL_VERIFICATION_TERMINAL_CODES as readonly string[]).includes(code)) return null;
  const diagnosticRef = operation === "verification-artifact" ? EMAIL_VERIFICATION_MAIL_WAIT_DIAGNOSTICS[code] ?? `email-verification-admission:${code.toLowerCase()}` : `email-verification-admission:${code.toLowerCase()}`;
  return { kind: "WORK_STOPPED" as const, disposition: "UNSUPPORTED" as const, next: "NEW_INTENT" as const, diagnosticRef, pageState };
}
/**
 * Item 11 (session-less account activation; RULINGS section 4). The served selector is the claim's exact
 * `execution.accountActivation === "SESSIONLESS_MAGIC_LINK"` on a VERIFY_EMAIL claim. The claim's `current` (workContext)
 * carries no account-recovery marker today; should it ever carry one, it must agree (mode ACTIVATION_ONLY), else the
 * run is the ordinary session-bound flow (stricter explicit selection, R3).
 */
function sessionlessActivationSelected(loaded: LoadedClaim) {
  if (loaded?.execution?.accountActivation !== "SESSIONLESS_MAGIC_LINK" || loaded?.claim?.kind !== "VERIFY_EMAIL") return false;
  const marker: unknown = loaded?.current?.accountRecovery;
  return marker === undefined || (marker !== null && typeof marker === "object" && (marker as { mode?: unknown }).mode === "ACTIVATION_ONLY");
}
/** An activation stop is always the operator's: no retry and no new intent (served). */
function activationOperatorStop(diagnosticRef: string, pageState: StructuredPageState) {
  return { kind: "WORK_STOPPED" as const, disposition: "UNSUPPORTED" as const, next: "OPERATOR" as const, diagnosticRef, pageState };
}
/**
 * Item 11: the definite HTTP 409 answers that end an activation's mail wait or admission, as an operator stop. The
 * shared e-mail verification refusals keep their diagnostics (served: the reservation ended or is not this work's); the
 * served activation refusals become `email-verification-activation:<code in kebab case>`. Explicit lists only; null for
 * anything else.
 */
function terminalActivationRefusalStop(error: unknown, operation: "verification-artifact" | "admit", pageState: StructuredPageState) {
  const shared = emailVerificationRefusalStop(error, operation, pageState);
  if (shared) return activationOperatorStop(shared.diagnosticRef, pageState);
  if (!(error instanceof PlacementFulfillmentApiError) || error.operation !== operation || error.failureClass !== "DETERMINISTIC" || error.status !== 409) return null;
  const code = error.code.startsWith("API_409:") ? error.code.slice("API_409:".length) : "";
  if (!EMAIL_VERIFICATION_ACTIVATION_CODES.includes(code)) return null;
  return activationOperatorStop(`email-verification-activation:${code.slice("EMAIL_VERIFICATION_ACTIVATION_".length).toLowerCase().replace(/_/gu, "-")}`, pageState);
}
/**
 * Q12 (activation only): a DEFINITE refusal of the admit call (a deterministic API answer, so the single admission
 * transaction refused and nothing was admitted) is an operator stop, never a throw into a retry whose wait is already
 * spent. The settlement fence EMAIL_VERIFICATION_WORK_ALREADY_SETTLED stays on the throw path (as on an ordinary run),
 * and every uncertain outcome (timeout, transport, 5xx and other transient statuses) keeps main's throw path into crash
 * recovery. The answer's code is named only when it is on the repository's safe list.
 */
function definiteActivationAdmitRefusalStop(error: unknown, pageState: StructuredPageState) {
  if (!(error instanceof PlacementFulfillmentApiError) || error.operation !== "admit" || error.failureClass !== "DETERMINISTIC"
    || error.code === "API_409:EMAIL_VERIFICATION_WORK_ALREADY_SETTLED") return null;
  const code = /^API_\d{3}:/u.test(error.code) ? error.code.replace(/^API_\d{3}:/u, "") : "";
  const named = safeListedPlacementFulfillmentApiDiagnostic(code) ? `:${code.toLowerCase().replace(/_/gu, "-")}` : "";
  return activationOperatorStop(`email-verification-activation:admit-refused${named}`, pageState);
}
/** Q12 (activation only): a failure before the admit call, as an operator stop (nothing was admitted or consumed, and a
 * retry could never succeed: the single wait is spent). The diagnostic stays truthful: where main's runtime
 * classification already names the cause as a definite stop, that name is kept (a permanent preflight refusal
 * `browser:<code>`; a deterministic secret resolution failure `secret:<code>`, exactly as main's stopped() writes it);
 * anything else (anchor navigation or observation, browser context, a transient preflight or secret failure, the auth
 * state save) is the fixed `email-verification-activation:pre-admission-failed`. */
function activationPreAdmissionStop(error: unknown, pageState: StructuredPageState) {
  if (error instanceof BrowserExecutionPreflightError && isPermanentBrowserExecutionPreflightError(error)) {
    return activationOperatorStop(`browser:${browserExecutionPreflightDiagnosticCode(error)}`, pageState);
  }
  if (error instanceof FulfillmentSecretResolutionError && error.failureClass === "DETERMINISTIC") {
    return activationOperatorStop(`SECRET:${error.code}`.toLowerCase(), pageState);
  }
  return activationOperatorStop("email-verification-activation:pre-admission-failed", pageState);
}
const EMAIL_VERIFICATION_MAIL_WAIT_DIAGNOSTICS: Readonly<Record<string, string>> = Object.freeze({
  // The reservation ran out: the submitted-account cleanup applies (lane 96250e3; ENDED predicate in P2B, D14).
  EMAIL_VERIFICATION_RESERVATION_ENDED: "email-verification-mail-timeout:verification_reservation_ended",
  // The reservation is not this work's: a final stop with no cleanup.
  EMAIL_VERIFICATION_RESERVATION_INVALID: "email-verification-mail:email_verification_reservation_invalid",
  EMAIL_VERIFICATION_MAIL_AMBIGUOUS: "email-verification-mail:ambiguous",
  EMAIL_VERIFICATION_MAIL_REJECTED: "email-verification-mail:rejected",
});

/** The page's main-frame guard while it can still vouch for the page; null when missing or failed. A guard module that
 * cannot answer counts as missing (fail closed). */
function liveMainFrameGuard(page: Page): MainFrameGuard | null {
  try {
    const guard = mainFrameGuardFor(page);
    return guard && guard.failed === false ? guard : null;
  } catch { return null; }
}

/** A final main-frame URL a guarded page may rest on: https on the canonical origin, without credentials. */
function safeFinalUrl(value: string, canonicalOrigin: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.origin === canonicalOrigin;
  } catch { return false; }
}

/** Chromium refuses these redirects on its own (malformed, unsafe, endless); they are redirect refusals too. */
const CHROMIUM_REDIRECT_REFUSALS = new Set(["ERR_INVALID_REDIRECT", "ERR_UNSAFE_REDIRECT", "ERR_TOO_MANY_REDIRECTS"]);

/** The fresh magic-link anchor (LEAD DECISIONS D15): always the site root. Re-requesting the registration or the
 * pending-verification page could resend the mail and so invalidate the token about to be used. */
const MAGIC_LINK_ANCHOR_PATH = "/";

/** The browser really requested the admitted link: the first request of the main-frame redirect chain is that link,
 * and the final URL is https on the canonical origin without credentials. URLs are compared as WHATWG hrefs without
 * the fragment, which a browser never sends (D13); the artifact still binds the whole issued value. */
export function navigationBoundToVerificationUrl(response: Pick<Response, "request"> | null, verificationUrl: string, finalUrl: string, canonicalOrigin: string) {
  if (!response) return false;
  let request = response.request();
  for (let redirected = request.redirectedFrom(); redirected; redirected = request.redirectedFrom()) request = redirected;
  if (!sameNavigationTarget(request.url(), verificationUrl)) return false;
  try {
    const final = new URL(finalUrl);
    return final.protocol === "https:" && !final.username && !final.password && final.origin === canonicalOrigin;
  } catch { return false; }
}

function sameNavigationTarget(left: string, right: string) {
  try {
    const a = new URL(left); const b = new URL(right);
    a.hash = ""; b.hash = "";
    return a.href === b.href;
  } catch { return false; }
}

/** A verification link counts only when its final response is a success. A 4xx, 5xx or an unfollowed redirect is
 * not a completed verification, whatever text the page shows. */
export function verificationFinalResponseAcceptable(response: Pick<Response, "status"> | null) {
  const status = response?.status() ?? 0;
  return status >= 200 && status <= 299;
}

function captchaApplicationFailureRef(result: Extract<CaptchaChallengeExecutionResult, { kind: "UNCERTAIN" }>) {
  let diagnostic: CaptchaApplicationDiagnostic | undefined;
  try {
    if (result.applicationDiagnostic !== undefined) diagnostic = parseCaptchaApplicationDiagnostic(result.applicationDiagnostic);
  } catch { /* Invalid diagnostics never alter the quarantine decision or expose raw material. */ }
  const reason = diagnostic?.reason ?? (CAPTCHA_CONTRACT_REASONS.includes(result.reason as CaptchaContractReason) ? result.reason : undefined);
  if (!reason) return "captcha:dispatch_uncertain";
  return `captcha:apply:${diagnostic?.stage ?? "UNCLASSIFIED"}:${reason}`.toLowerCase().slice(0, 120);
}

/** The directed LOGIN step of CLEAN_LOGIN exploration (see exploreSafeNavigation). Every condition must hold,
 * including defense-in-depth re-checks of every exclusion visible on the worker claim itself. */
export function directedLoginStep(
  loaded: LoadedClaim,
  input: Readonly<{ stage: StructuredPageState["stage"]; session: Partial<StructuredPageState["session"]> }>,
  state: StructuredPageState,
  directedPaths: ReadonlyArray<string>,
) {
  const validAccountRoute = loaded.execution?.credential?.kind === "REGISTRATION_PROVISIONING"
    ? loaded.execution.accountRouteKind === "FRESH_REGISTRATION" || loaded.execution.accountRouteKind === null
    : loaded.execution?.accountRouteKind === "EXISTING_CREDENTIAL";
  return loaded.execution?.directedLoginEligible === true
    && loaded.claim?.kind === "CLEAN_LOGIN"
    && loaded.claim?.allowedEffects === "LIVE"
    && loaded.execution.executorKind === "SEMANTIC_BROWSER"
    && !loaded.execution.typedApiContract
    && validAccountRoute
    && !loaded.execution.accountActivation
    && !loaded.execution.accountProof
    && !loaded.execution.loginEmailConfirmation
    && !loaded.execution.replayContract
    && !loaded.execution.loginProofRoute
    && loaded.route !== "KNOWN"
    && (!loaded.execution.candidateReplayContract || loaded.execution.candidateReplayContract.planningMode === "STAGED")
    && input.stage === "LOGGING_IN"
    && input.session.mode === "CREDENTIAL_BOUND"
    && !loaded.current?.pendingReconciliation
    && Boolean(loaded.execution.credential) && loaded.execution.existingCredentialRef === loaded.execution.credential.credentialId
    && state.blockers.length === 0
    && directedPaths.length === 1
    && directedPaths[0] !== state.site.location.path
    // Not on a login page already: its own links (forgot password, a provider's login) are not the login route.
    && state.site.location.pathClass !== "LOGIN"
    && !state.surfaces.some((surface) => surface.role === "LOGIN")
    && !state.actions.some((action) => action.derivedIntent === "LOGIN_SUBMIT"
      || action.tool === "FILL" && (action.valueRef === "PASSWORD" || action.valueRef === "LOGIN_IDENTIFIER"));
}

function stopped(diagnosticRef: string, pageState?: StructuredPageState, captchaHydration?: CaptchaHydrationRequestProjection) {
  return { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: diagnosticRef.toLowerCase(), ...(pageState ? { pageState } : {}), ...(captchaHydration ? { captchaHydration } : {}) };
}
function planningStopped(result: any, pageState: StructuredPageState) {
  if (result.disposition === "TRANSIENT") {
    throw new FulfillmentRuntimeTransientError(`FULFILLMENT_PLANNING_TRANSIENT:${safeCode(new Error(String(result.diagnosticRef ?? "unknown")))}`);
  }
  return {
    kind: "WORK_STOPPED",
    disposition: result.disposition === "BUDGET" ? "BUDGET"
      : result.disposition === "POLICY" ? "POLICY"
        : result.disposition === "HUMAN_REQUIRED" ? "HUMAN_REQUIRED"
          : result.disposition === "INDETERMINATE" ? "INDETERMINATE" : "UNSUPPORTED",
    next: result.next === "NONE" ? "NONE" : result.next === "OPERATOR" ? "OPERATOR" : "NEW_INTENT",
    diagnosticRef: String(result.diagnosticRef ?? "planning-stopped").toLowerCase(),
    pageState,
  };
}
function runtimeStopped(prefix: string, error: unknown) {
  if (error instanceof BrowserExecutionPreflightError) {
    const code = browserExecutionPreflightDiagnosticCode(error);
    if (isPermanentBrowserExecutionPreflightError(error)) {
      return { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: `browser:${code}` };
    }
    throw new FulfillmentRuntimeTransientError(`BROWSER_${prefix}:${code}`);
  }
  if (error instanceof FulfillmentSecretResolutionError) {
    if (error.failureClass === "TRANSIENT") throw error;
    return stopped(`SECRET:${error.code}`);
  }
  if (error instanceof FulfillmentPlanningStoppedError) {
    if (error.disposition === "TRANSIENT") throw transient("FULFILLMENT_PLANNING_TRANSIENT", error);
    return {
      kind: "WORK_STOPPED",
      disposition: error.disposition,
      next: error.next,
      diagnosticRef: error.diagnosticRef.toLowerCase(),
      ...(error.pageState ? { pageState: error.pageState } : {}),
    };
  }
  if (error instanceof PlacementFulfillmentApiError) {
    if (error.failureClass === "DETERMINISTIC" && error.code === "API_409:REGISTRATION_RESOURCE_PROVIDER_POOL_EXHAUSTED") {
      return { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "registration-resource-provider-pool-exhausted" };
    }
    if (error.failureClass === "DETERMINISTIC" && error.code === "API_409:REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX") {
      return { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "registration-resource-no-claimable-mailbox" };
    }
    if (error.failureClass === "DETERMINISTIC" && error.code === "API_409:REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED") {
      return { kind: "WORK_STOPPED", disposition: "POLICY", next: "OPERATOR", diagnosticRef: "registration-submitted-account-recovery-required" };
    }
    throw error;
  }
  if (error instanceof FulfillmentCaptchaBrokerError || error instanceof FulfillmentRuntimeTransientError) throw error;
  const code = safeCode(error);
  if (code === "fulfillment_planning_stopped:model-request-cost-exceeds-remaining-budget") {
    return { kind: "WORK_STOPPED", disposition: "BUDGET", next: "NEW_INTENT", diagnosticRef: "model-request-cost-exceeds-remaining-budget" };
  }
  if (PERMANENT_UNSUPPORTED_RUNTIME_CODES.has(code)) return stopped(`${prefix}:${code}`);
  throw transient(prefix, error);
}
function uncertain(operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE", pageState: StructuredPageState, mutationIntentRef: string, credentialRef: string | null, mailboxLeaseRef: string | null, publicUrl: string | null, authStateRef: string | null = null, diagnosticRef?: string) {
  return { kind: "MUTATION_DISPATCH_UNCERTAIN", operation, pageState, mutationIntentRef, credentialRef, mailboxLeaseRef, publicUrl, authStateRef, ...(diagnosticRef ? { diagnosticRef } : {}) };
}
function notStarted(operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE", pageState: StructuredPageState, mutationIntentRef: string, diagnosticRef: string) {
  return { kind: "MUTATION_DISPATCH_NOT_STARTED", operation, pageState, mutationIntentRef, disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef } as const;
}
/** An admitted e-mail verification that was never dispatched: nothing navigated the link (LEAD DECISIONS D8). The
 * stop is final; the intent settles CANCELLED instead of staying PREPARED. */
function notStartedEmailVerification(pageState: StructuredPageState, mutationIntentRef: string, diagnosticRef: string) {
  return { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState, mutationIntentRef, disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef } as const;
}
/** fillAction's own fixed refusals: they never carry the value that was to be filled. */
const FILL_CONTROL_REFUSALS: ReadonlySet<string> = new Set(["CURRENT_CONTROL_NOT_UNIQUE", "CURRENT_CONTROL_IDENTITY_MISMATCH", "CURRENT_CONTROL_IDENTITY_UNREADABLE"]);
/**
 * A failed one-time-code fill, before admission: nothing was admitted, consumed or submitted. fillAction's own fixed
 * refusals pass unchanged, so they keep today's classes (a control that is not unique or not the observed one is a
 * final stop, an unreadable one stays retryable). Any other failure, whose message can carry the code, becomes one
 * fixed retryable error with no message text and no cause; when the browser itself failed it is marked, so lease
 * release still retires that browser as it did for the raw failure.
 */
function emailVerificationCodeFillFailure(error: unknown) {
  if (error instanceof Error && FILL_CONTROL_REFUSALS.has(error.message)) return error;
  const fixed = new FulfillmentRuntimeTransientError("EMAIL_VERIFICATION_RUNTIME:email_verification_code_fill_transient");
  return isBrowserInfrastructureError(error) ? markBrowserInfrastructureError(fixed) : fixed;
}
/** Why consume did not succeed, as a fixed code: the API's own code when it is one of the shared e-mail verification
 * codes, otherwise `failed`. Never the response text. */
function emailVerificationConsumeDiagnostic(error: unknown, activation = false) {
  if (error instanceof PlacementFulfillmentApiError && error.failureClass === "DETERMINISTIC" && error.status === 409) {
    const code = error.code.startsWith("API_409:") ? error.code.slice("API_409:".length) : "";
    if ((EMAIL_VERIFICATION_TERMINAL_CODES as readonly string[]).includes(code) || (EMAIL_VERIFICATION_CONSUME_ONLY_CODES as readonly string[]).includes(code)
      // Item 11: an activation's consume also names its own listed refusals (e.g. the window ended after admission).
      || activation && EMAIL_VERIFICATION_ACTIVATION_CODES.includes(code)) {
      return `email-verification-consume:${code.toLowerCase()}`;
    }
  }
  return "email-verification-consume:failed";
}
/** Why a consumed magic link did not end in a proven verification, as a fixed code; the error's own message, which
 * can name the link, is never used. */
function emailVerificationDispatchDiagnostic(error: unknown, otherwise = "email_verification:navigation_failed") {
  if (error instanceof BrowserExecutionPreflightError) {
    if (error.message === MAIN_FRAME_GUARD_FAILED) return "email_verification:navigation_guard_failed";
    if (["FULFILLMENT_NAVIGATION_REDIRECT_INVALID", "FULFILLMENT_NAVIGATION_ORIGIN_INVALID", "FULFILLMENT_NAVIGATION_HOP_UNRESOLVED"].includes(error.message)) return "email_verification:navigation_refused";
    return "email_verification:navigation_failed";
  }
  if (error instanceof FulfillmentRuntimeTransientError) return "email_verification:navigation_interrupted";
  return otherwise;
}
/** The fixed diagnostic of a navigation refusal or guard failure recorded for this page since `refusalsBefore`,
 * waiting up to `waitMs` for one still in flight; null when none was recorded. */
async function recordedNavigationRefusal(page: Page, pageControls: FulfillmentPageControls, refusalsBefore: number, waitMs = 500) {
  const read = () => {
    let guard: MainFrameGuard | undefined;
    try { guard = mainFrameGuardFor(page); } catch { guard = undefined; }
    const blocked = pageControls.blockedNavigation();
    if (guard?.failed || blocked?.message === MAIN_FRAME_GUARD_FAILED) return "email_verification:navigation_guard_failed";
    if (blocked || guard && guard.refusals > refusalsBefore) return "email_verification:navigation_refused";
    return null;
  };
  const until = Date.now() + waitMs;
  while (!read() && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 25));
  return read();
}

/** Bounded wait for the verification landing page to finish loading and settle. */
async function settleVerificationLanding(page: Page, deadlineAt: number) {
  const remaining = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : 5_000;
  await page.waitForLoadState("load", { timeout: Math.max(1, Math.min(5_000, remaining)) }).catch(() => undefined);
  await settleDom(page);
}
function mutationFailureDiagnostic(operation: "REGISTRATION_SUBMIT" | "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE", phase: string, error: unknown) {
  if (error instanceof CaptchaCanonicalActionError) {
    const guard = error.guard ? `:${error.guard.source}:${error.guard.effect}` : "";
    return `captcha_canonical:${operation}:${error.dispatchState}:${error.code}:${error.responseStatusClass}${guard}`.toLowerCase();
  }
  if (error instanceof MutationActionPreparationError) return `browser_mutation:${operation}:not_dispatched:${error.code}`.toLowerCase();
  return `browser_mutation:${operation}:${phase}:failed`.toLowerCase();
}
function transient(prefix: string, error: unknown) {
  if (error instanceof FulfillmentRuntimeTransientError || error instanceof PlacementFulfillmentApiError || error instanceof FulfillmentCaptchaBrokerError) return error;
  return new FulfillmentRuntimeTransientError(`${prefix}:${safeCode(error)}`, { cause: error });
}
function deterministicAuthStateLoadFailure(error: unknown) {
  if (error instanceof SyntaxError) return true;
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return true;
  return error instanceof Error && [
    "FULFILLMENT_AUTH_STATE_BINDING_INVALID",
    "FULFILLMENT_AUTH_STATE_REF_INVALID",
  ].includes(error.message);
}
async function saveAuthStateSafely(
  authStates: Pick<FulfillmentAuthStateStore, "save">,
  context: { storageState(): Promise<unknown> },
  input: { fulfillmentRef: string; siteId: string; credentialRef: string; contextGeneration: number },
) {
  try { return await authStates.save({ ...input, storageState: await context.storageState() } as never); }
  catch { return null; }
}
function safeCode(error: unknown) { return (error instanceof Error ? error.message : "unknown").replace(/[^A-Za-z0-9:_-]/gu, "_").slice(0, 120).toLowerCase(); }
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 40); }

const PERMANENT_UNSUPPORTED_RUNTIME_CODES = new Set([
  "current_control_mapping_invalid",
  "current_control_identity_mismatch",
  "current_control_not_unique",
  "current_control_required",
  "current_surface_required",
  "fulfillment_plan_has_no_current_action",
  "public_target_anchor_missing",
]);

const MUTATION_PREPARATION_CODES: ReadonlySet<string> = new Set([
  "PRE_SUBMIT_REQUEST_BLOCKED",
  "IDENTITY_UNREADABLE",
  "IDENTITY_MISMATCH",
  "CONTROL_NOT_UNIQUE",
  "SUBMITTER_UNPROVEN",
  "CONTRACT_INSPECTION_FAILED",
  "FORM_MISSING",
  "ENCTYPE_UNSUPPORTED",
  "FORM_DATA_NON_SERIALIZABLE",
]);

/**
 * Closed, value-free failure token for registration paths after a label-operated checkbox click (`A3-03`).
 * Maps only structured runtime/API error classes and explicit internal constants; arbitrary error messages
 * (which may embed URLs, query tokens, selectors, emails, or rendered page text) never leave this helper.
 */
function labelCheckedRegistrationFailureCode(
  error: unknown,
  fallback: "post_callback_failed" | "post_label_check_failed",
): string {
  if (error instanceof BrowserExecutionPreflightError) {
    return `browser:${browserExecutionPreflightDiagnosticCode(error)}`;
  }
  if (error instanceof FulfillmentSecretResolutionError) {
    return "secret_resolution_failed";
  }
  if (error instanceof FulfillmentPlanningStoppedError) {
    return "planning_transient";
  }
  if (error instanceof FulfillmentCaptchaBrokerError) {
    return "captcha_broker_failed";
  }
  if (error instanceof CaptchaCanonicalActionError) {
    return "captcha_canonical_action_failed";
  }
  if (error instanceof MutationActionPreparationError) {
    return MUTATION_PREPARATION_CODES.has(error.code)
      ? `preparation:${error.code.toLowerCase()}`
      : "preparation_failed";
  }
  if (error instanceof PlacementFulfillmentApiError) {
    const rawCode = /^API_\d{3}:/u.test(error.code) ? error.code.replace(/^API_\d{3}:/u, "") : error.code;
    if (safeListedPlacementFulfillmentApiDiagnostic(rawCode)) {
      return `api:${rawCode.toLowerCase()}`;
    }
    if (error.code.startsWith("API_TIMEOUT:")) return "api_timeout";
    if (error.code.startsWith("API_TRANSPORT:")) return "api_transport";
    if (typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status <= 499) {
      return "api_http_4xx";
    }
    if (typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 500 && error.status <= 599) {
      return "api_http_5xx";
    }
    return "api_failed";
  }
  if (error instanceof FulfillmentRuntimeTransientError) {
    if (error.message.startsWith("FULFILLMENT_PLANNING_TRANSIENT:")) return "planning_transient";
    if (error.message === "CAPTCHA_POST_SOLVE_MUTATION_GUARD_REJECTED") return "captcha_post_solve_mutation_guard_rejected";
    return fallback;
  }
  if (error instanceof Error) {
    if (error.message === "Scenario deadline exceeded") return "claim_deadline_exceeded";
    if (error.message === "CURRENT_CONTROL_IDENTITY_UNREADABLE") return "control_identity_unreadable";
    if (error.message === "CAPTCHA_POST_SOLVE_MUTATION_GUARD_REJECTED") return "captcha_post_solve_mutation_guard_rejected";
    const candidate = error.message.toLowerCase();
    if (PERMANENT_UNSUPPORTED_RUNTIME_CODES.has(candidate)) return candidate;
  }
  return fallback;
}

/**
 * Root2966: the closed token of a failed login-confirmation callback: its stage plus only the HTTP status class, a
 * timeout, a transport failure or a refused answer shape (the repository's own fixed codes). Anything else, including an
 * error that is not the repository's, is UNKNOWN. No API code, message, value or stack is kept.
 */
function loginEmailConfirmationCallbackFailure(stage: "LEASE" | "WAIT" | "ADMIT", error: unknown): string {
  let kind = "UNKNOWN";
  if (error instanceof PlacementFulfillmentApiError) {
    if (typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status <= 499) kind = "HTTP_4XX";
    else if (typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 500 && error.status <= 599) kind = "HTTP_5XX";
    else if (error.code.startsWith("API_TIMEOUT:")) kind = "TIMEOUT";
    else if (error.code.startsWith("API_TRANSPORT:")) kind = "TRANSPORT";
    else if (error.code === "LOGIN_EMAIL_CONFIRMATION_ANSWER_INVALID") kind = "ANSWER_INVALID";
  }
  const token = `${stage}_${kind}`;
  return LOGIN_EMAIL_CONFIRMATION_CALLBACK_FAILURE.test(token) ? token : `${stage}_UNKNOWN`;
}
