import type { Page, ElementHandle } from "playwright";
import { discoverCaptchaChallenge, PlaywrightStepError } from "../scenarios/playwright-steps";
import { remainingCaptchaObservationMs, boundedCaptchaObservation, boundedVisualRealmSafe } from "./d1-0-image-captcha-topology-reason";
import type { FulfillmentCaptchaContractInspection, PostHydrationCaptchaClassification } from "./d1-0-image-captcha-topology-reason";
import { recaptchaFrameTopology, releaseCaptchaFormSubmitGuard, armCaptchaFormSubmitGuard, captchaFormSubmitAttempted } from "./d3-3-bounded-visual-apply-step-still-bound";
import { discoverCurrentCaptchaChallenge, classifyPostHydrationGridAssessment } from "./d4-1-discover-current-captcha-challenge";
import type { RevealedCustomImageGrid } from "./d4-1-discover-current-captcha-challenge";
import { hasCurrentTokenCaptchaProof, observeRedactedCaptchaSignals, captchaRevealReason } from "./d3-0-captcha-blocked-request-diagnostic";
import type { CustomImageGridAssessment } from "./d3-0-captcha-blocked-request-diagnostic";
import { hasCurrentTrackedWrapper, FulfillmentCaptchaBrokerError } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { FulfillmentCaptchaHydrationAuthority, CaptchaRevealEffectReceipt } from "./d2-0-fulfillment-captcha-hydration-authority";
import { inspectMissingCaptchaContract } from "./d7-0-inspect-missing-captcha-contract";
import { hasCurrentRecaptchaClickProof, captchaHydrationFormScope } from "./d4-3-captcha-hydration-form-scope";
import { timedOutCaptchaPages, CaptchaObservationTimeoutError, CaptchaLeaseDeadlineError, GENERIC_CAPTCHA_MARKER_SELECTOR, REVEALED_CAPTCHA_HYDRATION_WAIT_MS, opaqueCustomGridBindings } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationSessionCookiePolicy, CaptchaHydrationFormScope, RevealedCaptchaArtifact, CaptchaLocator } from "./d0-0-fulfillment-captcha-contract-status";
import { findExactCustomGridTrigger } from "./d3-1-find-exact-custom-grid-trigger";
import { armCaptchaRevealGuard } from "./d7-1-arm-captcha-reveal-guard";
import { assessExactCustomImageGrid } from "./d5-0-with-captcha-application-diagnostic";

export async function inspectFulfillmentCaptchaContractOnce(
  page: Page,
  discover: typeof discoverCaptchaChallenge,
  recaptchaClickEnabled: boolean,
): Promise<FulfillmentCaptchaContractInspection> {
  try {
    const topology = recaptchaFrameTopology(page);
    if (topology.ambiguous) return { status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: true };
    if (topology.fallback) return { status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_FALLBACK_CONTRACT", blocking: true };
    if (topology.unsupportedProvider) return { status: "CONTRACT_INCOMPLETE", reason: "RECAPTCHA_PROVIDER_FRAME_UNSUPPORTED", blocking: true };
    const discovery = await discoverCurrentCaptchaChallenge(page, discover);
    const challenge = discovery.challenge;
    if (challenge && await hasCurrentTokenCaptchaProof(page, challenge)) {
      return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: false, kind: challenge.kind };
    }
    const signals = await observeRedactedCaptchaSignals(page);
    const providerWrapperOnly = signals.imageContract === "UNKNOWN"
      && signals.unknownReason === "VISIBLE_GENERIC_MARKER"
      && !signals.genericFrame
      && !signals.customGrid
      && await hasCurrentTrackedWrapper(page, discovery.tracked);
    if (challenge && signals.imageContract !== "NONE" && !providerWrapperOnly) {
      return { status: "CONTRACT_AMBIGUOUS", reason: "MIXED_CHALLENGE_FAMILIES", blocking: true };
    }
    if (challenge) return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: challenge.kind };
    return inspectMissingCaptchaContract(page, signals, recaptchaClickEnabled);
  } catch (error) {
    if (!(error instanceof PlaywrightStepError) || error.errorType !== "captcha") throw error;
    const signals = await observeRedactedCaptchaSignals(page);
    if (await hasCurrentRecaptchaClickProof(page)) {
      return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: false, kind: "recaptcha_click" };
    }
    const topology = recaptchaFrameTopology(page);
    if (recaptchaClickEnabled && topology.ambiguous) {
      return { status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: true };
    }
    if (recaptchaClickEnabled && (topology.anchor || topology.challenge)) {
      return { status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "recaptcha_click" };
    }
    if (error.context.manualReviewCode === "legacy_captcha_ambiguous") {
      return { status: "CONTRACT_AMBIGUOUS", reason: "MULTIPLE_CHALLENGES", blocking: signals.blocking };
    }
    return { status: "CONTRACT_INCOMPLETE", reason: "MALFORMED_PROVIDER_CONTRACT", blocking: signals.blocking };
  }
}


export async function revealExactCustomImageGrid(
  page: Page,
  deadlineAt: number,
  expectedBindingHash?: string,
  hydrationAuthority?: FulfillmentCaptchaHydrationAuthority,
  hydrationProofKey?: string,
  sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
  captureHydratedArtifact?: (scope: CaptchaHydrationFormScope) => Promise<PostHydrationCaptchaClassification>,
): Promise<RevealedCustomImageGrid | RevealedCaptchaArtifact | null> {
  const assessment = await findExactCustomGridTrigger(page, expectedBindingHash, deadlineAt, hydrationAuthority !== undefined);
  if (assessment.status !== "MATCH") return null;
  const trigger = assessment.trigger;
  remainingCaptchaObservationMs(page, deadlineAt);
  if (expectedBindingHash !== undefined && trigger.bindingHash !== expectedBindingHash) return null;
  const boundControl = trigger.bindingRequired ? trigger.control as ElementHandle<Element> : null;
  const guardedUrl = page.url();
  let boundMarkerHandle: ElementHandle<Element> | null = null;
  let revealGuard: Awaited<ReturnType<typeof armCaptchaRevealGuard>> | null = null;
  let submitGuardArmed = false;
  let revealed: RevealedCustomImageGrid | null = null;
  let artifactRevealed = false;
  let finalGridAssessment: CustomImageGridAssessment | null = null;
  let normalNoGridCompletion = false;
  let postHydrationClassification: Exclude<PostHydrationCaptchaClassification, { kind: "ARTIFACT" }> | null = null;
  let postHydrationTerminalKey: string | null = null;
  let postHydrationTerminalStableScans = 0;
  let postHydrationTerminalStableSince = 0;
  let postHydrationScan = false;
  let sealedFinalTerminal = false;
  const recordPostHydrationClassification = (
    classification: Exclude<PostHydrationCaptchaClassification, { kind: "ARTIFACT" }>,
  ) => {
    if (classification.kind === "RENDER_PENDING") {
      postHydrationTerminalKey = null;
      postHydrationTerminalStableScans = 0;
      postHydrationTerminalStableSince = 0;
      return classification;
    }
    const key = classification.kind === "CLEARED"
      ? "CLEARED"
      : `UNSUPPORTED:${classification.reason}`;
    if (postHydrationTerminalKey === key) postHydrationTerminalStableScans += 1;
    else {
      postHydrationTerminalStableScans = 1;
      postHydrationTerminalStableSince = Date.now();
    }
    postHydrationTerminalKey = key;
    return classification;
  };
  let effectsReleased = false;
  let submitReleased = false;
  let guardedEffect: CaptchaRevealEffectReceipt | null = null;
  let submitAttempted = false;
  const abandonBoundary = () => {
    effectsReleased = true;
    submitReleased = true;
    submitAttempted = true;
    guardedEffect ??= { effect: "GUARD_INVALID" };
    revealGuard?.abandon();
  };
  const releaseEffects = async () => {
    if (!effectsReleased) {
      if (timedOutCaptchaPages.has(page)) {
        abandonBoundary();
        return guardedEffect;
      }
      effectsReleased = true;
      if (!revealGuard) guardedEffect = { effect: "GUARD_INVALID" };
      else {
        try {
          guardedEffect = await boundedCaptchaObservation(
            page,
            () => revealGuard!.release(),
            remainingCaptchaObservationMs(page, deadlineAt),
          );
        } catch (error) {
          abandonBoundary();
          if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
          guardedEffect = { effect: "GUARD_INVALID" };
        }
      }
    }
    return guardedEffect;
  };
  const releaseBoundary = async () => {
    if (timedOutCaptchaPages.has(page)) {
      abandonBoundary();
      return guardedEffect;
    }
    if (!submitReleased) {
      submitReleased = true;
      if (!submitGuardArmed) submitAttempted = true;
      else {
        try {
          submitAttempted = await releaseCaptchaFormSubmitGuard(page, deadlineAt);
        } catch (error) {
          abandonBoundary();
          if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
          submitAttempted = true;
        }
      }
    }
    const effect = await releaseEffects();
    return effect ?? (page.url() !== guardedUrl ? { effect: "NAVIGATION" as const } : null)
      ?? (submitAttempted ? { effect: "FORM_SUBMIT" as const } : null);
  };
  try {
    boundMarkerHandle = await boundedCaptchaObservation(page, () => trigger.marker.elementHandle(), remainingCaptchaObservationMs(page, deadlineAt));
    if (!boundMarkerHandle) return null;
    if (!await armCaptchaFormSubmitGuard(page, trigger.marker, deadlineAt)) return null;
    submitGuardArmed = true;
    const exactControl = trigger.control as unknown as ElementHandle<Element>;
    const hydrationScope = await captchaHydrationFormScope(page, exactControl, deadlineAt);
    revealGuard = await armCaptchaRevealGuard(page, deadlineAt, trigger.bindingHash, exactControl, hydrationScope, hydrationAuthority, hydrationProofKey, sessionCookiePolicy);
    if (!revealGuard) return null;
    const stillBound = await boundedCaptchaObservation(page, () => exactControl.evaluate((node, markerSelector) => {
      const marker = node.closest(markerSelector);
      const form = node.closest("form");
      return node.isConnected && marker !== null && form instanceof HTMLFormElement && marker.closest("form") === form;
    }, GENERIC_CAPTCHA_MARKER_SELECTOR), remainingCaptchaObservationMs(page, deadlineAt));
    if (!stillBound || !boundedVisualRealmSafe(page)) return null;
    await boundedCaptchaObservation(
      page,
      () => trigger.pointerClick
        ? exactControl.click()
        : exactControl.evaluate((node) => (node as HTMLElement).click()),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    let stopAt = Math.min(deadlineAt, Date.now() + REVEALED_CAPTCHA_HYDRATION_WAIT_MS);
    while (page.url() === guardedUrl) {
      while (Date.now() < stopAt && page.url() === guardedUrl) {
        if (await revealGuard.effect() || await captchaFormSubmitAttempted(page, deadlineAt)) return null;
        const admissionAssessment = await assessExactCustomImageGrid(page, deadlineAt);
        if (admissionAssessment.status === "MATCH") {
          const grid = admissionAssessment.grid;
          let confirmed: boolean;
          try {
            confirmed = await revealGuard.confirmGrid(grid.marker);
          } catch (error) {
            if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
            confirmed = false;
          }
          if (!confirmed) return null;
          const boundary = Object.freeze({
            effect: async () => await revealGuard!.effect()
              ?? (await captchaFormSubmitAttempted(page, deadlineAt) ? { effect: "FORM_SUBMIT" as const } : null)
              ?? (page.url() !== guardedUrl ? { effect: "NAVIGATION" as const } : null),
            sealReads: () => revealGuard!.sealReads(),
            beginProviderWait: (marker: CaptchaLocator) => revealGuard!.beginProviderWait(marker),
            finishProviderWait: () => revealGuard!.finishProviderWait(),
            beginApply: () => revealGuard!.beginApply(),
            release: releaseBoundary,
            abandon: abandonBoundary,
          });
          revealed = Object.freeze({ grid, bindingHash: trigger.bindingHash, boundary });
          return revealed;
        }
        if (!postHydrationScan && await revealGuard.waitForHydration()) {
          postHydrationScan = true;
          stopAt = Math.min(deadlineAt, Date.now() + REVEALED_CAPTCHA_HYDRATION_WAIT_MS);
        }
        const hydratedClassification = captureHydratedArtifact && postHydrationScan && hydrationScope
          ? await captureHydratedArtifact(hydrationScope)
          : null;
        if (hydratedClassification?.kind === "ARTIFACT") {
          const confirmed = await revealGuard.confirmArtifact(hydratedClassification.artifact);
          if (!confirmed) return null;
          const releaseEffect = await releaseBoundary();
          if (releaseEffect) {
            throw new FulfillmentCaptchaBrokerError(
              "CONTRACT_INVALID",
              "NOT_DISPATCHED",
              undefined,
              captchaRevealReason(releaseEffect),
              releaseEffect.diagnosticSuffix,
              releaseEffect.diagnosticProjection,
            );
          }
          artifactRevealed = true;
          return Object.freeze({ artifact: hydratedClassification.artifact, bindingHash: trigger.bindingHash });
        }
        if (hydratedClassification) {
          postHydrationClassification = recordPostHydrationClassification(hydratedClassification);
        }
        const scopedAssessment = await assessExactCustomImageGrid(page, deadlineAt, trigger.marker, boundMarkerHandle);
        finalGridAssessment = scopedAssessment.status === "REJECTED"
          ? scopedAssessment
          : Object.freeze({ status: "REJECTED" as const, reason: "CUSTOM_IMAGE_GRID_UNPROVEN" as const });
        if (!captureHydratedArtifact && postHydrationScan) {
          postHydrationClassification = recordPostHydrationClassification(
            classifyPostHydrationGridAssessment(finalGridAssessment),
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, stopAt - Date.now()))));
      }
      if (postHydrationScan || !await revealGuard.waitForHydration()) break;
      postHydrationScan = true;
      stopAt = Math.min(deadlineAt, Date.now() + REVEALED_CAPTCHA_HYDRATION_WAIT_MS);
    }
    if (postHydrationScan) {
      if (!await revealGuard.sealForFinalScan()) return null;
      const finalAdmissionAssessment = await assessExactCustomImageGrid(page, deadlineAt);
      if (finalAdmissionAssessment.status === "MATCH") {
        const grid = finalAdmissionAssessment.grid;
        if (!await revealGuard.confirmGrid(grid.marker)) return null;
        const boundary = Object.freeze({
          effect: async () => await revealGuard!.effect()
            ?? (await captchaFormSubmitAttempted(page, deadlineAt) ? { effect: "FORM_SUBMIT" as const } : null)
            ?? (page.url() !== guardedUrl ? { effect: "NAVIGATION" as const } : null),
          sealReads: () => revealGuard!.sealReads(),
          beginProviderWait: (marker: CaptchaLocator) => revealGuard!.beginProviderWait(marker),
          finishProviderWait: () => revealGuard!.finishProviderWait(),
          beginApply: () => revealGuard!.beginApply(),
          release: releaseBoundary,
          abandon: abandonBoundary,
        });
        revealed = Object.freeze({ grid, bindingHash: trigger.bindingHash, boundary });
        return revealed;
      }
      const finalScopedAssessment = await assessExactCustomImageGrid(page, deadlineAt, trigger.marker, boundMarkerHandle);
      finalGridAssessment = finalScopedAssessment.status === "REJECTED"
        ? finalScopedAssessment
        : Object.freeze({ status: "REJECTED" as const, reason: "CUSTOM_IMAGE_GRID_UNPROVEN" as const });
      const finalHydratedClassification = captureHydratedArtifact && hydrationScope
        ? await captureHydratedArtifact(hydrationScope)
        : classifyPostHydrationGridAssessment(finalGridAssessment);
      if (finalHydratedClassification.kind === "ARTIFACT") {
        if (!await revealGuard.confirmArtifact(finalHydratedClassification.artifact)) return null;
        const releaseEffect = await releaseBoundary();
        if (releaseEffect) {
          throw new FulfillmentCaptchaBrokerError(
            "CONTRACT_INVALID",
            "NOT_DISPATCHED",
            undefined,
            captchaRevealReason(releaseEffect),
            releaseEffect.diagnosticSuffix,
            releaseEffect.diagnosticProjection,
          );
        }
        artifactRevealed = true;
        return Object.freeze({ artifact: finalHydratedClassification.artifact, bindingHash: trigger.bindingHash });
      }
      postHydrationClassification = recordPostHydrationClassification(finalHydratedClassification);
      if (finalHydratedClassification.kind !== "RENDER_PENDING") {
        // Scheduling is sealed before this scan, so the exact terminal DOM is
        // stable even if the preceding bounded samples were sparse.
        postHydrationTerminalStableScans = Math.max(2, postHydrationTerminalStableScans);
        sealedFinalTerminal = true;
      }
    }
    if (Date.now() >= deadlineAt) remainingCaptchaObservationMs(page, deadlineAt);
    normalNoGridCompletion = true;
    if (!postHydrationScan) {
      throw new FulfillmentCaptchaBrokerError(
        "CONTRACT_INVALID",
        "NOT_DISPATCHED",
        undefined,
        "CUSTOM_IMAGE_GRID_UNPROVEN",
      );
    }
    if (!postHydrationClassification || postHydrationClassification.kind === "RENDER_PENDING"
      || !sealedFinalTerminal && (postHydrationTerminalStableScans < 2
        || Date.now() - postHydrationTerminalStableSince < 400)) {
      throw new FulfillmentCaptchaBrokerError(
        "CONTRACT_INVALID",
        "NOT_DISPATCHED",
        undefined,
        "CAPTCHA_POST_HYDRATION_RENDER_PENDING",
      );
    }
    if (postHydrationClassification.kind === "CLEARED") {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "NO_CHALLENGE");
    }
    throw new FulfillmentCaptchaBrokerError(
      postHydrationClassification.reason === "CAPTCHA_INSTRUCTION_INCOMPLETE" ? "UNSUPPORTED" : "CONTRACT_INVALID",
      "NOT_DISPATCHED",
      undefined,
      postHydrationClassification.reason,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      postHydrationClassification.diagnosticDetails,
    );
  } finally {
    const observationTimedOut = timedOutCaptchaPages.has(page);
    const effect = !revealed ? observationTimedOut ? (abandonBoundary(), guardedEffect) : await releaseBoundary() : null;
    // A successful authorized reveal keeps the exact page-local handle so the
    // artifact recapture and solver dispatch can prove the same trigger. A
    // blocked no-authority probe retains it only with a complete request proof.
    // Replaced or detached nodes remain a binding mismatch.
    const currentBinding = boundControl ? opaqueCustomGridBindings.get(page) : undefined;
    const retainBinding = Boolean(boundControl && currentBinding?.control === boundControl && (
      (revealed || artifactRevealed) && hydrationAuthority
      || !revealed && !hydrationAuthority && effect?.effect === "HTTP_MUTATION" && effect.diagnosticSuffix?.includes("_proof_")
    ));
    if (!retainBinding && boundControl && currentBinding?.control === boundControl) opaqueCustomGridBindings.delete(page);
    if (!retainBinding && !observationTimedOut && boundControl) {
      try {
        await boundedCaptchaObservation(page, () => boundControl.dispose(), remainingCaptchaObservationMs(page, deadlineAt));
      } catch (error) {
        if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
      }
    }
    if (!observationTimedOut && boundMarkerHandle) {
      try {
        await boundedCaptchaObservation(page, () => boundMarkerHandle!.dispose(), remainingCaptchaObservationMs(page, deadlineAt));
      } catch (error) {
        if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
      }
    }
    if (effect && !observationTimedOut) {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, captchaRevealReason(effect), effect.diagnosticSuffix, effect.diagnosticProjection);
    }
    if (!revealed && normalNoGridCompletion && !postHydrationScan && !observationTimedOut && revealGuard?.settledHydrationOutcome() === "NO_GRID"
      && finalGridAssessment?.status === "REJECTED") {
      throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, finalGridAssessment.reason);
    }
  }
}
