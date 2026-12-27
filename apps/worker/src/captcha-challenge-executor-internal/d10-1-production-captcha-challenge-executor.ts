import { type CaptchaConfig, solveCaptcha, type LegacyCaptchaSolveResult, type ImageGridClickSolveResult, type RecaptchaClickSolveResult, type VisualClickCoordinatesSolveResult, reportCaptchaProviderOutcome, persistVisualCaptchaRejection, type CaptchaProviderCheckpoint, type CaptchaProviderCheckpointSink, type CaptchaProxy } from "../captcha-client";
import { discoverCaptchaChallenge, injectCaptchaToken, PlaywrightStepError } from "../scenarios/playwright-steps";
import type { Page, ElementHandle } from "playwright";
import { type CaptchaChallengeArtifact, parseCaptchaChallengeArtifact, type CaptchaApplicationDiagnostic, hasCompleteCaptchaInstructionTarget, type CaptchaBoundedVisualRejectionDetails, type CaptchaProvider, isCaptchaProviderCompatible } from "@veriflow/shared";
import { type SecureImgVerificationAuthority, secureImgProofAccess, prepareSecureImgVerification, hasSecureImgVerificationProfile } from "../secureimg-verification";
import { persistCaptchaAttemptEvidence } from "../captcha-attempt-evidence";
import { trackedCaptchaPendingReadRequests, advancedCaptchaExecutionDeadline, validCaptchaRef, validHydrationBindingNonce, CaptchaObservationTimeoutError, CaptchaLeaseDeadlineError, CAPTCHA_ARTIFACT_RECHECK_WAIT_MS, sameCaptchaArtifact, captchaApplicationProgress, persistExternalCaptchaMarkers, timedOutCaptchaPages, captchaArtifactHash, safeTaskId, safeCost, imageHash, answerHash } from "./d0-0-fulfillment-captcha-contract-status";
import type { Dependencies, CaptchaLocator, CaptureVisualRejection, CaptchaHydrationSessionCookiePolicy, CaptchaHydrationFormScope, TokenApplyContract, BoundedCaptchaFormInvariant, BoundedVisualApplyHandles } from "./d0-0-fulfillment-captcha-contract-status";
import { assertCaptchaPostSolveMutationGuardsClean, FulfillmentCaptchaBrokerError, hasCurrentTrackedWrapper, captchaHydrationFormState, tokenCaptchaArtifactHash, captchaFormScopeAtIndex, boundedCaptchaDeadlineOperation, captchaFormScopeForMarker, imageCaptchaProofs, acquireBoundedCaptchaHandles, boundedVisualProviderDispatchSafe, retainedCaptchaGuardDiagnostic, captchaGridArtifactBindingHash, bindExactCaptchaApplyNodes, exactCaptchaApplyNodesStillBound, disposeExactCaptchaApplyNodes } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CaptchaApplyRequestContext, FulfillmentCaptchaHydrationAuthority, CaptchaRevealEffectReceipt } from "./d2-0-fulfillment-captcha-hydration-authority";
import { armCaptchaApplyGuard, findExactCustomImageGrid } from "./d6-0-arm-captcha-apply-guard";
import { waitForTrackedCaptchaReadQuiescence, captchaPreDispatchExecutionDeadline, boundedCaptchaObservation, captchaPreDispatchCaptureTimeoutMs, remainingCaptchaObservationMs, tokenApplyContractScope, sameCaptchaFormScope, captchaFormScopeBinding, boundedVisualSurfaceProofs, sameTokenApplyContract, tokenChallengeHash, disposeBoundedCaptchaFormInvariant, captchaGridBindingHash, currentRecaptchaTaskDefinition } from "./d1-0-image-captcha-topology-reason";
import type { FulfillmentCaptchaReceipt, TrackedRecaptchaContract, ExactCaptchaApplyNode } from "./d1-0-image-captcha-topology-reason";
import { normalizeCaptchaPreDispatchFailure, observeRedactedCaptchaSignals, captureTokenApplyContract, captchaGridArtifact, captchaRevealReason, rememberTokenCaptchaProof, normalizeCaptchaProviderFailure } from "./d3-0-captcha-blocked-request-diagnostic";
import type { CaptchaChallengeExecutionInput, CaptchaChallengeExecutionResult } from "./d3-0-captcha-blocked-request-diagnostic";
import { settleCaptchaRevealWithHydrationGrace, validCaptchaAuthorization, discoverCurrentCaptchaChallenge, recaptchaFormScope, classifyPostHydrationCaptureError, hasSafeTokenChallengeTopology, withCaptchaBlockedRequestDiagnostic } from "./d4-1-discover-current-captcha-challenge";
import { inspectFulfillmentCaptchaContractSnapshot } from "./d9-0-inspect-fulfillment-captcha-contract-snapshot";
import { recaptchaFrameTopology, findRecaptchaGrid, retainedCustomGridBindingHash, screenshotCustomImageGrid, boundedVisualApplyStepStillBound, recaptchaResponseFingerprint } from "./d3-3-bounded-visual-apply-step-still-bound";
import { waitForRecaptchaGrid, captureBoundedVisualCaptcha, withCaptchaApplicationDiagnostic } from "./d5-0-with-captcha-application-diagnostic";
import { revealExactCustomImageGrid } from "./d8-0-inspect-fulfillment-captcha-contract-once";
import { inspectMissingCaptchaContract } from "./d7-0-inspect-missing-captcha-contract";
import { captureBoundedCaptchaFormInvariant, boundedCaptchaFormInvariantStillBound } from "./d3-1-find-exact-custom-grid-trigger";
import { waitForCustomImageGridSettlement } from "./d7-1-arm-captcha-reveal-guard";
import { requireExactRecaptchaTopology, waitForRecaptchaResponse } from "./d4-3-captcha-hydration-form-scope";
import { setRecaptchaClickProof } from "./d2-1-same-clip";

/** One deep worker-owned CAPTCHA module. Callers provide durable authority and
 * receive a bounded outcome; reveal, artifact binding, provider dispatch and
 * application ordering stay private to this implementation. */
export class ProductionCaptchaChallengeExecutor {
  private readonly dependencies: Dependencies;

  constructor(
    private readonly config: CaptchaConfig & Readonly<{ callbackToken?: string }>,
    dependencies: Partial<Dependencies> = {},
  ) {
    this.dependencies = {
      discover: discoverCaptchaChallenge,
      solve: (input, config) => solveCaptcha(input, config) as Promise<LegacyCaptchaSolveResult | ImageGridClickSolveResult | RecaptchaClickSolveResult | VisualClickCoordinatesSolveResult>,
      apply: injectCaptchaToken,
      report: reportCaptchaProviderOutcome,
      ...dependencies,
    };
  }

  private armApplyGuard(
    page: Page,
    marker: CaptchaLocator,
    deadlineAt: number,
    strictVisualRealm = false,
    allowAmbientReads = false,
    requestContext?: CaptchaApplyRequestContext,
  ) {
    return armCaptchaApplyGuard(page, marker, deadlineAt, strictVisualRealm, allowAmbientReads, requestContext, this.config.callbackToken);
  }

  private async preProviderGuardClean(
    page: Page,
    guard: NonNullable<Awaited<ReturnType<typeof armCaptchaApplyGuard>>>,
    deadlineAt: number,
    allowAmbientReads = false,
  ) {
    return (allowAmbientReads || await waitForTrackedCaptchaReadQuiescence(page, deadlineAt))
      && !await guard.effect()
      && await assertCaptchaPostSolveMutationGuardsClean(page);
  }

  private pendingTrackedReadCount(page: Page) {
    return trackedCaptchaPendingReadRequests.get(page)?.size ?? 1;
  }

  async executeCurrent(page: Page, input: CaptchaChallengeExecutionInput): Promise<CaptchaChallengeExecutionResult> {
    const { workRef, workerId, pageState, repository, proxy, sessionCookiePolicy } = input;
    const advancedDeadlineAt = advancedCaptchaExecutionDeadline(
      input.advancedCaptchaEnabled === true,
      input.advancedCaptchaAuthorityExpiresAt,
      input.deadlineAt,
    );
    const advancedExecutionEnabled = advancedDeadlineAt !== null;
    const reveal = await repository.authorizeCaptchaReveal(workRef, { workerId, pageState });
    if (reveal?.dispatch === "RECONCILIATION_REQUIRED") {
      return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
    }
    if (reveal?.dispatch === "BUDGET_EXHAUSTED") {
      return Object.freeze({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: null });
    }
    // A replaced worker can close only the exact pre-provider lifecycle that
    // the API already proved as NO_GRID. This avoids another browser action
    // and keeps an orphaned reveal from being escalated as provider-ambiguous.
    if (reveal?.dispatch === "NO_ARTIFACT_REPLAY") {
      if (!validCaptchaRef(reveal.revealRef) || !validCaptchaRef(reveal.hydrationRef)) {
        return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
      }
      await repository.settleCaptchaReveal(workRef, {
        workerId,
        revealRef: reveal.revealRef,
        hydrationRef: reveal.hydrationRef,
        outcome: "NO_ARTIFACT",
        diagnosticCode: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID",
      });
      return Object.freeze({ kind: "BLOCKED", reason: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID", snapshot: null });
    }
    const deadlineAt = captchaPreDispatchExecutionDeadline(advancedDeadlineAt ?? input.deadlineAt);

    let artifact: CaptchaChallengeArtifact;
    let artifactRef: string;
    let triggerBindingHash: `sha256:${string}` | undefined;
    let hydrationAuthority: FulfillmentCaptchaHydrationAuthority | undefined;
    const artifactReplay = reveal?.dispatch === "ARTIFACT_READY";
    if (reveal?.dispatch === "ARTIFACT_READY") {
      if (reveal.authorized !== false || !validCaptchaRef(reveal.revealRef) || !validCaptchaRef(reveal.artifactRef)) {
        return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
      }
      try {
        artifact = parseCaptchaChallengeArtifact(reveal.artifact);
      } catch {
        return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
      }
      artifactRef = reveal.artifactRef;
      if (reveal.triggerBindingHash !== undefined) {
        if (!/^sha256:[a-f0-9]{64}$/u.test(reveal.triggerBindingHash)) {
          return Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
        }
        triggerBindingHash = reveal.triggerBindingHash as `sha256:${string}`;
      }
    } else {
    const hydrationBindingNonce = reveal?.hydrationBindingNonce;
    if (reveal?.authorized && reveal.dispatch === "REPLAY" && !validHydrationBindingNonce(hydrationBindingNonce)) {
      return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
    }
    if (!reveal?.authorized || !validCaptchaRef(reveal.revealRef)
      || !["CREATED", "REPLAY"].includes(reveal.dispatch)
      || !validHydrationBindingNonce(hydrationBindingNonce)) {
      return Object.freeze({ kind: "BLOCKED", reason: "CUSTOM_GRID_HYDRATION_REPLAY", snapshot: null });
    }

    let hydrationRef: string | undefined;
    let rejectionEvidenceAttempted = false;
    const captureRejection: CaptureVisualRejection | undefined = this.config.artifactsDir && advancedExecutionEnabled
      && reveal.dispatch === "CREATED" && sessionCookiePolicy?.emptyContextProven === true
      ? async (capture) => {
          if (rejectionEvidenceAttempted || !hydrationRef) return;
          rejectionEvidenceAttempted = true;
          try {
            const evidence = await capture();
            if (evidence) await persistVisualCaptchaRejection(evidence, { workRef, revealRef: reveal.revealRef }, this.config, deadlineAt);
          } catch (error) {
            if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
            // A diagnostic screenshot is optional; never dispatch to a provider to obtain it.
          }
        }
      : undefined;
    hydrationAuthority = Object.freeze({
      bind: async (request, timeoutMs) => {
        if (!/^sha256:[a-f0-9]{64}$/u.test(request.triggerBindingHash)) {
          throw new Error("CAPTCHA_TRIGGER_BINDING_INVALID");
        }
        triggerBindingHash = request.triggerBindingHash as `sha256:${string}`;
        const response = await repository.bindCaptchaHydration(workRef, {
          workerId,
          revealRef: reveal.revealRef,
          hydrationBindingNonce,
          ...request,
        }, timeoutMs);
        if (!response?.bound || !validCaptchaRef(response.bindingRef)
          || typeof response.requestFingerprint !== "string") {
          throw new Error("CAPTCHA_HYDRATION_BIND_INVALID");
        }
        return response;
      },
      authorize: async (request, timeoutMs) => {
        if (request.triggerBindingHash !== triggerBindingHash) {
          throw new Error("CAPTCHA_TRIGGER_BINDING_MISMATCH");
        }
        const response = await repository.authorizeCaptchaHydration(workRef, {
          workerId,
          revealRef: reveal.revealRef,
          ...request,
        }, timeoutMs);
        if (!response?.authorized || !validCaptchaRef(response.hydrationRef) || response.dispatch !== "CREATED") {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_REPLAY");
        }
        hydrationRef = response.hydrationRef;
        return response;
      },
      settle: async (settlement, timeoutMs) => {
        const response = await repository.settleCaptchaHydration(workRef, { workerId, ...settlement }, timeoutMs);
        if (!response?.settled) throw new Error("CAPTCHA_HYDRATION_SETTLEMENT_INVALID");
      },
    });

    try {
      artifact = await boundedCaptchaObservation(
        page,
        () => this.revealAndCaptureCurrent(
          page,
          deadlineAt,
          hydrationAuthority,
          sessionCookiePolicy,
          reveal.dispatch === "CREATED",
          undefined,
          undefined,
          advancedExecutionEnabled,
          captureRejection,
        ),
        captchaPreDispatchCaptureTimeoutMs(deadlineAt),
      );
    } catch (caughtError) {
      const error = caughtError instanceof CaptchaObservationTimeoutError || caughtError instanceof CaptchaLeaseDeadlineError
        ? normalizeCaptchaPreDispatchFailure(caughtError)
        : caughtError;
      if (reveal.dispatch === "REPLAY") {
        return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
      }
      if (!(error instanceof FulfillmentCaptchaBrokerError)) {
        const settled = await settleCaptchaRevealWithHydrationGrace(repository, workRef, {
          workerId,
          revealRef: reveal.revealRef,
          ...(hydrationRef ? { hydrationRef } : {}),
          outcome: "DISPATCH_AMBIGUOUS",
        }, deadlineAt);
        if (settled === null) return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
        throw error;
      }
      const outcome = error.dispatchState === "NOT_DISPATCHED"
        ? error.code === "UNSUPPORTED" ? "UNSUPPORTED" as const : "NO_ARTIFACT" as const
        : "DISPATCH_AMBIGUOUS" as const;
      const settled = await settleCaptchaRevealWithHydrationGrace(repository, workRef, {
        workerId,
        revealRef: reveal.revealRef,
        ...(hydrationRef ? { hydrationRef } : {}),
        outcome,
        ...(outcome === "NO_ARTIFACT" || outcome === "UNSUPPORTED" ? { diagnosticCode: error.reason } : {}),
        ...(error.boundedVisualDiagnostic ? { diagnosticDetails: error.boundedVisualDiagnostic } : {}),
      }, deadlineAt);
      if (settled === null) return Object.freeze({ kind: "UNCERTAIN", snapshot: null });
      if (error.reason === "CAPTCHA_POST_HYDRATION_RENDER_PENDING") {
        return Object.freeze({ kind: "UNCERTAIN", reason: error.reason, snapshot: null });
      }
      return Object.freeze({ kind: "BLOCKED", reason: error.reason, snapshot: null });
    }

    const revealSettlement = await settleCaptchaRevealWithHydrationGrace(repository, workRef, {
      workerId,
      revealRef: reveal.revealRef,
      ...(hydrationRef ? { hydrationRef } : {}),
      outcome: "ARTIFACT_READY",
      artifact,
    }, deadlineAt);
    if (revealSettlement === null) {
      return Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
    }
    if (!revealSettlement?.settled || !validCaptchaRef(revealSettlement.artifactRef)) {
      throw new Error("CAPTCHA_ARTIFACT_SETTLEMENT_INVALID");
    }
    artifactRef = revealSettlement.artifactRef;
    }

    let currentArtifact: CaptchaChallengeArtifact | undefined;
    let currentArtifactError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        currentArtifact = await this.revealAndCaptureCurrent(page, deadlineAt, hydrationAuthority, sessionCookiePolicy, false, artifact, undefined, advancedExecutionEnabled);
        currentArtifactError = undefined;
        break;
      } catch (error) {
        currentArtifactError = error;
        const waitMs = Math.min(CAPTCHA_ARTIFACT_RECHECK_WAIT_MS, Math.floor(deadlineAt - Date.now() - 1));
        // A newly hydrated custom grid can briefly remain visible while its
        // exact image/node contract is still settling. Recheck that same
        // already-bound artifact once; never reveal again or authorize/pay a
        // provider until the identical challenge is proven.
        const retryExactChallenge = attempt === 0 && !artifactReplay && waitMs > 0
          && error instanceof FulfillmentCaptchaBrokerError
          && error.code === "UNSUPPORTED" && error.dispatchState === "NOT_DISPATCHED"
          && error.reason === "EXACT_CHALLENGE";
        if (!retryExactChallenge) break;
        await page.waitForTimeout(waitMs);
      }
    }
    if (!currentArtifact) {
      const reason = currentArtifactError instanceof FulfillmentCaptchaBrokerError
        ? currentArtifactError.reason
        : "IMAGE_CHALLENGE_AMBIGUOUS";
      return artifactReplay
        ? Object.freeze({ kind: "UNCERTAIN", snapshot: artifact })
        : Object.freeze({ kind: "BLOCKED", reason, snapshot: artifact });
    }
    if (!sameCaptchaArtifact(artifact, currentArtifact)) {
      return artifactReplay
        ? Object.freeze({ kind: "UNCERTAIN", snapshot: artifact })
        : Object.freeze({ kind: "BLOCKED", reason: "IMAGE_CHALLENGE_AMBIGUOUS", snapshot: artifact });
    }

    const authorizationInput = { workerId, pageState, artifactRef };
    let authorizationResponse = await repository.authorizeCaptcha(workRef, authorizationInput);
    if (!authorizationResponse.authorized) {
      return authorizationResponse.dispatch === "BUDGET_EXHAUSTED"
        ? Object.freeze({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: artifact })
        : Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
    }
    if (!validCaptchaAuthorization(authorizationResponse)) throw new Error("CAPTCHA_AUTHORIZATION_INVALID");
    if (authorizationResponse.dispatch === "REPLAY"
      && authorizationResponse.providerDispatchProof === "TASK_NOT_CREATED"
      && authorizationResponse.settlementOutcome === "NOT_DISPATCHED") {
      authorizationResponse = await repository.authorizeCaptcha(workRef, authorizationInput);
      if (!authorizationResponse.authorized) {
        return authorizationResponse.dispatch === "BUDGET_EXHAUSTED"
          ? Object.freeze({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: artifact })
          : Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
      }
      if (!validCaptchaAuthorization(authorizationResponse)) throw new Error("CAPTCHA_AUTHORIZATION_INVALID");
    }
    const authorization = authorizationResponse;
    if (authorization.dispatch !== "CREATED") {
      return Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
    }
    if (authorization.captchaBindingHash !== undefined
      && authorization.captchaBindingHash !== artifact.bindingHash) {
      await repository.settleCaptcha(workRef, {
        workerId,
        authorizationRef: authorization.authorizationRef,
        outcome: "NOT_DISPATCHED",
        provider: authorization.provider,
        applied: false,
      });
      return Object.freeze({ kind: "BLOCKED", reason: "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH", snapshot: artifact });
    }

    let checkpointTerminal: "BUDGET_EXHAUSTED" | "RECONCILIATION_REQUIRED" | null = null;
    let solvedCheckpoint: CaptchaProviderCheckpoint | undefined;
    let solvedCheckpointAcknowledged = false;
    let solvedCheckpointRetryUsed = false;
    const recordCaptchaProgress: CaptchaProviderCheckpointSink = async (checkpoint, timing) => {
      const isSolved = checkpoint.phase === "ATTEMPT_FINISHED" && checkpoint.classification === "solved"
        && checkpoint.dispatchState === "CONFIRMED" && checkpoint.provider === authorization.provider && checkpoint.taskId !== undefined;
      if (isSolved) solvedCheckpoint = Object.freeze({ ...checkpoint });
      const callbackDeadlineAt = Math.min(deadlineAt, timing?.deadlineAt ?? Number.POSITIVE_INFINITY);
      const timeoutMs = Math.floor(callbackDeadlineAt - Date.now());
      if (timeoutMs <= 0) throw new Error("CAPTCHA_PROVIDER_CHECKPOINT_DEADLINE_ELAPSED");
      const recorded = await repository.recordCaptchaProgress(workRef, {
        workerId,
        authorizationRef: authorization.authorizationRef,
        ...checkpoint,
      }, timeoutMs);
      if (!recorded.recorded) {
        checkpointTerminal = recorded.dispatch;
        throw new Error(`CAPTCHA_${recorded.dispatch}`);
      }
      if (isSolved) solvedCheckpointAcknowledged = true;
      return { replay: recorded.replay };
    };
    try {
      await recordCaptchaProgress({
        provider: authorization.provider,
        phase: "BROKER_STARTED",
        dispatchState: "NOT_DISPATCHED",
      });
    } catch (error) {
      if (checkpointTerminal === "BUDGET_EXHAUSTED") {
        return Object.freeze({ kind: "BLOCKED", reason: "CAPTCHA_BUDGET_EXHAUSTED", snapshot: artifact });
      }
      if (checkpointTerminal === "RECONCILIATION_REQUIRED") {
        return Object.freeze({ kind: "UNCERTAIN", snapshot: artifact });
      }
      throw error;
    }

    const verificationAuthority: SecureImgVerificationAuthority = {
      workRef, workerId, authorizationRef: authorization.authorizationRef, artifactRef,
      authorize: async (request, timeoutMs) => {
        if (!repository.authorizeCaptchaVerification) throw new Error("CAPTCHA_VERIFICATION_CALLBACK_MISSING");
        const authorizeVerification = repository.authorizeCaptchaVerification.bind(repository);
        const callbackDeadlineAt = Math.min(deadlineAt, Date.now() + timeoutMs);
        if (!solvedCheckpoint || String(solvedCheckpoint.taskId) !== request.taskId || solvedCheckpoint.provider !== request.provider) throw new Error("CAPTCHA_SOLVED_CHECKPOINT_MISSING");
        if (!solvedCheckpointAcknowledged) {
          if (solvedCheckpointRetryUsed) throw new Error("CAPTCHA_SOLVED_CHECKPOINT_UNACKNOWLEDGED");
          solvedCheckpointRetryUsed = true;
          await recordCaptchaProgress(solvedCheckpoint, { deadlineAt: callbackDeadlineAt });
        }
        if (!solvedCheckpointAcknowledged) throw new Error("CAPTCHA_SOLVED_CHECKPOINT_UNACKNOWLEDGED");
        const remainingMs = Math.floor(callbackDeadlineAt - Date.now());
        if (remainingMs <= 0) throw new Error("CAPTCHA_VERIFICATION_CALLBACK_DEADLINE");
        return authorizeVerification(workRef, request, remainingMs);
      },
      settle: async (verificationRef, outcome, timeoutMs) => {
        if (!repository.settleCaptchaVerification) throw new Error("CAPTCHA_VERIFICATION_CALLBACK_MISSING");
        const result = await repository.settleCaptchaVerification(workRef, { schemaVersion: "captcha-verification-settle/v1", workerId, verificationRef, outcome }, timeoutMs);
        if (!result.settled || result.verificationRef !== verificationRef || result.outcome !== outcome) throw new Error("CAPTCHA_VERIFICATION_SETTLEMENT_INVALID");
      },
    };
    let receipt: FulfillmentCaptchaReceipt;
    try {
      receipt = await this.solveCurrent(
        page,
        deadlineAt,
        authorization.provider,
        proxy,
        artifact.bindingHash,
        recordCaptchaProgress,
        sessionCookiePolicy,
        artifact.snapshot.challengeHash,
        artifact,
        triggerBindingHash,
        advancedExecutionEnabled,
        verificationAuthority,
      );
    } catch (error) {
      if (!(error instanceof FulfillmentCaptchaBrokerError)) throw error;
      const reason = artifact.snapshot.render === "token" && error.reason === "MIXED_CHALLENGE_FAMILIES"
        ? "IMAGE_CHALLENGE_AMBIGUOUS" as const
        : error.reason === "NO_CHALLENGE" ? "CAPTCHA_EXECUTION_FAILED" as const : error.reason;
      const applicationDiagnostic: CaptchaApplicationDiagnostic = Object.freeze({
        ...(error.applicationDiagnostic ?? {
          schemaVersion: "captcha-application/v1" as const,
          ...captchaApplicationProgress(),
          stage: "UNCLASSIFIED" as const,
        }),
        reason,
      });
      const explicitlyRejected = error.reason === "CAPTCHA_VERIFY_RESPONSE_REJECTED"
        && error.dispatchState === "CONFIRMED" && Boolean(error.receipt?.taskId);
      await repository.settleCaptcha(workRef, {
        workerId,
        authorizationRef: authorization.authorizationRef,
        outcome: error.dispatchState === "NOT_DISPATCHED" ? "NOT_DISPATCHED" : explicitlyRejected ? "REJECTED" : "DISPATCH_AMBIGUOUS",
        provider: authorization.provider,
        ...(error.receipt?.taskId || error.providerTaskId ? { taskId: error.receipt?.taskId ?? error.providerTaskId } : {}),
        ...(error.receipt?.actualUsd !== undefined ? { actualUsd: error.receipt.actualUsd } : {}),
        ...(error.diagnosticSuffix ? { diagnosticSuffix: error.diagnosticSuffix } : {}),
        ...(error.diagnosticProjection ? { diagnosticProjection: error.diagnosticProjection } : {}),
        applicationDiagnostic,
        applied: false,
      });
      return error.dispatchState === "NOT_DISPATCHED" || explicitlyRejected
        ? Object.freeze({ kind: "BLOCKED", reason, snapshot: artifact })
        : Object.freeze({ kind: "UNCERTAIN", reason, applicationDiagnostic, ...(error.receipt ? { receipt: error.receipt } : {}), snapshot: artifact });
    }

    await repository.settleCaptcha(workRef, {
      workerId,
      authorizationRef: authorization.authorizationRef,
      outcome: "SOLVED",
      provider: authorization.provider,
      ...(receipt.taskId ? { taskId: receipt.taskId } : {}),
      ...(receipt.actualUsd !== undefined ? { actualUsd: receipt.actualUsd } : {}),
      applied: true,
    });
    if (receipt.taskId) {
      await this.dependencies.report(
        receipt.provider,
        receipt.taskId,
        "correct",
        this.config,
        Math.max(1, Math.min(5_000, deadlineAt - Date.now())),
      ).catch(() => undefined);
    }
    const current = await inspectFulfillmentCaptchaContractSnapshot(page, this.dependencies.discover, advancedExecutionEnabled);
    if (current.blocking && receipt.taskId && artifact.artifactKind === "image_grid_click" && this.config.artifactsDir) {
      await persistExternalCaptchaMarkers(page, this.config.artifactsDir, receipt, "markers_after_solve", deadlineAt);
      // Diagnose a post-solve blocker without retaining DOM text, attributes, tokens or cookies.
      try {
        const access = secureImgProofAccess(page);
        const signals = await boundedCaptchaObservation(page, () => page.evaluate((access) => {
          const api = access ? (window as unknown as Record<string, any>)[access.ref] : null;
          const visible = (node: Element) => {
            const style = getComputedStyle(node);
            return !(node as HTMLElement).hidden && node.getAttribute("aria-hidden") !== "true"
              && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && node.getClientRects().length > 0;
          };
          const markers = Array.from(document.querySelectorAll("[class*='captcha' i], [id*='captcha' i]")).slice(0, 256);
          const covered = (node: Element) => typeof api === "function" && api(access!.token, "covered", node) === true;
          const unresolved = markers.filter((node) => visible(node) && !covered(node));
          const widget = document.querySelector("#captcha_window");
          return { ...(typeof api === "function" ? api(access!.token, "diagnose") : {}), profilePresent: !!access, proofApiPresent: typeof api === "function",
            proofAccepted: typeof api === "function" && api(access!.token, "accepted") === true,
            genericMarkers: markers.length, visibleGenericMarkers: markers.filter(visible).length,
            coveredMarkers: markers.filter(covered).length, uncoveredVisibleMarkers: unresolved.length,
            uncoveredInsideWidget: unresolved.filter((node) => widget?.contains(node)).length,
            uncoveredAncestors: unresolved.filter((node) => widget && node !== widget && node.contains(widget)).length,
            uncoveredErrorMarkers: unresolved.filter((node) => /(?:error|invalid|incorrect)/i.test(`${node.id} ${node.className}`)).length,
            uncoveredElsewhere: unresolved.filter((node) => !widget || !widget.contains(node) && !node.contains(widget)).length };
        }, access), Math.min(500, remainingCaptchaObservationMs(page, deadlineAt)));
        if (signals) await persistCaptchaAttemptEvidence(this.config.artifactsDir, { provider: receipt.provider, taskId: receipt.taskId },
          { stage: "reinspection", status: current.status, reason: current.reason, kind: current.kind, blocking: current.blocking, signals }, deadlineAt);
      } catch { /* Diagnostics cannot change the existing fail-closed outcome. */ }
    }
    return current.blocking
      ? Object.freeze({ kind: "UNCERTAIN", reason: current.reason, receipt, snapshot: artifact })
      : Object.freeze({ kind: "CLEARED", receipt, snapshot: artifact });
  }

  private async revealAndCaptureCurrent(
    page: Page,
    deadlineAt: number,
    hydrationAuthority: FulfillmentCaptchaHydrationAuthority | undefined,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
    allowReveal = true,
    expectedArtifact?: CaptchaChallengeArtifact,
    hydrationScope?: CaptchaHydrationFormScope,
    advancedExecutionEnabled = false,
    captureRejection?: CaptureVisualRejection,
  ): Promise<CaptchaChallengeArtifact> {
    if (timedOutCaptchaPages.has(page)) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CAPTCHA_OBSERVATION_TIMEOUT");
    }
    const topology = recaptchaFrameTopology(page);
    if (topology.ambiguous) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
    if (topology.fallback) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "RECAPTCHA_FALLBACK_CONTRACT");
    if (topology.unsupportedProvider) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "RECAPTCHA_PROVIDER_FRAME_UNSUPPORTED");

    let discovered: Awaited<ReturnType<typeof discoverCurrentCaptchaChallenge>> | null = null;
    try {
      discovered = await boundedCaptchaObservation(
        page,
        () => discoverCurrentCaptchaChallenge(page, this.dependencies.discover),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
    } catch (error) {
      if (!(error instanceof PlaywrightStepError) || error.errorType !== "captcha") throw error;
    }
    if (discovered?.challenge) {
      const challenge = discovered.challenge;
      const tokenSignals = await boundedCaptchaObservation(
        page,
        () => observeRedactedCaptchaSignals(page),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      const providerWrapperOnly = tokenSignals.imageContract === "UNKNOWN"
        && tokenSignals.unknownReason === "VISIBLE_GENERIC_MARKER"
        && !tokenSignals.genericFrame
        && !tokenSignals.customGrid
        && await boundedCaptchaObservation(
          page,
          () => hasCurrentTrackedWrapper(page, discovered!.tracked),
          remainingCaptchaObservationMs(page, deadlineAt),
        );
      if (tokenSignals.imageContract !== "NONE" && !providerWrapperOnly) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MIXED_CHALLENGE_FAMILIES");
      }
      const applyContract = await boundedCaptchaObservation(
        page,
        () => captureTokenApplyContract(page, challenge, discovered!.tracked),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      if (!applyContract) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT");
      }
      const artifactScope = tokenApplyContractScope(applyContract);
      if (hydrationScope && !sameCaptchaFormScope(artifactScope, hydrationScope)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
      }
      const challengeHash = tokenCaptchaArtifactHash(challenge, applyContract);
      return Object.freeze({
        schemaVersion: "captcha-challenge-artifact/v1",
        artifactKind: challenge.kind,
        ...(challenge.apiDomain ? { apiDomain: challenge.apiDomain } : {}),
        ...(challenge.kind === "recaptcha_v3" && challenge.isEnterprise === true ? { enterprise: true as const } : {}),
        bindingHash: challengeHash,
        snapshot: Object.freeze({
          schemaVersion: "captcha-challenge-snapshot/v1",
          challengeHash,
          realm: challenge.kind === "recaptcha_v3" ? "main" : "child-frame",
          render: "token",
          imageCount: 0,
        }),
      });
    }

    const signals = await boundedCaptchaObservation(
      page,
      () => observeRedactedCaptchaSignals(page),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    if (signals.imageContract === "EXACT_EMPTY" && signals.imageBinding) {
      const binding = signals.imageBinding;
      const artifactScope = await captchaFormScopeAtIndex(page, binding.formIndex, deadlineAt);
      if (!artifactScope) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (hydrationScope && !sameCaptchaFormScope(artifactScope, hydrationScope)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
      }
      const form = page.locator("form").nth(binding.formIndex);
      const image = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => form.locator("img, canvas").nth(binding.imageIndex).screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      const bindingHash = captchaArtifactHash(JSON.stringify(binding), captchaFormScopeBinding(artifactScope));
      const challengeHash = captchaArtifactHash(image, bindingHash);
      return Object.freeze({
        schemaVersion: "captcha-challenge-artifact/v1",
        artifactKind: "image_to_text",
        bindingHash,
        snapshot: Object.freeze({
          schemaVersion: "captcha-challenge-snapshot/v1",
          challengeHash,
          realm: "main",
          render: "image",
          imageCount: 1,
        }),
      });
    }

    if (advancedExecutionEnabled && (topology.anchor || topology.challenge)) {
      const artifactScope = await recaptchaFormScope(page, deadlineAt);
      if (!artifactScope) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (hydrationScope && !sameCaptchaFormScope(artifactScope, hydrationScope)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
      }
      let grid = topology.challenge ? await findRecaptchaGrid(topology.challenge, deadlineAt) : null;
      if (!grid && topology.anchor && allowReveal) {
        const checkbox = topology.anchor.locator("#recaptcha-anchor");
        if (await boundedCaptchaObservation(page, () => checkbox.count(), remainingCaptchaObservationMs(page, deadlineAt)) !== 1) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
        }
        await boundedCaptchaDeadlineOperation(page, deadlineAt, (windowMs) => checkbox.click({ timeout: Math.min(5_000, windowMs) }));
        grid = await waitForRecaptchaGrid(page, deadlineAt);
      }
      if (!grid) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      if (!hasCompleteCaptchaInstructionTarget(grid.task)) {
        throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
      }
      const image = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => grid!.image.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      return captchaGridArtifact("recaptcha_click", grid.size, grid.tiles.length, grid.task, image, "child-frame", artifactScope);
    }

    const visualDiagnostics: CaptchaBoundedVisualRejectionDetails[] = [];
    if (advancedExecutionEnabled) {
      const existingGrid = await findExactCustomImageGrid(page, deadlineAt);
      if (!existingGrid) {
        const existingVisual = await captureBoundedVisualCaptcha(
          page,
          deadlineAt,
          hydrationScope,
          expectedArtifact,
          visualDiagnostics,
          captureRejection,
        );
        if (existingVisual) {
          if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
          }
          return existingVisual.artifact;
        }
      }
      const retainedBindingHash = existingGrid
        ? await retainedCustomGridBindingHash(page, existingGrid, deadlineAt)
        : undefined;
      const revealed = existingGrid || !allowReveal ? null : await revealExactCustomImageGrid(
        page,
        deadlineAt,
        undefined,
        hydrationAuthority,
        this.config.callbackToken,
        sessionCookiePolicy,
        async (scope) => {
          try {
            const artifact = await this.revealAndCaptureCurrent(page, deadlineAt, hydrationAuthority, sessionCookiePolicy, false, undefined, scope, advancedExecutionEnabled, captureRejection);
            return Object.freeze({ kind: "ARTIFACT" as const, artifact });
          } catch (error) {
            return classifyPostHydrationCaptureError(error);
          }
        },
      );
      if (revealed && "artifact" in revealed) return revealed.artifact;
      const grid = existingGrid ?? revealed?.grid;
      if (grid) {
        try {
          const artifactScope = await captchaFormScopeForMarker(page, grid.marker, deadlineAt);
          if (!artifactScope || hydrationScope && !sameCaptchaFormScope(artifactScope, hydrationScope)) {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
          }
          if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
          }
          const effect = revealed ? await revealed.boundary.effect() : null;
          if (effect) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, captchaRevealReason(effect), effect.diagnosticSuffix, effect.diagnosticProjection);
          if (!hasCompleteCaptchaInstructionTarget(grid.task)) {
            throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
          }
          const image = await screenshotCustomImageGrid(page, grid, deadlineAt);
          const releaseEffect = revealed ? await revealed.boundary.release() : null;
          if (releaseEffect) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, captchaRevealReason(releaseEffect), releaseEffect.diagnosticSuffix, releaseEffect.diagnosticProjection);
          return captchaGridArtifact(
            "image_grid_click",
            grid.size,
            grid.images.length,
            grid.task,
            image,
            "main",
            artifactScope,
          );
        } catch (error) {
          if (revealed && timedOutCaptchaPages.has(page)) revealed.boundary.abandon();
          throw error;
        }
      }
    }

    if (!allowReveal) {
      const visual = await captureBoundedVisualCaptcha(page, deadlineAt, hydrationScope, expectedArtifact, visualDiagnostics, captureRejection);
      if (visual) {
        if (hydrationScope && await captchaHydrationFormState(page, hydrationScope, deadlineAt) !== "BOUND_EMPTY") {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_FORM_FILLED");
        }
        return visual.artifact;
      }
    }

    const inspection = await inspectMissingCaptchaContract(page, undefined, advancedExecutionEnabled);
    if (!allowReveal && hydrationScope && visualDiagnostics.length > 0 && (inspection.reason.startsWith("CUSTOM_GRID_")
      || inspection.reason === "CUSTOM_IMAGE_GRID_UNPROVEN" || inspection.reason === "VISIBLE_GENERIC_MARKER")) {
      const diagnostic = visualDiagnostics.at(-1)!;
      throw new FulfillmentCaptchaBrokerError(
        "CONTRACT_INVALID",
        "NOT_DISPATCHED",
        undefined,
        "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        diagnostic,
      );
    }
    throw new FulfillmentCaptchaBrokerError(
      inspection.status === "SUPPORTED" ? "UNSUPPORTED" : "CONTRACT_INVALID",
      "NOT_DISPATCHED",
      undefined,
      inspection.reason,
    );
  }

  private async solveCurrent(
    page: Page,
    deadlineAt: number,
    provider: CaptchaProvider,
    proxy?: CaptchaProxy,
    expectedBindingHash?: string,
    onProviderCheckpoint?: CaptchaProviderCheckpointSink,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
    expectedChallengeHash?: string,
    expectedArtifact?: CaptchaChallengeArtifact,
    expectedTriggerBindingHash?: string,
    advancedExecutionEnabled = false,
    verificationAuthority?: SecureImgVerificationAuthority,
  ): Promise<FulfillmentCaptchaReceipt> {
    if (timedOutCaptchaPages.has(page)) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CAPTCHA_OBSERVATION_TIMEOUT");
    }
    if (expectedArtifact?.artifactKind === "visual_click_coordinates"
      || expectedArtifact?.artifactKind === "image_grid_click" && expectedArtifact.bindingHash
        && boundedVisualSurfaceProofs.get(page)?.has(expectedArtifact.bindingHash)) {
      if (!advancedExecutionEnabled) {
        throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_ADVANCED_AUTHORITY_REQUIRED");
      }
      return this.solveBoundedVisualCurrent(page, deadlineAt, provider, expectedArtifact, onProviderCheckpoint, sessionCookiePolicy, verificationAuthority);
    }
    const customGridTriggerBindingHash = expectedTriggerBindingHash
      ?? (expectedArtifact ? undefined : expectedBindingHash);
    let challenge: Awaited<ReturnType<typeof discoverCaptchaChallenge>>;
    let tracked: TrackedRecaptchaContract | null = null;
    try {
      const topology = recaptchaFrameTopology(page);
      if (topology.ambiguous) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
      }
      if (topology.fallback) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "RECAPTCHA_FALLBACK_CONTRACT");
      }
      if (topology.unsupportedProvider) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "RECAPTCHA_PROVIDER_FRAME_UNSUPPORTED");
      }
      const discovery = await boundedCaptchaObservation(
        page,
        () => discoverCurrentCaptchaChallenge(page, this.dependencies.discover),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      challenge = discovery.challenge;
      tracked = discovery.tracked;
      if (!challenge) {
        const inspection = await boundedCaptchaObservation(
          page,
          () => inspectMissingCaptchaContract(page, undefined, advancedExecutionEnabled, customGridTriggerBindingHash),
          remainingCaptchaObservationMs(page, deadlineAt),
        );
        if (inspection.status === "SUPPORTED" && inspection.kind === "image_to_text") {
          if (!inspection.blocking) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_ANSWER_UNPROVEN");
          return await this.solveImageCurrent(page, deadlineAt, provider, onProviderCheckpoint, expectedBindingHash, expectedChallengeHash, sessionCookiePolicy);
        }
        if (inspection.status === "SUPPORTED" && inspection.kind === "image_grid_click") {
          return await this.solveImageGridCurrent(page, deadlineAt, provider, customGridTriggerBindingHash, undefined, onProviderCheckpoint, sessionCookiePolicy, expectedChallengeHash);
        }
        if (inspection.status === "SUPPORTED" && inspection.kind === "recaptcha_click") {
          return await this.solveRecaptchaClickCurrent(page, deadlineAt, provider, onProviderCheckpoint, expectedChallengeHash, sessionCookiePolicy);
        }
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, inspection.reason);
      }
      const signals = await boundedCaptchaObservation(
        page,
        () => observeRedactedCaptchaSignals(page),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      const providerWrapperOnly = signals.imageContract === "UNKNOWN"
        && signals.unknownReason === "VISIBLE_GENERIC_MARKER"
        && !signals.genericFrame
        && !signals.customGrid
        && await boundedCaptchaObservation(
          page,
          () => hasCurrentTrackedWrapper(page, tracked),
          remainingCaptchaObservationMs(page, deadlineAt),
        );
      if (signals.imageContract !== "NONE" && !providerWrapperOnly) {
        throw new FulfillmentCaptchaBrokerError(
          "CONTRACT_INVALID",
          "NOT_DISPATCHED",
          undefined,
          expectedArtifact?.snapshot.render === "token" ? "IMAGE_CHALLENGE_AMBIGUOUS" : "MIXED_CHALLENGE_FAMILIES",
        );
      }
    } catch (error) {
      if (error instanceof FulfillmentCaptchaBrokerError) throw error;
      if (error instanceof CaptchaObservationTimeoutError) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CAPTCHA_OBSERVATION_TIMEOUT");
      }
      if (error instanceof CaptchaLeaseDeadlineError) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "CAPTCHA_LEASE_DEADLINE_ELAPSED");
      }
      if (error instanceof PlaywrightStepError && error.errorType === "captcha") {
        const topology = recaptchaFrameTopology(page);
        if (advancedExecutionEnabled && topology.ambiguous) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
        }
        if (advancedExecutionEnabled && (topology.anchor || topology.challenge)) {
          try {
            return await this.solveRecaptchaClickCurrent(page, deadlineAt, provider, onProviderCheckpoint, expectedChallengeHash, sessionCookiePolicy);
          } catch (fallbackError) {
            if (fallbackError instanceof FulfillmentCaptchaBrokerError) throw fallbackError;
            if (fallbackError instanceof CaptchaObservationTimeoutError) {
              throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CAPTCHA_OBSERVATION_TIMEOUT");
            }
            if (fallbackError instanceof CaptchaLeaseDeadlineError) {
              throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "CAPTCHA_LEASE_DEADLINE_ELAPSED");
            }
            throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "NO_CHALLENGE");
          }
        }
        const reason = error.context.manualReviewCode === "legacy_captcha_ambiguous"
          ? "MULTIPLE_CHALLENGES"
          : "MALFORMED_PROVIDER_CONTRACT";
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, reason);
      }
      // Discovery happens before any paid provider request. Normalize an
      // unexpected discovery failure so the already-created authorization is
      // durably settled and can never be mistaken for an ambiguous dispatch.
      throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "NO_CHALLENGE");
    }
    let applyContract: TokenApplyContract | null;
    try {
      applyContract = await boundedCaptchaObservation(
        page,
        () => captureTokenApplyContract(page, challenge, tracked),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
    } catch (error) {
      if (error instanceof FulfillmentCaptchaBrokerError) throw error;
      throw normalizeCaptchaPreDispatchFailure(error);
    }
    if (!applyContract) {
      throw new FulfillmentCaptchaBrokerError(
        "CONTRACT_INVALID",
        "NOT_DISPATCHED",
        undefined,
        expectedArtifact?.snapshot.render === "token" ? "IMAGE_CHALLENGE_AMBIGUOUS" : "PROVIDER_RESPONSE_FIELD_MISSING_CONTRACT",
      );
    }
    const tokenArtifactHash = tokenCaptchaArtifactHash(challenge, applyContract);
    if (expectedChallengeHash !== undefined && expectedChallengeHash !== tokenArtifactHash
      || expectedBindingHash !== undefined && expectedBindingHash !== tokenArtifactHash) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
    }
    const providerGuard = await this.armApplyGuard(page, page.locator("form").nth(applyContract.formIndex), deadlineAt, false, false, {
      bindingHash: tokenArtifactHash, formActionTarget: tokenApplyContractScope(applyContract).actionTarget, sessionCookiePolicy,
    });
    if (!providerGuard) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
    }
    let providerGuardReleased = false;
    let receipt: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }> | undefined;
    let providerCallStarted = false;
    try {
      const cookies = await boundedCaptchaObservation(page, () => page.context().cookies(page.url()), remainingCaptchaObservationMs(page, deadlineAt));
      const userAgent = await boundedCaptchaObservation(page, () => page.evaluate(() => navigator.userAgent), remainingCaptchaObservationMs(page, deadlineAt));
      if (!await this.preProviderGuardClean(page, providerGuard, deadlineAt)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      }
      if (!await providerGuard.sealReads()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      }
      const sealedApplyContract = await boundedCaptchaObservation(
        page,
        () => captureTokenApplyContract(page, challenge, tracked),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      if (!sealedApplyContract || !sameTokenApplyContract(applyContract, sealedApplyContract)
        || this.pendingTrackedReadCount(page) !== 0
        || await providerGuard.effect()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      }
      if (!await providerGuard.beginProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      }
      const providerRemaining = deadlineAt - Date.now();
      if (providerRemaining <= 0) remainingCaptchaObservationMs(page, deadlineAt);
      providerCallStarted = true;
      const result = await this.dependencies.solve({
        kind: challenge.kind,
        websiteURL: page.url(),
        websiteKey: challenge.siteKey,
        action: challenge.action,
        apiDomain: challenge.apiDomain,
        minScore: challenge.kind === "recaptcha_v3" ? 0.3 : undefined,
        isEnterprise: challenge.isEnterprise,
        isInvisible: challenge.isInvisible,
        recaptchaDataSValue: challenge.recaptchaDataSValue,
        userAgent,
        proxy,
        cookies: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
        timeoutMs: Math.min(120_000, providerRemaining),
        provider,
        allowFallback: false,
        ...(onProviderCheckpoint ? { onProviderCheckpoint } : {}),
      }, this.config) as LegacyCaptchaSolveResult;
      if (result.provider !== provider) throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS");
      receipt = Object.freeze({
        kind: challenge.kind,
        provider,
        applied: false as const,
        ...(safeTaskId(result.taskId) ? { taskId: safeTaskId(result.taskId)! } : {}),
        ...(safeCost(result.cost) !== undefined ? { actualUsd: safeCost(result.cost)! } : {}),
      });
      if (!await providerGuard.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT");
      }
      if (!result.token) throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt);
      const current = await boundedCaptchaObservation(
        page,
        () => discoverCurrentCaptchaChallenge(page, this.dependencies.discover),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      const currentApplyContract = current.challenge
        && tokenChallengeHash(current.challenge) === tokenChallengeHash(challenge)
        && await boundedCaptchaObservation(
          page,
          () => hasSafeTokenChallengeTopology(page, current.challenge!, current.tracked),
          remainingCaptchaObservationMs(page, deadlineAt),
        )
        ? await boundedCaptchaObservation(
          page,
          () => captureTokenApplyContract(page, current.challenge!, current.tracked),
          remainingCaptchaObservationMs(page, deadlineAt),
        )
        : null;
      if (!currentApplyContract || !sameTokenApplyContract(applyContract, currentApplyContract)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT");
      }
      if (!await providerGuard.beginApply()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT");
      }
      await boundedCaptchaObservation(
        page,
        () => this.dependencies.apply(page, challenge.kind, undefined, result.token),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      if (!(await boundedCaptchaObservation(
        page,
        () => rememberTokenCaptchaProof(page, challenge),
        remainingCaptchaObservationMs(page, deadlineAt),
      ))) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT");
      }
      const guardedEffect = await providerGuard.release();
      providerGuardReleased = true;
      if (guardedEffect) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT");
      }
      return Object.freeze({ ...receipt, applied: true as const });
    } catch (error) {
      const failure = error instanceof FulfillmentCaptchaBrokerError ? error
        : !providerCallStarted ? normalizeCaptchaPreDispatchFailure(error)
          : await providerGuard.effect()
            ? new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MALFORMED_PROVIDER_CONTRACT")
            : normalizeCaptchaProviderFailure(error, receipt);
      throw withCaptchaBlockedRequestDiagnostic(failure, providerGuard.requestDiagnostic?.());
    } finally {
      if (!providerGuardReleased) await providerGuard.release().catch(() => true);
    }
  }

  private async solveImageCurrent(
    page: Page,
    deadlineAt: number,
    provider: "capmonster" | "capguru" | "rucaptcha",
    onProviderCheckpoint?: CaptchaProviderCheckpointSink,
    expectedBindingHash?: string,
    expectedChallengeHash?: string,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
  ): Promise<FulfillmentCaptchaReceipt> {
    const signals = await boundedCaptchaObservation(
      page,
      () => observeRedactedCaptchaSignals(page),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    const binding = signals.imageBinding;
    if (!binding || signals.imageContract !== "EXACT_EMPTY") {
      const inspection = await boundedCaptchaObservation(
        page,
        () => inspectMissingCaptchaContract(page),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, inspection.reason);
    }
    const form = page.locator("form").nth(binding.formIndex);
    const formScope = await captchaFormScopeAtIndex(page, binding.formIndex, deadlineAt);
    if (!formScope) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
    }
    const imageLocator = form.locator("img, canvas").nth(binding.imageIndex);
    let image: Buffer;
    try {
      image = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => imageLocator.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
    } catch (error) {
      if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
      throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "NOT_DISPATCHED", undefined, "UNKNOWN_CUSTOM_CHALLENGE");
    }
    const currentBindingHash = captchaArtifactHash(JSON.stringify(binding), captchaFormScopeBinding(formScope));
    const currentChallengeHash = captchaArtifactHash(image, currentBindingHash);
    if (expectedBindingHash !== undefined && expectedBindingHash !== currentBindingHash
      || expectedChallengeHash !== undefined && expectedChallengeHash !== currentChallengeHash) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
    }
    const providerGuard = await this.armApplyGuard(page, form, deadlineAt, true, false, {
      bindingHash: currentBindingHash, formActionTarget: formScope.actionTarget, sessionCookiePolicy,
    });
    if (!providerGuard) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
    }
    let providerGuardReleased = false;
    let receipt: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }> | undefined;
    let providerCallStarted = false;
    try {
      if (!await this.preProviderGuardClean(page, providerGuard, deadlineAt)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.sealReads()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const preDispatchImage = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => imageLocator.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      if (!image.equals(preDispatchImage) || this.pendingTrackedReadCount(page) !== 0
        || await providerGuard.effect()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.beginProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const providerRemaining = deadlineAt - Date.now();
      if (providerRemaining <= 0) remainingCaptchaObservationMs(page, deadlineAt);
      providerCallStarted = true;
      const result = await this.dependencies.solve({
        kind: "image_to_text",
        websiteURL: page.url(),
        imageBase64: image.toString("base64"),
        timeoutMs: Math.min(120_000, providerRemaining),
        provider,
        allowFallback: false,
        ...(onProviderCheckpoint ? { onProviderCheckpoint } : {}),
      }, this.config) as LegacyCaptchaSolveResult;
      if (result.provider !== provider) throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS");
      receipt = Object.freeze({
        kind: "image_to_text" as const,
        provider,
        applied: false as const,
        ...(safeTaskId(result.taskId) ? { taskId: safeTaskId(result.taskId)! } : {}),
        ...(safeCost(result.cost) !== undefined ? { actualUsd: safeCost(result.cost)! } : {}),
      });
      if (!await providerGuard.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const answer = result.token.trim();
      if (!answer || answer.length > 128 || /[\r\n]/u.test(answer)) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt);
      }
      const current = await boundedCaptchaObservation(
        page,
        () => observeRedactedCaptchaSignals(page),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      if (!current.imageBinding || current.imageContract !== "EXACT_EMPTY"
        || current.imageBinding.formIndex !== binding.formIndex
        || current.imageBinding.imageIndex !== binding.imageIndex
        || current.imageBinding.answerIndex !== binding.answerIndex) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const currentBinding = current.imageBinding;
      const currentFormScope = await captchaFormScopeAtIndex(page, currentBinding.formIndex, deadlineAt);
      if (!currentFormScope || !sameCaptchaFormScope(formScope, currentFormScope)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const currentForm = page.locator("form").nth(currentBinding.formIndex);
      const currentImage = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => currentForm.locator("img, canvas").nth(currentBinding.imageIndex)
          .screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      if (!image.equals(currentImage)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.beginApply()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => currentForm.locator("input, textarea").nth(currentBinding.answerIndex)
          .fill(answer, { timeout: Math.min(5_000, windowMs) }),
      );
      imageCaptchaProofs.set(page, Object.freeze({
        formIndex: currentBinding.formIndex,
        imageIndex: currentBinding.imageIndex,
        answerIndex: currentBinding.answerIndex,
        imageHash: imageHash(currentImage),
        answerHash: answerHash(answer),
      }));
      const guardedEffect = await providerGuard.release();
      providerGuardReleased = true;
      if (guardedEffect) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      return Object.freeze({ ...receipt, applied: true as const });
    } catch (error) {
      const failure = error instanceof FulfillmentCaptchaBrokerError ? error
        : !providerCallStarted ? normalizeCaptchaPreDispatchFailure(error) : normalizeCaptchaProviderFailure(error, receipt);
      throw withCaptchaBlockedRequestDiagnostic(failure, providerGuard.requestDiagnostic?.());
    } finally {
      if (!providerGuardReleased) await providerGuard.release().catch(() => true);
    }
  }

  private async solveBoundedVisualCurrent(
    page: Page,
    deadlineAt: number,
    provider: CaptchaProvider,
    expectedArtifact: CaptchaChallengeArtifact,
    onProviderCheckpoint?: CaptchaProviderCheckpointSink,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
    verificationAuthority?: SecureImgVerificationAuthority,
  ): Promise<FulfillmentCaptchaReceipt> {
    if (!isCaptchaProviderCompatible(provider, expectedArtifact.artifactKind)) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "PROVIDER_ROUTE_UNAVAILABLE");
    }
    const captured = await captureBoundedVisualCaptcha(page, deadlineAt, undefined, expectedArtifact);
    const width = captured?.box.width;
    const height = captured?.box.height;
    if (!captured || !width || !height || width < 1 || height < 1) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
    }
    if (!/^[\x20-\x7e]+$/u.test(captured.task) || !hasCompleteCaptchaInstructionTarget(captured.task)) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
    }
    const allHandles = await acquireBoundedCaptchaHandles(page, [
      captured.surface, captured.instruction, captured.verify,
      ...captured.targets, ...captured.targetOwners, captured.mutationScope ?? captured.surface,
    ], deadlineAt);
    let formInvariant: BoundedCaptchaFormInvariant | null = null;
    let providerGuard: Awaited<ReturnType<typeof armCaptchaApplyGuard>> = null;
    let secureVerification: Awaited<ReturnType<typeof prepareSecureImgVerification>> = null;
    let providerGuardReleased = false;
    let receipt: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }> | undefined;
    let providerCallStarted = false;
    const progress = captchaApplicationProgress();
    try {
      const [surfaceHandle, instructionHandle, verifyHandle] = allHandles;
      const targetHandles = allHandles.slice(3, 3 + captured.targets.length);
      const targetOwnerHandles = allHandles.slice(3 + captured.targets.length, -1);
      const mutationScopeHandle = allHandles.at(-1);
      if (!surfaceHandle || !instructionHandle || !mutationScopeHandle || (captured.verify !== null && !verifyHandle) || targetHandles.some((target) => !target)
        || targetOwnerHandles.some((owner, index) => captured.targetOwners[index] !== null && !owner)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const handles: BoundedVisualApplyHandles = Object.freeze({
        surface: surfaceHandle,
        mutationScope: mutationScopeHandle,
        instruction: instructionHandle,
        verify: verifyHandle,
        targets: targetHandles as ElementHandle<Element>[],
        targetOwners: targetOwnerHandles as Array<ElementHandle<Element> | null>,
      });
      const relaxedSurface = captured.mode === "surface";
      formInvariant = relaxedSurface
        ? await captureBoundedCaptchaFormInvariant(page, captured.formScope, handles.mutationScope, deadlineAt)
        : null;
      if (relaxedSurface && !formInvariant) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      providerGuard = await this.armApplyGuard(page, captured.mutationScope ?? captured.surface, deadlineAt, !relaxedSurface, relaxedSurface, {
        bindingHash: captured.artifact.bindingHash, formActionTarget: captured.formScope.actionTarget, sessionCookiePolicy,
      });
      if (!providerGuard) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!relaxedSurface && !await boundedVisualProviderDispatchSafe(page, deadlineAt)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await this.preProviderGuardClean(page, providerGuard, deadlineAt, relaxedSurface)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.sealReads()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const preDispatch = await captureBoundedVisualCaptcha(page, deadlineAt, undefined, expectedArtifact);
      if (!preDispatch
        || !preDispatch.image.equals(captured.image)
        || preDispatch.box.x !== captured.box.x || preDispatch.box.y !== captured.box.y
        || preDispatch.box.width !== captured.box.width || preDispatch.box.height !== captured.box.height
        || (!relaxedSurface && this.pendingTrackedReadCount(page) !== 0)
        || (formInvariant && !await boundedCaptchaFormInvariantStillBound(page, captured.formScope, formInvariant, handles.mutationScope, deadlineAt))
        || !await boundedVisualApplyStepStillBound(page, captured, handles, deadlineAt)
        || await providerGuard.effect()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.beginProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const providerRemaining = deadlineAt - Date.now();
      if (providerRemaining <= 0) remainingCaptchaObservationMs(page, deadlineAt);
      providerCallStarted = true;
      progress.stage = "PROVIDER_WAIT";
      const result = await this.dependencies.solve({
        ...(captured.grid ? {
          kind: "image_grid_click" as const,
          imageBase64: captured.grid.image.toString("base64"),
          grid: captured.grid.size,
        } : {
          kind: "visual_click_coordinates" as const,
          imageBase64: captured.image.toString("base64"),
          width: expectedArtifact.snapshot.width!,
          height: expectedArtifact.snapshot.height!,
        }),
        task: captured.task,
        ...(expectedArtifact.bindingHash ? { artifactBindingHash: expectedArtifact.bindingHash } : {}),
        artifactChallengeHash: expectedArtifact.snapshot.challengeHash,
        websiteURL: page.url(),
        timeoutMs: Math.min(120_000, providerRemaining),
        provider,
        allowFallback: false,
        ...(onProviderCheckpoint ? { onProviderCheckpoint } : {}),
      }, this.config) as VisualClickCoordinatesSolveResult | ImageGridClickSolveResult;
      if (result.provider !== provider || result.kind !== expectedArtifact.artifactKind) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS");
      }
      receipt = Object.freeze({
        kind: result.kind,
        provider,
        applied: false as const,
        ...(safeTaskId(result.taskId) ? { taskId: safeTaskId(result.taskId)! } : {}),
        ...(safeCost(result.cost) !== undefined ? { actualUsd: safeCost(result.cost)! } : {}),
      });
      if (!await providerGuard.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      progress.stage = "ANSWER_VALIDATION";
      if (result.kind === "image_grid_click" && (!captured.grid || !Array.isArray(result.solution.answer)
        || result.solution.answer.length !== captured.targetBoxes.length
        || result.solution.answer.some((selected) => typeof selected !== "boolean"))) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      const points = result.kind === "visual_click_coordinates" ? result.solution.points
        : result.solution.answer.flatMap((selected, index) => selected ? [{
          x: Math.floor(captured.targetBoxes[index]!.x + captured.targetBoxes[index]!.width / 2),
          y: Math.floor(captured.targetBoxes[index]!.y + captured.targetBoxes[index]!.height / 2),
        }] : []);
      if (!Array.isArray(points) || points.length < 1 || points.length > 32
        || points.some(({ x, y }) => !Number.isSafeInteger(x) || !Number.isSafeInteger(y)
          || x < 0 || y < 0 || x >= Number(width) || y >= Number(height))
        || new Set(points.map(({ x, y }) => `${x}:${y}`)).size !== points.length) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      const targetIndexes = captured.targetBoxes.length === 0 ? points.map(() => undefined) : points.map((point) => {
        const matches = captured.targetBoxes.map((box, index) => ({ box, index })).filter(({ box }) =>
          point.x >= box.x && point.y >= box.y && point.x < box.x + box.width && point.y < box.y + box.height);
        return matches.length === 1 ? matches[0]!.index : null;
      });
      if (targetIndexes.some((index) => index === null)
        || new Set(targetIndexes.filter((index): index is number => index !== undefined)).size
          !== targetIndexes.filter((index) => index !== undefined).length) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      progress.selectedCount = points.length;
      progress.stage = "CHALLENGE_REVALIDATION";
      const current = await captureBoundedVisualCaptcha(page, deadlineAt, undefined, expectedArtifact);
      if (!current || !current.image.equals(captured.image)
        || current.box.x !== captured.box.x || current.box.y !== captured.box.y
        || current.box.width !== captured.box.width || current.box.height !== captured.box.height) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      let guardedEffect = false;
      let applyFailed = false;
      const consumedTargetIndexes = new Set<number>();
      try {
        progress.stage = "APPLY_GUARD";
        if (!await providerGuard.beginApply()) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
        }
        for (const [index, point] of points.entries()) {
          progress.stage = "TILE_REVALIDATION";
          const targetIndex = targetIndexes[index];
          if (!await boundedVisualApplyStepStillBound(page, captured, handles, deadlineAt, point, targetIndex ?? undefined, consumedTargetIndexes)) {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
          }
          progress.stage = "TILE_CLICK";
          await boundedCaptchaDeadlineOperation(
            page,
            deadlineAt,
            (windowMs) => handles.surface.click({
              position: point,
              timeout: Math.min(5_000, windowMs),
              delay: Math.min(25, windowMs),
            }),
          );
          progress.completedTileClicks += 1;
          progress.stage = "TILE_EFFECT";
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          consumedTargetIndexes.add(typeof targetIndex === "number" ? targetIndex : -1);
          if (await providerGuard.effect()) {
            guardedEffect = true;
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
          }
        }
        if (handles.verify) {
          progress.stage = "VERIFY_REVALIDATION";
          if (!await boundedVisualApplyStepStillBound(page, captured, handles, deadlineAt, undefined, undefined, consumedTargetIndexes)) {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
          }
          if (hasSecureImgVerificationProfile(page)) {
            if (!verificationAuthority || !this.config.callbackToken || !receipt.taskId || !expectedArtifact.bindingHash
              || expectedArtifact.artifactKind !== "image_grid_click" || captured.targets.length !== 9) {
              throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CAPTCHA_VERIFY_AUTHORITY_UNPROVEN");
            }
            await persistExternalCaptchaMarkers(page, this.config.artifactsDir, receipt, "markers_before_verify", deadlineAt);
            secureVerification = await boundedCaptchaDeadlineOperation(page, deadlineAt, () => prepareSecureImgVerification(page, {
              deadlineAt, key: this.config.callbackToken!, authority: verificationAuthority, provider, taskId: String(receipt!.taskId),
              artifactsDir: this.config.artifactsDir,
              bindingHash: expectedArtifact.bindingHash!, challengeHash: expectedArtifact.snapshot.challengeHash,
              freshSession: sessionCookiePolicy?.emptyContextProven === true, surface: handles.surface, verify: handles.verify!,
              canDispatch: () => providerGuard?.nodeClean() === true,
              targets: handles.targets, indexes: [...consumedTargetIndexes],
            }));
            if (!secureVerification || !providerGuard.allowSecureImgVerification(secureVerification.route)) {
              throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID");
            }
          }
          progress.stage = "VERIFY_CLICK";
          progress.verifyAttempted = true;
          await boundedCaptchaDeadlineOperation(
            page,
            deadlineAt,
            (windowMs) => handles.verify!.click({ timeout: Math.min(secureVerification ? 10_000 : 5_000, windowMs) }),
          );
          progress.verifyCompleted = true;
          progress.stage = "VERIFY_EFFECT";
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          if (secureVerification && !await boundedCaptchaDeadlineOperation(page, deadlineAt, () => secureVerification!.proven())) {
            const failureReason = secureVerification.failureReason();
            if (failureReason === "CAPTCHA_VERIFY_RESPONSE_REJECTED") {
              await this.dependencies.report(
                provider,
                receipt.taskId!,
                "incorrect",
                this.config,
                Math.max(1, Math.min(5_000, deadlineAt - Date.now())),
              ).catch(() => undefined);
              for (const point of [...points].reverse()) {
                await boundedCaptchaDeadlineOperation(
                  page,
                  deadlineAt,
                  (windowMs) => handles.surface.click({
                    position: point,
                    timeout: Math.min(5_000, windowMs),
                    delay: Math.min(25, windowMs),
                  }),
                );
              }
              // The reviewed SecureImg profile animates tile scale for 100 ms.
              // Compare only after the native deselection transition settles.
              await new Promise<void>((resolve) => setTimeout(resolve, 150));
              const restored = await boundedCaptchaDeadlineOperation(
                page,
                deadlineAt,
                (windowMs) => handles.surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }),
              );
              if (!restored.equals(captured.image)) {
                throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID");
              }
            }
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, failureReason);
          }
          if (await providerGuard.effect()) {
            guardedEffect = true;
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
          }
        }
        // Applying an answer is not acceptance. The original challenge must actually clear,
        // including when VERIFY leaves a changed/unrecognisable popup behind.
        {
          progress.stage = "CLEAR_WAIT";
          const clearDeadlineAt = Math.min(deadlineAt, Date.now() + 1_500);
          let cleared = false;
          while (!cleared && Date.now() < clearDeadlineAt) {
            cleared = await boundedCaptchaObservation(page, () => handles.surface.evaluate((node) => {
              if (!node.isConnected) return true;
              const style = getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              return style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") <= 0
                || rect.width <= 0 || rect.height <= 0;
            }), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => false);
            if (!cleared) await new Promise<void>((resolve) => setTimeout(resolve, 25));
          }
          if (!cleared) {
            throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
          }
        }
        progress.stage = "GUARD_RELEASE";
      } catch (error) {
        applyFailed = true;
        throw error;
      } finally {
        try {
          guardedEffect = await providerGuard.release() || guardedEffect;
          providerGuardReleased = true;
        } catch (error) {
          if (!applyFailed) throw error;
        }
      }
      if (guardedEffect) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      progress.stage = "FORM_REVALIDATION";
      if (formInvariant && !await boundedCaptchaFormInvariantStillBound(page, captured.formScope, formInvariant, handles.mutationScope, deadlineAt)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, secureVerification ? "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID" : "IMAGE_ANSWER_UNPROVEN");
      }
      if (secureVerification && !await boundedCaptchaDeadlineOperation(page, deadlineAt, () => secureVerification!.accept())) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, secureVerification.failureReason());
      }
      return Object.freeze({ ...receipt, applied: true as const });
    } catch (error) {
      const failure = error instanceof FulfillmentCaptchaBrokerError ? error
        : !providerCallStarted ? normalizeCaptchaPreDispatchFailure(error) : normalizeCaptchaProviderFailure(error, receipt);
      throw withCaptchaApplicationDiagnostic(failure, progress,
        providerGuard?.diagnostic?.() ?? retainedCaptchaGuardDiagnostic(page), providerGuard?.requestDiagnostic?.());
    } finally {
      if (secureVerification) await secureVerification.close().catch(() => undefined);
      if (providerGuard && !providerGuardReleased) await providerGuard.release().catch(() => true);
      await disposeBoundedCaptchaFormInvariant(formInvariant);
      await Promise.all(allHandles.map((handle) => handle?.dispose().catch(() => undefined)));
    }
  }

  private async solveImageGridCurrent(
    page: Page,
    deadlineAt: number,
    provider: "capmonster" | "capguru" | "rucaptcha",
    expectedBindingHash?: string,
    hydrationAuthority?: FulfillmentCaptchaHydrationAuthority,
    onProviderCheckpoint?: CaptchaProviderCheckpointSink,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
    expectedChallengeHash?: string,
  ): Promise<FulfillmentCaptchaReceipt> {
    if (!isCaptchaProviderCompatible(provider, "image_grid_click")) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "PROVIDER_ROUTE_UNAVAILABLE");
    }
    const existingGrid = await findExactCustomImageGrid(page, deadlineAt);
    const retainedBindingHash = existingGrid
      ? await retainedCustomGridBindingHash(page, existingGrid, deadlineAt)
      : undefined;
    const revealedSurface = existingGrid ? null : await revealExactCustomImageGrid(page, deadlineAt, expectedBindingHash, hydrationAuthority, this.config.callbackToken, sessionCookiePolicy);
    const revealed = revealedSurface && "grid" in revealedSurface ? revealedSurface : null;
    const grid = existingGrid ?? revealed?.grid;
    if (!grid) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
    }
    const currentBindingHash = revealed?.bindingHash
      ?? retainedBindingHash
      ?? captchaGridBindingHash(grid.size, grid.images.length, grid.task);
    if (!hasCompleteCaptchaInstructionTarget(grid.task)) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
    }
    if (expectedBindingHash !== undefined && currentBindingHash !== expectedBindingHash) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH");
    }
    let receipt: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }> | undefined;
    let revealBoundaryReleased = false;
    let providerGuard: Awaited<ReturnType<typeof armCaptchaApplyGuard>> = null;
    let providerGuardReleased = false;
    let providerCallStarted = false;
    let applyNodes: readonly ExactCaptchaApplyNode[] = [];
    const progress = captchaApplicationProgress();
    let revealedGuardDiagnostic: CaptchaApplicationDiagnostic["guard"];
    let solveFailed = false;
    try {
      const preDispatchEffect = revealed ? await boundedCaptchaObservation(page, () => revealed.boundary.effect(), remainingCaptchaObservationMs(page, deadlineAt)) : null;
      if (preDispatchEffect) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, captchaRevealReason(preDispatchEffect), preDispatchEffect.diagnosticSuffix, preDispatchEffect.diagnosticProjection);
      }
      const artifactScope = await captchaFormScopeForMarker(page, grid.marker, deadlineAt);
      if (!artifactScope) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      if (!revealed) {
        providerGuard = await this.armApplyGuard(page, grid.marker, deadlineAt, true, false, {
          bindingHash: captchaGridArtifactBindingHash(grid.size, grid.images.length, grid.task, artifactScope),
          formActionTarget: artifactScope.actionTarget, sessionCookiePolicy,
        });
        if (!providerGuard) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
        }
      }
      const image = await screenshotCustomImageGrid(page, grid, deadlineAt);
      const currentArtifact = captchaGridArtifact(
        "image_grid_click",
        grid.size,
        grid.images.length,
        grid.task,
        image,
        "main",
        artifactScope,
      );
      if (expectedChallengeHash !== undefined && expectedChallengeHash !== currentArtifact.snapshot.challengeHash) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const screenshotEffect = revealed ? await boundedCaptchaObservation(page, () => revealed.boundary.effect(), remainingCaptchaObservationMs(page, deadlineAt)) : null;
      if (screenshotEffect) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, captchaRevealReason(screenshotEffect), screenshotEffect.diagnosticSuffix, screenshotEffect.diagnosticProjection);
      }
      if (providerGuard ? !await this.preProviderGuardClean(page, providerGuard, deadlineAt)
        : !await waitForTrackedCaptchaReadQuiescence(page, deadlineAt)
          || !await assertCaptchaPostSolveMutationGuardsClean(page)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      if (providerGuard && !await providerGuard.sealReads()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      else revealed?.boundary.sealReads();
      const preDispatchImage = await screenshotCustomImageGrid(page, grid, deadlineAt);
      if (!preDispatchImage.equals(image) || this.pendingTrackedReadCount(page) !== 0
        || providerGuard && await providerGuard.effect()
        || revealed && await revealed.boundary.effect()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      if (providerGuard && !await providerGuard.beginProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      if (revealed && !await revealed.boundary.beginProviderWait(grid.marker)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      const providerRemaining = deadlineAt - Date.now();
      if (providerRemaining <= 0) remainingCaptchaObservationMs(page, deadlineAt);
      providerCallStarted = true;
      progress.stage = "PROVIDER_WAIT";
      const result = await this.dependencies.solve({
        kind: "image_grid_click",
        imageBase64: image.toString("base64"),
        grid: grid.size,
        artifactBindingHash: currentArtifact.bindingHash,
        artifactChallengeHash: currentArtifact.snapshot.challengeHash,
        ...(grid.cells ? { cells: grid.cells } : {}),
        task: grid.task,
        websiteURL: page.url(),
        timeoutMs: Math.min(120_000, providerRemaining),
        provider,
        allowFallback: false,
        ...(onProviderCheckpoint ? { onProviderCheckpoint } : {}),
      }, this.config) as ImageGridClickSolveResult;
      progress.stage = "ANSWER_VALIDATION";
      if (result.provider !== provider || result.solution.answer.length !== grid.images.length
        || !result.solution.answer.some(Boolean)) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS");
      }
      receipt = Object.freeze({
        kind: "image_grid_click" as const,
        provider,
        applied: false as const,
        ...(safeTaskId(result.taskId) ? { taskId: safeTaskId(result.taskId)! } : {}),
        ...(safeCost(result.cost) !== undefined ? { actualUsd: safeCost(result.cost)! } : {}),
      });
      progress.selectedCount = result.solution.answer.filter(Boolean).length;
      progress.stage = "PROVIDER_WAIT";
      if (providerGuard && !await providerGuard.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      if (revealed && !await revealed.boundary.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CUSTOM_IMAGE_GRID_UNPROVEN");
      }
      const postDispatchEffect = revealed ? await boundedCaptchaObservation(page, () => revealed.boundary.effect(), remainingCaptchaObservationMs(page, deadlineAt)) : null;
      if (postDispatchEffect) {
        revealedGuardDiagnostic = { source: "RETAINED_REVEAL", effect: postDispatchEffect.effect };
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, captchaRevealReason(postDispatchEffect), postDispatchEffect.diagnosticSuffix, postDispatchEffect.diagnosticProjection);
      }
      progress.stage = "CHALLENGE_REVALIDATION";
      const current = await boundedCaptchaObservation(
        page,
        () => findExactCustomImageGrid(page, deadlineAt),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      if (!current || current.size !== grid.size || current.task !== grid.task
        || !image.equals(await screenshotCustomImageGrid(page, current, deadlineAt))) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const boundApplyNodes = await bindExactCaptchaApplyNodes(
        page,
        [current.marker, ...current.images, ...(current.verify ? [current.verify] : [])],
        deadlineAt,
      );
      if (!boundApplyNodes) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      applyNodes = boundApplyNodes;
      const applyStepStillBound = async () => {
        const currentScope = await captchaFormScopeForMarker(page, current.marker, deadlineAt);
        if (!currentScope || !sameCaptchaFormScope(artifactScope, currentScope)) return false;
        const taskStillBound = await boundedCaptchaObservation(page, () => applyNodes[0]!.handle.evaluate((node, task) =>
          ((node as HTMLElement).innerText ?? "").split(/\r?\n/u).map((line) => line.replace(/\s+/gu, " ").trim()).includes(task), current.task),
        remainingCaptchaObservationMs(page, deadlineAt));
        return taskStillBound && await exactCaptchaApplyNodesStillBound(page, applyNodes, deadlineAt);
      };
      const guardedUrl = page.url();
      let submitAttempted = false;
      let applyFailed = false;
      try {
        progress.stage = "APPLY_GUARD";
        if (providerGuard && !await providerGuard.beginApply()) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CUSTOM_IMAGE_GRID_UNPROVEN");
        }
        if (revealed && !await revealed.boundary.beginApply()) {
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CUSTOM_IMAGE_GRID_UNPROVEN");
        }
        for (const [index, selected] of result.solution.answer.entries()) {
          if (selected) {
            progress.stage = "TILE_REVALIDATION";
            if (!await applyStepStillBound()) {
              throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
            }
            progress.stage = "TILE_CLICK";
            await boundedCaptchaDeadlineOperation(
              page,
              deadlineAt,
              (windowMs) => applyNodes[index + 1]!.handle.click({ timeout: Math.min(5_000, windowMs) }),
            );
            progress.completedTileClicks += 1;
          }
        }
        if (current.verify) {
          progress.stage = "VERIFY_REVALIDATION";
          if (!await applyStepStillBound()) {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
          }
          progress.stage = "VERIFY_CLICK";
          progress.verifyAttempted = true;
          await boundedCaptchaDeadlineOperation(
            page,
            deadlineAt,
            (windowMs) => applyNodes[current.images.length + 1]!.handle.click({ timeout: Math.min(5_000, windowMs) }),
          );
          progress.verifyCompleted = true;
        }
        progress.stage = "CLEAR_WAIT";
        if (!await boundedCaptchaObservation(
          page,
          () => waitForCustomImageGridSettlement(page, deadlineAt, guardedUrl),
          remainingCaptchaObservationMs(page, deadlineAt),
        )) {
          throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt, "CUSTOM_IMAGE_GRID_UNPROVEN");
        }
        progress.stage = "GUARD_RELEASE";
      } catch (error) {
        applyFailed = true;
        throw error;
      } finally {
        if (providerGuard) {
          try {
            submitAttempted = await providerGuard.release();
            providerGuardReleased = true;
          } catch (error) {
            if (!applyFailed) throw error;
          }
        }
      }
      if (revealed) {
        let releaseEffect: CaptchaRevealEffectReceipt | "GUARD_INVALID" | null;
        try {
          releaseEffect = await boundedCaptchaObservation(page, () => revealed.boundary.release(), remainingCaptchaObservationMs(page, deadlineAt));
        } catch (error) {
          if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
          releaseEffect = "GUARD_INVALID";
        }
        submitAttempted = releaseEffect !== null;
        revealBoundaryReleased = true;
        if (releaseEffect) {
          const released = typeof releaseEffect === "string" ? { effect: releaseEffect } : releaseEffect;
          revealedGuardDiagnostic = { source: "RETAINED_REVEAL", effect: released.effect };
          throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, captchaRevealReason(released), released.diagnosticSuffix, released.diagnosticProjection);
        }
      }
      if (submitAttempted) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "CUSTOM_GRID_FORBIDDEN_FORM_SUBMIT");
      }
      return Object.freeze({ ...receipt, applied: true as const });
    } catch (error) {
      solveFailed = true;
      const failure = error instanceof FulfillmentCaptchaBrokerError ? error
        : !providerCallStarted ? normalizeCaptchaPreDispatchFailure(error) : normalizeCaptchaProviderFailure(error, receipt);
      throw withCaptchaApplicationDiagnostic(failure, progress,
        providerGuard?.diagnostic?.() ?? revealedGuardDiagnostic ?? retainedCaptchaGuardDiagnostic(page), providerGuard?.requestDiagnostic?.());
    } finally {
      await disposeExactCaptchaApplyNodes(applyNodes);
      if (providerGuard && !providerGuardReleased) await providerGuard.release().catch(() => true);
      if (revealed && !revealBoundaryReleased) {
        if (timedOutCaptchaPages.has(page)) revealed.boundary.abandon();
        else {
          try {
            await boundedCaptchaObservation(
              page,
              () => revealed.boundary.release(),
              remainingCaptchaObservationMs(page, deadlineAt),
            );
          } catch (error) {
            revealed.boundary.abandon();
            if (!solveFailed && (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError)) {
              throw withCaptchaApplicationDiagnostic(normalizeCaptchaProviderFailure(error, receipt),
                { ...progress, stage: "GUARD_RELEASE" }, revealedGuardDiagnostic);
            }
          }
        }
      }
    }
  }

  private async solveRecaptchaClickCurrent(
    page: Page,
    deadlineAt: number,
    provider: "capmonster" | "capguru" | "rucaptcha",
    onProviderCheckpoint?: CaptchaProviderCheckpointSink,
    expectedChallengeHash?: string,
    sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
  ): Promise<FulfillmentCaptchaReceipt> {
    if (!isCaptchaProviderCompatible(provider, "recaptcha_click")) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "PROVIDER_ROUTE_UNAVAILABLE");
    }
    const initialResponse = await recaptchaResponseFingerprint(page, deadlineAt);
    if (initialResponse.fieldCount > 1) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
    }
    if (initialResponse.filledCount > 0) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_ANSWER_UNPROVEN");
    }
    let topology = requireExactRecaptchaTopology(page);
    let grid = topology.challenge ? await findRecaptchaGrid(topology.challenge, deadlineAt) : null;
    if (!grid && topology.challenge) {
      grid = await waitForRecaptchaGrid(page, deadlineAt);
    }
    if (!grid) {
      topology = requireExactRecaptchaTopology(page);
      if (topology.challenge) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      if (!topology.anchor) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "PROVIDER_IFRAME_MISSING_CONTRACT");
      const checkbox = topology.anchor.locator("#recaptcha-anchor");
      if (await boundedCaptchaObservation(
        page,
        () => checkbox.count(),
        remainingCaptchaObservationMs(page, deadlineAt),
      ) !== 1) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      const checkboxClickMs = remainingCaptchaObservationMs(page, deadlineAt);
      await boundedCaptchaObservation(
        page,
        () => checkbox.click({ timeout: Math.min(5_000, checkboxClickMs) }),
        checkboxClickMs,
      );
      grid = await waitForRecaptchaGrid(page, deadlineAt);
    }
    if (!grid) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
    if (!hasCompleteCaptchaInstructionTarget(grid.task)) {
      throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
    }
    let receipt: Omit<FulfillmentCaptchaReceipt, "applied"> & Readonly<{ applied: false }> | undefined;
    let providerCallStarted = false;
    let applyNodes: readonly ExactCaptchaApplyNode[] = [];
    let providerGuard: Awaited<ReturnType<typeof armCaptchaApplyGuard>> = null;
    try {
      const dispatchTopology = requireExactRecaptchaTopology(page);
      if (!dispatchTopology.challenge) throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "PROVIDER_IFRAME_MISSING_CONTRACT");
      const dispatchGrid = await findRecaptchaGrid(dispatchTopology.challenge, deadlineAt);
      if (!dispatchGrid || dispatchGrid.size !== grid.size || dispatchGrid.task !== grid.task) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const dispatchResponse = await recaptchaResponseFingerprint(page, deadlineAt);
      if (dispatchResponse.fieldCount > 1) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
      }
      if (dispatchResponse.filledCount > 0) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_ANSWER_UNPROVEN");
      }
      const image = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => dispatchGrid.image.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      const artifactScope = await recaptchaFormScope(page, deadlineAt);
      if (!artifactScope) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_HYDRATION_SCOPE");
      }
      const currentArtifact = captchaGridArtifact(
        "recaptcha_click",
        dispatchGrid.size,
        dispatchGrid.tiles.length,
        dispatchGrid.task,
        image,
        "child-frame",
        artifactScope,
      );
      const currentChallengeHash = currentArtifact.snapshot.challengeHash;
      if (expectedChallengeHash !== undefined && expectedChallengeHash !== currentChallengeHash) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      providerGuard = await this.armApplyGuard(page, page.locator("form").nth(artifactScope.formIndex), deadlineAt, false, false, {
        bindingHash: currentArtifact.bindingHash, formActionTarget: artifactScope.actionTarget, sessionCookiePolicy,
      });
      if (!providerGuard) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MALFORMED_PROVIDER_CONTRACT");
      }
      let providerGuardReleased = false;
      try {
      if (!await this.preProviderGuardClean(page, providerGuard, deadlineAt)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.sealReads()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const preDispatchImage = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => dispatchGrid.image.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      if (!preDispatchImage.equals(image) || this.pendingTrackedReadCount(page) !== 0
        || await providerGuard.effect()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      if (!await providerGuard.beginProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const providerRemaining = deadlineAt - Date.now();
      if (providerRemaining <= 0) remainingCaptchaObservationMs(page, deadlineAt);
      providerCallStarted = true;
      const taskDefinition = currentRecaptchaTaskDefinition(page);
      const result = await this.dependencies.solve({
        kind: "recaptcha_click",
        imageBase64: image.toString("base64"),
        grid: dispatchGrid.size,
        task: dispatchGrid.task,
        ...(taskDefinition ? { taskDefinition } : {}),
        timeoutMs: Math.min(120_000, providerRemaining),
        provider,
        allowFallback: false,
        ...(onProviderCheckpoint ? { onProviderCheckpoint } : {}),
      }, this.config) as RecaptchaClickSolveResult;
      if (result.provider !== provider) throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS");
      receipt = Object.freeze({
        kind: "recaptcha_click" as const,
        provider,
        applied: false as const,
        ...(safeTaskId(result.taskId) ? { taskId: safeTaskId(result.taskId)! } : {}),
        ...(safeCost(result.cost) !== undefined ? { actualUsd: safeCost(result.cost)! } : {}),
      });
      if (!await providerGuard.finishProviderWait()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const currentTopology = recaptchaFrameTopology(page);
      if (currentTopology.ambiguous) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "MULTIPLE_CHALLENGES");
      }
      if (!currentTopology.anchor && !currentTopology.challenge) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "PROVIDER_IFRAME_MISSING_CONTRACT");
      }
      const current = currentTopology.challenge ? await boundedCaptchaObservation(
        page,
        () => findRecaptchaGrid(currentTopology.challenge!, deadlineAt),
        remainingCaptchaObservationMs(page, deadlineAt),
      ) : null;
      if (!current || current.size !== dispatchGrid.size || current.task !== dispatchGrid.task
        || result.solution.answer.length !== current.tiles.length) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const currentImage = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => current.image.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      if (!image.equals(currentImage)) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      const boundApplyNodes = await bindExactCaptchaApplyNodes(
        page,
        [...current.tiles, current.verify, current.image, current.instruction],
        deadlineAt,
      );
      if (!boundApplyNodes) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      applyNodes = boundApplyNodes;
      if (!await providerGuard.beginApply()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      providerGuard.allowProviderVerification();
      let selectionStarted = false;
      const applyStepStillBound = async () => {
        const currentScope = await recaptchaFormScope(page, deadlineAt);
        if (!currentScope || !sameCaptchaFormScope(artifactScope, currentScope)) return false;
        const topology = recaptchaFrameTopology(page);
        if (topology.ambiguous || !topology.challenge) return false;
        const step = await findRecaptchaGrid(topology.challenge, deadlineAt);
        if (!step || step.size !== current.size || step.task !== current.task || step.tiles.length !== current.tiles.length) return false;
        if (!selectionStarted) {
          const stepImage = await boundedCaptchaDeadlineOperation(
            page,
            deadlineAt,
            (windowMs) => step.image.screenshot({ type: "png", caret: "initial", timeout: Math.min(5_000, windowMs) }),
          );
          if (!image.equals(stepImage)) return false;
        }
        return exactCaptchaApplyNodesStillBound(page, applyNodes, deadlineAt);
      };
      for (const [index, selected] of result.solution.answer.entries()) {
        if (selected) {
          if (!await applyStepStillBound()) {
            throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
          }
          await boundedCaptchaDeadlineOperation(
            page,
            deadlineAt,
            (windowMs) => applyNodes[index]!.handle.click({ timeout: Math.min(5_000, windowMs) }),
          );
          selectionStarted = true;
        }
      }
      if (!await applyStepStillBound()) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_CHALLENGE_AMBIGUOUS");
      }
      await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => applyNodes[current.tiles.length]!.handle.click({ timeout: Math.min(5_000, windowMs) }),
      );
      const responseHash = await boundedCaptchaObservation(
        page,
        () => waitForRecaptchaResponse(page, deadlineAt),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
      providerGuard.closeProviderVerification();
      if (!responseHash) {
        throw new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "CONFIRMED", receipt);
      }
      setRecaptchaClickProof(page, responseHash);
      const guardedEffect = await providerGuard.release();
      providerGuardReleased = true;
      if (guardedEffect) {
        throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "CONFIRMED", receipt, "IMAGE_ANSWER_UNPROVEN");
      }
      return Object.freeze({ ...receipt, applied: true as const });
      } finally {
        if (!providerGuardReleased) await providerGuard.release().catch(() => true);
      }
    } catch (error) {
      const failure = error instanceof FulfillmentCaptchaBrokerError ? error
        : !providerCallStarted ? normalizeCaptchaPreDispatchFailure(error) : normalizeCaptchaProviderFailure(error, receipt);
      throw withCaptchaBlockedRequestDiagnostic(failure, providerGuard?.requestDiagnostic?.());
    } finally {
      await disposeExactCaptchaApplyNodes(applyNodes);
    }
  }
}
