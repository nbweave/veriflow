import type { Page, Request, Route } from "playwright";
import type { CaptchaApplicationDiagnostic } from "@veriflow/shared";
import { quarantineTaintedBoundedVisualPage } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaLocator, CaptchaHydrationFormScope, CaptchaHydrationSessionCookiePolicy } from "./d0-0-fulfillment-captcha-contract-status";
import { retainCaptchaPostSolveMutationGuard } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CaptchaApplyRequestContext } from "./d2-0-fulfillment-captcha-hydration-authority";
import { boundedVisualRealmSafe, trackedCaptchaClickListenerKeys, captchaRequestPageDisposition, boundedCaptchaObservation, remainingCaptchaObservationMs, waitForTrackedCaptchaReadQuiescence } from "./d1-0-image-captcha-topology-reason";
import type { CustomImageGrid } from "./d1-0-image-captcha-topology-reason";
import { captchaCanonicalRequestAllowed } from "./d3-0-captcha-blocked-request-diagnostic";
import type { CaptchaBlockedRequestDiagnostic } from "./d3-0-captcha-blocked-request-diagnostic";
import { captchaHydrationRequestAnalysis } from "./d4-3-captcha-hydration-form-scope";
import { captchaHydrationRequestDiagnosticSuffix, assessExactCustomImageGrid } from "./d5-0-with-captcha-application-diagnostic";
import { armCaptchaWebSocketGuard } from "./d3-1-find-exact-custom-grid-trigger";
import { isOfficialRecaptchaChallengeFrame } from "./d2-1-same-clip";
import { armCaptchaFormSubmitGuard, releaseCaptchaFormSubmitGuard, captchaFormSubmitAttempted } from "./d3-3-bounded-visual-apply-step-still-bound";

export async function armCaptchaApplyGuard(
  page: Page,
  marker: CaptchaLocator,
  deadlineAt: number,
  strictVisualRealm = false,
  allowAmbientReads = false,
  requestContext?: CaptchaApplyRequestContext,
  proofKey?: string,
) {
  if (strictVisualRealm && !boundedVisualRealmSafe(page)) return null;
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  if (!listenerAccess) return null;
  const context = page.context();
  let effect = false;
  let firstEffect: NonNullable<CaptchaApplicationDiagnostic["guard"]>["effect"] | undefined;
  let blockedRequestDiagnostic: CaptchaBlockedRequestDiagnostic | undefined;
  const reject = (reason: NonNullable<CaptchaApplicationDiagnostic["guard"]>["effect"], request?: Request) => {
    effect = true;
    if (firstEffect !== undefined) return;
    firstEffect = reason;
    if (request && (reason === "HTTP_MUTATION" || reason === "NAVIGATION")) {
      try {
        const { bindingHash, formActionTarget, sessionCookiePolicy } = requestContext ?? {};
        // This is redacted failure evidence, not semantic VERIFY proof or request authority.
        const projection = captchaHydrationRequestAnalysis(page, request, bindingHash, formActionTarget, sessionCookiePolicy).projection;
        if ([projection.headerCount, projection.queryKeyCount, projection.bodyKeyCount].some((count) => count > 100_000)) return;
        blockedRequestDiagnostic = Object.freeze({
          diagnosticProjection: projection,
          diagnosticSuffix: captchaHydrationRequestDiagnosticSuffix(page, request, bindingHash, proofKey, formActionTarget, sessionCookiePolicy),
        });
      } catch { /* Diagnostics are best-effort; the original request remains blocked. */ }
    }
  };
  const diagnostic = (): CaptchaApplicationDiagnostic["guard"] => firstEffect
    ? Object.freeze({ source: "APPLY", effect: firstEffect }) : undefined;
  let active = true;
  let closing = false;
  let schedulerArmed = false;
  let mutationObserverArmed = false;
  let formGuardArmed = false;
  let readsSealed = false;
  let providerVerificationAllowed = false;
  let providerVerificationRequests = 0;
  let secureImgVerificationRoute: ((route: Route) => Promise<boolean>) | undefined;
  const pendingProviderVerificationRequests = new Set<Request>();
  let webSocketGuard: Awaited<ReturnType<typeof armCaptchaWebSocketGuard>> = null;
  const realmSafe = () => (typeof page.isClosed !== "function" || !page.isClosed())
    && (!strictVisualRealm || boundedVisualRealmSafe(page));
  const routeHandler = async (route: Route) => {
    const request = route.request();
    const pageDisposition = await captchaRequestPageDisposition(page, request);
    if (pageDisposition === "OTHER") {
      await route.fallback().catch(() => undefined);
      return;
    }
    if (pageDisposition === "POPUP" || pageDisposition === "UNKNOWN") {
      reject(pageDisposition === "POPUP" ? "POPUP" : "GUARD_INVALID");
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    if (await captchaCanonicalRequestAllowed(page, request)) {
      await route.fallback().catch(() => undefined);
      return;
    }
    if (pendingProviderVerificationRequests.has(request)) {
      await route.fallback().catch(() => { reject("ROUTE_FAILURE"); });
      return;
    }
    if (secureImgVerificationRoute && await secureImgVerificationRoute(route)) return;
    const providerVerification = (() => {
      if (!providerVerificationAllowed || request.isNavigationRequest() || request.method() !== "POST" || providerVerificationRequests >= 2) return false;
      try {
        const frame = request.frame();
        const target = new URL(request.url());
        return frame !== page.mainFrame() && isOfficialRecaptchaChallengeFrame(frame)
          && target.origin === new URL(frame.url()).origin
          && /^\/recaptcha\/(?:api2|enterprise)\/(?:userverify|reload)$/u.test(target.pathname);
      } catch { return false; }
    })();
    if (providerVerification) {
      providerVerificationRequests += 1;
      pendingProviderVerificationRequests.add(request);
      await route.fallback().catch(() => { reject("ROUTE_FAILURE"); });
      return;
    }
    if (!allowAmbientReads && readsSealed && ["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      reject("READ_AFTER_SEAL");
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    if ((closing || active) && (request.isNavigationRequest() || !["GET", "HEAD", "OPTIONS"].includes(request.method()))) {
      reject(request.isNavigationRequest() ? "NAVIGATION" : "HTTP_MUTATION", request);
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.fallback().catch(() => undefined);
  };
  const pageHandler = (opened: Page) => {
    if (opened === page) return;
    reject("POPUP");
    void opened.close().catch(() => undefined);
  };
  const settleProviderVerification = (request: Request) => { pendingProviderVerificationRequests.delete(request); };
  page.on("requestfinished", settleProviderVerification);
  page.on("requestfailed", settleProviderVerification);
  if (typeof context.on === "function") context.on("page", pageHandler);
  try {
    await boundedCaptchaObservation(page, () => context.route("**/*", routeHandler), remainingCaptchaObservationMs(page, deadlineAt));
    await boundedCaptchaObservation(page, () => page.route("**/*", routeHandler), remainingCaptchaObservationMs(page, deadlineAt));
    page.on("popup", pageHandler);
    formGuardArmed = await armCaptchaFormSubmitGuard(page, marker, deadlineAt);
    if (!formGuardArmed) throw new Error("CAPTCHA_APPLY_FORM_GUARD_UNAVAILABLE");
    webSocketGuard = await armCaptchaWebSocketGuard(page, deadlineAt);
    if (!webSocketGuard) throw new Error("CAPTCHA_APPLY_WEBSOCKET_GUARD_UNAVAILABLE");
    schedulerArmed = await boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
      const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
      return typeof tracker === "function"
        && tracker(listenerAccess.token, "scheduler-arm", undefined, undefined, false, { mode: "apply" }) === true;
    }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
    if ((strictVisualRealm || allowAmbientReads) && !schedulerArmed) throw new Error("CAPTCHA_APPLY_SCHEDULER_UNAVAILABLE");
  } catch {
    closing = true;
    active = false;
    page.off("popup", pageHandler);
    page.off("requestfinished", settleProviderVerification);
    page.off("requestfailed", settleProviderVerification);
    if (typeof context.off === "function") context.off("page", pageHandler);
    await Promise.allSettled([
      page.unroute("**/*", routeHandler),
      context.unroute("**/*", routeHandler),
      ...(formGuardArmed ? [releaseCaptchaFormSubmitGuard(page, deadlineAt)] : []),
      ...(schedulerArmed ? [page.evaluate((listenerAccess) => {
        const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
        if (typeof tracker === "function") tracker(listenerAccess.token, "scheduler-reset");
      }, listenerAccess)] : []),
    ]);
    webSocketGuard?.release();
    return null;
  }
  if (!webSocketGuard) return null;
  const activeWebSocketGuard = webSocketGuard;
  const mutationEffect = () => !mutationObserverArmed ? Promise.resolve(false) : boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
    const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
    return typeof tracker !== "function" || tracker(listenerAccess.token, "mutation-status") !== false;
  }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
  const releaseMutationObserver = async () => {
    if (!mutationObserverArmed) return false;
    mutationObserverArmed = false;
    return boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
      const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
      return typeof tracker !== "function" || tracker(listenerAccess.token, "mutation-release") !== false;
    }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => true);
  };
  const schedulerEffect = () => !schedulerArmed ? Promise.resolve(null) : boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
    const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
    if (typeof tracker !== "function") return "GUARD_INVALID" as const;
    const status = tracker(listenerAccess.token, "scheduler-status");
    if (!status || status.active !== true) return "GUARD_INVALID" as const;
    return status.effect === "DEFERRED_JAVASCRIPT" ? "DEFERRED_JAVASCRIPT" as const : null;
  }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
  return Object.freeze({
    diagnostic,
    requestDiagnostic: () => blockedRequestDiagnostic,
    sealReads: async () => {
      readsSealed = true;
      return true;
    },
    beginProviderWait: async () => {
      if (!readsSealed || mutationObserverArmed) return false;
      mutationObserverArmed = await boundedCaptchaObservation(page, () => marker.evaluate((node, listenerAccess) => {
        const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
        const form = node.closest("form");
        return typeof tracker === "function" && form instanceof HTMLFormElement
          && tracker(listenerAccess.token, "mutation-arm", form) === true;
      }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => false);
      if (!mutationObserverArmed) reject("GUARD_INVALID");
      return mutationObserverArmed;
    },
    finishProviderWait: async () => {
      if (await mutationEffect()) reject("PROVIDER_WAIT_MUTATION");
      return !effect;
    },
    beginApply: async () => {
      if (await releaseMutationObserver()) reject("PROVIDER_WAIT_MUTATION");
      return !effect;
    },
    allowProviderVerification: () => { providerVerificationAllowed = true; },
    nodeClean: () => active && !closing && !effect && webSocketGuard?.effect() === null,
    allowSecureImgVerification: (handler: (route: Route) => Promise<boolean>) => {
      if (!active || closing || effect || secureImgVerificationRoute) return false;
      secureImgVerificationRoute = handler; return true;
    },
    closeProviderVerification: () => { providerVerificationAllowed = false; },
    effect: async () => {
      if (!realmSafe()) {
        reject("REALM_UNSAFE");
        if (strictVisualRealm) await quarantineTaintedBoundedVisualPage(page);
        return true;
      }
      if (!effect && activeWebSocketGuard.effect() !== null) reject("WEBSOCKET");
      if (!effect) {
        const schedulerRejection = await schedulerEffect();
        if (schedulerRejection) reject(schedulerRejection);
      }
      if (!effect && await mutationEffect()) reject("PROVIDER_WAIT_MUTATION");
      if (!effect && await captchaFormSubmitAttempted(page, deadlineAt)) reject("FORM_SUBMIT");
      return effect;
    },
    release: async () => {
      providerVerificationAllowed = false;
      secureImgVerificationRoute = undefined;
      if (!realmSafe()) {
        closing = true;
        reject("REALM_UNSAFE");
        page.off("popup", pageHandler);
        page.off("requestfinished", settleProviderVerification);
        page.off("requestfailed", settleProviderVerification);
        if (typeof context.off === "function") context.off("page", pageHandler);
        if (strictVisualRealm) await quarantineTaintedBoundedVisualPage(page);
        await context.unroute("**/*", routeHandler).catch(() => undefined);
        activeWebSocketGuard.release();
        return true;
      }
      if (!allowAmbientReads && !await waitForTrackedCaptchaReadQuiescence(page, deadlineAt)) reject("READS_PENDING");
      while (pendingProviderVerificationRequests.size > 0 && Date.now() < deadlineAt) {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, Math.max(1, deadlineAt - Date.now()))));
      }
      if (pendingProviderVerificationRequests.size > 0) reject("PROVIDER_VERIFICATION_PENDING");
      if (await releaseMutationObserver()) reject("PROVIDER_WAIT_MUTATION");
      if (!realmSafe()) {
        closing = true;
        reject("REALM_UNSAFE");
        page.off("popup", pageHandler);
        page.off("requestfinished", settleProviderVerification);
        page.off("requestfailed", settleProviderVerification);
        if (typeof context.off === "function") context.off("page", pageHandler);
        if (strictVisualRealm) await quarantineTaintedBoundedVisualPage(page);
        await context.unroute("**/*", routeHandler).catch(() => undefined);
        activeWebSocketGuard.release();
        return true;
      }
      const deferredEffect = !schedulerArmed ? null : await boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
        const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
        if (typeof tracker !== "function") return "GUARD_INVALID" as const;
        const released = tracker(listenerAccess.token, "scheduler-release");
        if (!released || released.valid !== true) return "GUARD_INVALID" as const;
        return released.attempted === true ? "DEFERRED_JAVASCRIPT" as const : null;
      }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
      const submitAttempted = await releaseCaptchaFormSubmitGuard(page, deadlineAt);
      if (deferredEffect) reject(deferredEffect);
      if (submitAttempted) reject("FORM_SUBMIT");
      if (activeWebSocketGuard.effect() !== null) reject("WEBSOCKET");
      const attempted = effect || deferredEffect !== null || submitAttempted || activeWebSocketGuard.effect() !== null;
      const releaseRoutes = async () => {
        closing = true;
        page.off("popup", pageHandler);
        page.off("requestfinished", settleProviderVerification);
        page.off("requestfailed", settleProviderVerification);
        if (typeof context.off === "function") context.off("page", pageHandler);
        await Promise.all([page.unroute("**/*", routeHandler), context.unroute("**/*", routeHandler)]).catch(() => undefined);
        active = false;
        const socketEffect = activeWebSocketGuard.release();
        return !effect && socketEffect === null;
      };
      if (attempted) {
        await releaseRoutes();
        return true;
      }
      retainCaptchaPostSolveMutationGuard(page, Object.freeze({
        attempted: () => effect || activeWebSocketGuard.effect() !== null || !realmSafe(),
        diagnostic: () => diagnostic() ?? (activeWebSocketGuard.effect() !== null
          ? { source: "APPLY" as const, effect: "WEBSOCKET" as const }
          : !realmSafe() ? { source: "APPLY" as const, effect: "REALM_UNSAFE" as const } : undefined),
        release: releaseRoutes,
      }));
      return false;
    },
  });
}


export function captchaHydrationRequestAllowed(page: Page, request: Request, fingerprint: string, scope: CaptchaHydrationFormScope, bindingHash: string, proofKey?: string, sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy) {
  const analysis = captchaHydrationRequestAnalysis(page, request, bindingHash, scope.actionTarget, sessionCookiePolicy);
  return !analysis.rejection && captchaHydrationRequestDiagnosticSuffix(page, request, bindingHash, proofKey, scope.actionTarget, sessionCookiePolicy) === fingerprint;
}


export async function findExactCustomImageGrid(page: Page, deadlineAt?: number): Promise<CustomImageGrid | null> {
  const assessment = await assessExactCustomImageGrid(page, deadlineAt);
  return assessment.status === "MATCH" ? assessment.grid : null;
}
