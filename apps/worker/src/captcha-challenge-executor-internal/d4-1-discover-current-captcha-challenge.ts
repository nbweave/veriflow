import type { Page, Route, Response, Request } from "playwright";
import { discoverCaptchaChallenge, PlaywrightStepError } from "../scenarios/playwright-steps";
import { trackedCurrentRecaptchaContract, observeRedactedCaptchaSignals, settleCaptchaRevealAfterHydration, CaptchaVisualBindingLostError, captchaCanonicalRequestAllowed, captchaCanonicalActionFailure } from "./d3-0-captcha-blocked-request-diagnostic";
import type { CaptchaBlockedRequestDiagnostic, AuthorizedCaptcha, CaptchaRevealBoundary, CustomImageGridAssessment } from "./d3-0-captcha-blocked-request-diagnostic";
import { boundedCaptchaObservation, POST_HYDRATION_RENDER_PENDING_REASONS, captchaRequestPageDisposition, captchaPostSolveMutationGuards, CaptchaCanonicalActionError, captchaCanonicalActionWindows, remainingCaptchaObservationMs, sameCaptchaFormScope } from "./d1-0-image-captcha-topology-reason";
import type { TrackedRecaptchaContract, CustomImageGrid, PostHydrationCaptchaClassification, CaptchaCanonicalActionReceipt } from "./d1-0-image-captcha-topology-reason";
import { recaptchaFrameTopology } from "./d3-3-bounded-visual-apply-step-still-bound";
import { hasCurrentTrackedWrapper, FulfillmentCaptchaBrokerError, assertCaptchaPostSolveMutationGuardsClean, retainCaptchaPostSolveMutationGuard, retainedCaptchaGuardDiagnostic, captchaFormScopeAtIndex } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CaptchaChallengeRepository } from "./d2-0-fulfillment-captcha-hydration-authority";
import { validCaptchaRef, isRevealHydrationNotSettledConflict, registrationStepGuards } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaCanonicalActionWindow, CaptchaHydrationFormScope } from "./d0-0-fulfillment-captcha-contract-status";
import { armCaptchaWebSocketGuard } from "./d3-1-find-exact-custom-grid-trigger";

export async function discoverCurrentCaptchaChallenge(page: Page, discover: typeof discoverCaptchaChallenge) {
  const tracked = await trackedCurrentRecaptchaContract(page);
  let current: Awaited<ReturnType<typeof discoverCaptchaChallenge>>;
  try {
    // Provider DOM inspection is read-only.  A page-owned script or detached
    // frame must not monopolize the worker; a timed-out observation falls back
    // to the tracked contract (if any) and lets the normal redacted topology
    // classifier decide whether the challenge is safe to handle.
    current = await boundedCaptchaObservation(page, () => discover(page));
  } catch (error) {
    if (tracked && error instanceof PlaywrightStepError && error.errorType === "captcha"
      && error.context.manualReviewCode === "legacy_captcha_incomplete") {
      return { challenge: tracked.challenge, tracked } as const;
    }
    throw error;
  }
  if (!current) return { challenge: tracked?.challenge ?? null, tracked } as const;
  if (!tracked) return { challenge: current, tracked: null } as const;
  const observed = tracked.challenge;
  if (current.kind !== observed.kind || current.siteKey !== observed.siteKey
    || current.apiDomain && observed.apiDomain && current.apiDomain !== observed.apiDomain
    || current.recaptchaDataSValue && observed.recaptchaDataSValue && current.recaptchaDataSValue !== observed.recaptchaDataSValue) {
    throw new PlaywrightStepError("DOM and request reCAPTCHA contracts conflict", "captcha", false, { manualReviewCode: "legacy_captcha_ambiguous" });
  }
  return {
    challenge: Object.freeze({
      ...observed,
      ...current,
      ...(current.recaptchaDataSValue || observed.recaptchaDataSValue
        ? { recaptchaDataSValue: current.recaptchaDataSValue ?? observed.recaptchaDataSValue }
        : {}),
    }),
    tracked,
  } as const;
}


export async function hasSafeTokenChallengeTopology(
  page: Page,
  challenge: NonNullable<Awaited<ReturnType<typeof discoverCaptchaChallenge>>>,
  tracked: TrackedRecaptchaContract | null,
) {
  const topology = recaptchaFrameTopology(page);
  if (topology.ambiguous || topology.fallback || topology.unsupportedProvider) return false;
  const signals = await observeRedactedCaptchaSignals(page);
  if (signals.imageContract === "NONE") return true;
  return signals.imageContract === "UNKNOWN"
    && signals.unknownReason === "VISIBLE_GENERIC_MARKER"
    && !signals.genericFrame
    && !signals.customGrid
    && challenge.kind.startsWith("recaptcha_")
    && await hasCurrentTrackedWrapper(page, tracked);
}


export function withCaptchaBlockedRequestDiagnostic(error: FulfillmentCaptchaBrokerError, diagnostic?: CaptchaBlockedRequestDiagnostic) {
  // Add only redacted context to the primary refusal; never replace an earlier request or reason.
  if (diagnostic && !error.diagnosticSuffix && !error.diagnosticProjection) {
    error.diagnosticSuffix = diagnostic.diagnosticSuffix;
    error.diagnosticProjection = diagnostic.diagnosticProjection;
  }
  return error;
}


export function validCaptchaAuthorization(input: unknown): input is AuthorizedCaptcha {
  if (!input || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  return value.authorized === true
    && validCaptchaRef(value.authorizationRef)
    && (value.dispatch === "CREATED" || value.dispatch === "REPLAY")
    && (value.provider === "capmonster" || value.provider === "capguru" || value.provider === "rucaptcha");
}


export async function settleCaptchaRevealWithHydrationGrace(
  repository: CaptchaChallengeRepository,
  workRef: string,
  input: Parameters<CaptchaChallengeRepository["settleCaptchaReveal"]>[1],
  deadlineAt: number,
) {
  try {
    return await settleCaptchaRevealAfterHydration(repository, workRef, input, deadlineAt);
  } catch (error) {
    if (isRevealHydrationNotSettledConflict(error)) return null;
    throw error;
  }
}

export type RevealedCustomImageGrid = Readonly<{
  grid: CustomImageGrid;
  bindingHash: `sha256:${string}`;
  boundary: CaptchaRevealBoundary;
}>;


export function classifyPostHydrationCaptureError(error: unknown): PostHydrationCaptchaClassification {
  // A lost observed surface must not become a fresh artifact on the next hydration scan.
  if (error instanceof CaptchaVisualBindingLostError) throw error;
  if (!(error instanceof FulfillmentCaptchaBrokerError) || error.dispatchState !== "NOT_DISPATCHED") throw error;
  if (error.reason === "NO_CHALLENGE" || error.reason === "FALSE_GENERIC_MARKER") {
    return Object.freeze({ kind: "CLEARED" as const });
  }
  if (POST_HYDRATION_RENDER_PENDING_REASONS.has(error.reason)) {
    return Object.freeze({ kind: "RENDER_PENDING" as const });
  }
  return Object.freeze({
    kind: "UNSUPPORTED" as const,
    reason: error.reason,
    ...(error.boundedVisualDiagnostic ? { diagnosticDetails: error.boundedVisualDiagnostic } : {}),
  });
}


export function classifyPostHydrationGridAssessment(
  assessment: CustomImageGridAssessment,
): Exclude<PostHydrationCaptchaClassification, { kind: "ARTIFACT" }> {
  if (assessment.status !== "REJECTED" || POST_HYDRATION_RENDER_PENDING_REASONS.has(assessment.reason)) {
    return Object.freeze({ kind: "RENDER_PENDING" as const });
  }
  return Object.freeze({ kind: "UNSUPPORTED" as const, reason: assessment.reason });
}


/** A client-only wizard step is permitted to change DOM, but cannot submit an
 * account. Keep the fence installed through later fills and delayed callbacks;
 * the final submit uses the same exact, durably admitted request window. */
export async function retainRegistrationStepMutationGuard(page: Page, deadlineAt?: number) {
  if (registrationStepGuards.has(page)) return assertCaptchaPostSolveMutationGuardsClean(page);
  const sockets = await armCaptchaWebSocketGuard(page, deadlineAt);
  if (!sockets) return false;
  const context = page.context();
  let attempted = false;
  const handler = async (route: Route) => {
    const request = route.request();
    const disposition = await captchaRequestPageDisposition(page, request);
    if (disposition === "OTHER") return route.fallback();
    if (disposition === "SAME" && await captchaCanonicalRequestAllowed(page, request)) return route.fallback();
    if (disposition !== "SAME" || request.isNavigationRequest() || !["GET", "HEAD", "OPTIONS"].includes(request.method()) || request.postDataBuffer()) {
      attempted = true;
      return route.abort("blockedbyclient");
    }
    return route.fallback();
  };
  const popup = (opened: Page) => { attempted = true; void opened.close().catch(() => undefined); };
  try {
    await context.route("**/*", handler);
    await page.route("**/*", handler);
    page.on("popup", popup);
  } catch {
    await Promise.all([context.unroute("**/*", handler), page.unroute("**/*", handler)]).catch(() => undefined);
    sockets.release();
    return false;
  }
  registrationStepGuards.add(page);
  retainCaptchaPostSolveMutationGuard(page, {
    attempted: () => attempted || sockets.effect() !== null,
    release: async () => {
      registrationStepGuards.delete(page);
      page.off("popup", popup);
      await Promise.all([context.unroute("**/*", handler), page.unroute("**/*", handler)]);
      return !attempted && sockets.release() === null;
    },
  });
  return true;
}


/** Returns bounded transport evidence for the one canonical request. A caller
 * may inspect the primary response in memory, but only its sanitized signal is
 * returned; response bodies never cross this seam. */
export async function runCaptchaPostSolveCanonicalActionWithReceipt<T>(
  page: Page,
  input: Readonly<{
    kind: "READ_NAVIGATION" | "MUTATION";
    expectedUrl?: string;
    expectedMethod?: string;
    expectedBodyDigest?: string;
    expectedBodyFormDigest?: string;
    navigationRequired?: boolean;
    allowFollowupReadNavigation?: boolean;
    deadlineAt?: number;
    classifyPrimaryResponse?: (response: Response) => Promise<string | null>;
  }>,
  action: () => Promise<T>,
) {
  const guards = captchaPostSolveMutationGuards.get(page);
  if (!guards?.size) return {
    value: await action(),
    receipt: Object.freeze({ dispatchState: "NOT_DISPATCHED", responseStatus: null, responseStatusClass: "NONE", responseSignal: null }) as CaptchaCanonicalActionReceipt,
  };
  if ([...guards].some((guard) => guard.attempted())) {
    throw new CaptchaCanonicalActionError("GUARD_REJECTED", "NOT_DISPATCHED", "NONE", retainedCaptchaGuardDiagnostic(page));
  }
  if (captchaCanonicalActionWindows.has(page)) {
    throw new CaptchaCanonicalActionError("ALREADY_ACTIVE", "NOT_DISPATCHED", "NONE", retainedCaptchaGuardDiagnostic(page));
  }
  const window: CaptchaCanonicalActionWindow = {
    kind: input.kind,
    expectedUrl: input.expectedUrl ?? null,
    expectedMethod: input.expectedMethod?.toUpperCase() ?? null,
    expectedBodyDigest: input.expectedBodyDigest ?? null,
    expectedBodyFormDigest: input.expectedBodyFormDigest ?? null,
    navigationRequired: input.navigationRequired === true,
    allowFollowupReadNavigation: input.allowFollowupReadNavigation === true,
    allowedRequests: new WeakSet<Request>(),
    primaryRequest: null,
    primaryRequestState: null,
    primaryResponse: null,
    primaryResponseStatus: null,
    primaryResponseStatusClass: "NONE",
    followupNavigation: null,
    followupReadRequests: 0,
    pendingRequests: new Set<Request>(),
    lastActivityAt: Date.now(),
  };
  captchaCanonicalActionWindows.set(page, window);
  const finishRequest = (request: Request) => {
    if (!window.allowedRequests.has(request)) return;
    if (request === window.primaryRequest) window.primaryRequestState = "FINISHED";
    window.pendingRequests.delete(request);
    window.lastActivityAt = Date.now();
  };
  const failRequest = (request: Request) => {
    if (!window.allowedRequests.has(request)) return;
    if (request === window.primaryRequest) window.primaryRequestState = "FAILED";
    window.pendingRequests.delete(request);
    window.lastActivityAt = Date.now();
  };
  const captureResponse = (response: Response) => {
    if (response.request() !== window.primaryRequest) return;
    const status = response.status();
    window.primaryResponse = response;
    window.primaryResponseStatus = status;
    window.primaryResponseStatusClass = status >= 200 && status <= 299 ? "2XX"
      : status >= 300 && status <= 399 ? "3XX"
        : status >= 400 && status <= 499 ? "4XX"
          : status >= 500 && status <= 599 ? "5XX" : "OTHER";
  };
  page.on("requestfinished", finishRequest);
  page.on("requestfailed", failRequest);
  page.on("response", captureResponse);
  try {
    const settleDeadline = input.deadlineAt ?? Date.now() + 30_000;
    if (Date.now() >= settleDeadline) throw new CaptchaCanonicalActionError("DEADLINE_EXCEEDED", "NOT_DISPATCHED", "NONE", retainedCaptchaGuardDiagnostic(page));
    const value = await action();
    while (window.pendingRequests.size > 0 || Date.now() - window.lastActivityAt < 50) {
      if (Date.now() >= settleDeadline) throw captchaCanonicalActionFailure("SETTLEMENT_TIMEOUT", window, page);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    if (Date.now() >= settleDeadline) throw captchaCanonicalActionFailure("DEADLINE_EXCEEDED", window, page);
    if ((input.kind === "MUTATION" || input.expectedUrl) && !window.primaryRequest) {
      throw captchaCanonicalActionFailure("REQUEST_MISSING", window, page);
    }
    if ([...guards].some((guard) => guard.attempted())) throw captchaCanonicalActionFailure("GUARD_REJECTED", window, page);
    const responseSignal = window.primaryResponse && input.classifyPrimaryResponse
      ? await input.classifyPrimaryResponse(window.primaryResponse).catch(() => null)
      : null;
    return {
      value,
      receipt: Object.freeze({
        dispatchState: window.primaryRequestState === "FINISHED" || window.primaryResponseStatus !== null ? "CONFIRMED" : "AMBIGUOUS",
        responseStatus: window.primaryResponseStatus,
        responseStatusClass: window.primaryResponseStatusClass,
        responseSignal,
      }) as CaptchaCanonicalActionReceipt,
    };
  } catch (error) {
    if (error instanceof CaptchaCanonicalActionError) throw error;
    throw captchaCanonicalActionFailure("ACTION_FAILED", window, page, error);
  } finally {
    page.off("requestfinished", finishRequest);
    page.off("requestfailed", failRequest);
    page.off("response", captureResponse);
    captchaCanonicalActionWindows.delete(page);
  }
}


export async function recaptchaFormScope(page: Page, deadlineAt: number): Promise<CaptchaHydrationFormScope | null> {
  const tracked = await boundedCaptchaObservation(
    page,
    () => trackedCurrentRecaptchaContract(page),
    remainingCaptchaObservationMs(page, deadlineAt),
  );
  if (tracked) {
    if (tracked.pageUrl !== page.url()) return null;
    const current = await captchaFormScopeAtIndex(page, tracked.formIndex, deadlineAt);
    const expected = Object.freeze({
      actionTarget: tracked.actionTarget,
      formIndex: tracked.formIndex,
      formCount: tracked.formCount,
    });
    return current && sameCaptchaFormScope(current, expected) ? current : null;
  }

  const topology = recaptchaFrameTopology(page);
  if (topology.ambiguous || topology.fallback || topology.unsupportedProvider) return null;
  if (!topology.anchor && !topology.challenge) return null;
  return boundedCaptchaObservation(page, () => page.evaluate(({ hasAnchor, hasChallenge }) => {
    const hosts = new Set(["www.google.com", "www.recaptcha.net", "recaptcha.net"]);
    const frames = Array.from(document.querySelectorAll("iframe")).flatMap((node) => {
      let url: URL;
      try { url = new URL(node.getAttribute("src") || "", location.href); } catch { return []; }
      if (url.protocol !== "https:" || !hosts.has(url.hostname.toLowerCase())
        || !/^\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)$/u.test(url.pathname)) return [];
      return [{ node, kind: url.pathname.endsWith("/anchor") ? "anchor" as const : "challenge" as const }];
    });
    const anchors = frames.filter((frame) => frame.kind === "anchor");
    const challenges = frames.filter((frame) => frame.kind === "challenge");
    if (anchors.length !== Number(hasAnchor) || challenges.length !== Number(hasChallenge)) return null;
    const responses = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']",
    ));
    if (responses.length !== 1 || responses[0]!.value.length !== 0) return null;
    const form = frames[0]?.node.closest("form");
    if (!(form instanceof HTMLFormElement) || !frames.every(({ node }) => node.isConnected && node.closest("form") === form)
      || responses[0]!.closest("form") !== form) return null;
    const forms = Array.from(document.querySelectorAll("form"));
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    return Object.freeze({
      actionTarget: `${action.origin}${action.pathname}`,
      formIndex: forms.indexOf(form),
      formCount: forms.length,
    });
  }, {
    hasAnchor: topology.anchor !== null,
    hasChallenge: topology.challenge !== null,
  }), remainingCaptchaObservationMs(page, deadlineAt));
}
