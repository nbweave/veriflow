import type { Page, ElementHandle, Route } from "playwright";
import type { CaptchaChallengeArtifact } from "@veriflow/shared";
import { trackedCaptchaPendingReadRequests, CaptchaLeaseDeadlineError, timedOutCaptchaPages, captchaHydrationRequestDigest, CAPTCHA_OBSERVATION_TIMEOUT_MS, CaptchaObservationTimeoutError, quarantineTaintedBoundedVisualPage } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope, CaptchaHydrationSessionCookiePolicy, CaptchaLocator } from "./d0-0-fulfillment-captcha-contract-status";
import { withHydrationRejection, captchaHydrationFormState, retainCaptchaPostSolveMutationGuard } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { FulfillmentCaptchaHydrationAuthority, CaptchaRevealEffectReceipt } from "./d2-0-fulfillment-captcha-hydration-authority";
import { boundedCaptchaObservation, remainingCaptchaObservationMs, trackedCaptchaClickListenerKeys, captchaRequestPageDisposition, captchaHydrationFormProofs, boundedVisualSurfaceProofs, boundedVisualRealmSafe } from "./d1-0-image-captcha-topology-reason";
import type { CaptchaHydrationRequestDiagnosticSuffix } from "./d1-0-image-captcha-topology-reason";
import { captchaHydrationControlStillBound, captchaHydrationRequestAnalysis, captchaHydrationGridStillBound } from "./d4-3-captcha-hydration-form-scope";
import { armCaptchaWebSocketGuard, boundedCaptchaFormInvariantStillBound } from "./d3-1-find-exact-custom-grid-trigger";
import { captchaCanonicalRequestAllowed } from "./d3-0-captcha-blocked-request-diagnostic";
import { captchaHydrationRequestDiagnosticSuffix } from "./d5-0-with-captcha-application-diagnostic";
import { captchaHydrationRequestAllowed, findExactCustomImageGrid } from "./d6-0-arm-captcha-apply-guard";
import { wrapCaptchaRevealEffect } from "./d3-3-bounded-visual-apply-step-still-bound";

export async function armCaptchaRevealGuard(
  page: Page,
  deadlineAt: number,
  bindingHash: string,
  control: ElementHandle<Element>,
  hydrationScope: CaptchaHydrationFormScope | null,
  hydrationAuthority?: FulfillmentCaptchaHydrationAuthority,
  hydrationProofKey?: string,
  sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy,
) {
  type CaptchaHydrationOutcome = "ARTIFACT_PROVEN" | "GRID_PROVEN" | "NO_GRID" | "RESPONSE_REJECTED" | "DISPATCH_AMBIGUOUS";
  const context = page.context();
  let bootstrapEffect = false;
  let bootstrapRouteArmed = false;
  const bootstrapRoute = async (route: Route) => {
    const request = route.request();
    if (request.isNavigationRequest() || !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      bootstrapEffect = true;
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.fallback().catch(() => undefined);
  };
  const bootstrapPageHandler = (opened: Page) => {
    if (opened === page) return;
    bootstrapEffect = true;
    void opened.close().catch(() => undefined);
  };
  if (typeof context.on === "function") context.on("page", bootstrapPageHandler);
  try {
    await boundedCaptchaObservation(page, () => context.route("**/*", bootstrapRoute), remainingCaptchaObservationMs(page, deadlineAt));
    bootstrapRouteArmed = true;
  } catch {
    if (typeof context.off === "function") context.off("page", bootstrapPageHandler);
    return null;
  }
  const cleanupBootstrap = async () => {
    if (typeof context.off === "function") context.off("page", bootstrapPageHandler);
    if (!bootstrapRouteArmed) return;
    bootstrapRouteArmed = false;
    await context.unroute("**/*", bootstrapRoute).catch(() => undefined);
  };
  let effect: CaptchaRevealEffectReceipt | null = null;
  let hydrationRef: string | null = null;
  let hydrationOutcome: CaptchaHydrationOutcome | null = null;
  let hydrationSettlement: Readonly<{ outcome: CaptchaHydrationOutcome; work: Promise<boolean> }> | null = null;
  let hydrationWork: Promise<void> | null = null;
  let abandoned = false;
  let closing = false;
  let readsSealed = false;
  let mutationObserverArmed = false;
  let confirmedGridMarker: CaptchaLocator | null = null;
  // Prove the exact control/form state before any request is paused. Some
  // CAPTCHA widgets hydrate through synchronous XHR, so a page evaluation
  // from inside the route handler would deadlock with the click that emitted
  // that request.
  let controlStillBound = false;
  try {
    controlStillBound = hydrationScope
      ? await captchaHydrationControlStillBound(page, control, hydrationScope, deadlineAt)
      : false;
  } catch (error) {
    await cleanupBootstrap();
    throw error;
  }
  const freshRegistrationChain = sessionCookiePolicy?.kind === "fresh-registration"
    && sessionCookiePolicy.emptyContextProven === true;
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  const releaseProviderWait = async () => {
    if (!mutationObserverArmed || !listenerAccess) return false;
    mutationObserverArmed = false;
    return boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
      const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
      return typeof tracker !== "function" || tracker(listenerAccess.token, "mutation-release") !== false;
    }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => true);
  };
  const providerWaitEffect = async () => {
    if (!mutationObserverArmed || !listenerAccess) return false;
    return boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
      const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
      return typeof tracker !== "function" || tracker(listenerAccess.token, "mutation-status") !== false;
    }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => true);
  };
  let webSocketGuard: Awaited<ReturnType<typeof armCaptchaWebSocketGuard>>;
  try {
    webSocketGuard = await armCaptchaWebSocketGuard(page, deadlineAt);
  } catch (error) {
    await cleanupBootstrap();
    throw error;
  }
  if (!webSocketGuard) {
    await cleanupBootstrap();
    return null;
  }
  const inFlightAllowedRequests = trackedCaptchaPendingReadRequests.get(page);
  if (!inFlightAllowedRequests) {
    webSocketGuard.release();
    await cleanupBootstrap();
    return null;
  }
  const waitForAllowedRequestQuiescence = async () => {
    while (inFlightAllowedRequests.size > 0) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(10, remaining)));
    }
    await Promise.resolve();
    return inFlightAllowedRequests.size === 0;
  };
  const settleHydration = (outcome: CaptchaHydrationOutcome): Promise<boolean> => {
    if (!hydrationRef || !hydrationAuthority) return Promise.resolve(outcome === "GRID_PROVEN");
    if (hydrationOutcome) return Promise.resolve(hydrationOutcome === outcome);
    if (hydrationSettlement) return hydrationSettlement.outcome === outcome
      ? hydrationSettlement.work : Promise.resolve(false);
    const settlementRef = hydrationRef;
    const work = (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const timeoutMs = Math.floor(deadlineAt - Date.now());
          if (timeoutMs <= 0) throw new CaptchaLeaseDeadlineError();
          await hydrationAuthority.settle({ hydrationRef: settlementRef, outcome }, timeoutMs);
          hydrationOutcome = outcome;
          return true;
        } catch {
          if (attempt === 0) continue;
          hydrationSettlement = null;
          effect ??= { effect: "GUARD_INVALID" };
          return false;
        }
      }
      return false;
    })();
    hydrationSettlement = Object.freeze({ outcome, work });
    return work;
  };
  const hydrationRouteAlive = () => !closing && !abandoned && !timedOutCaptchaPages.has(page)
    && !page.isClosed() && Date.now() < deadlineAt;
  const sealDeferredScheduling = () => boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
    if (!listenerAccess) return false;
    const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
    return typeof tracker === "function" && tracker(listenerAccess.token, "scheduler-seal") === true;
  }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
  const routeHandler = async (route: Route) => {
    let mutationDiagnosticSuffix: CaptchaHydrationRequestDiagnosticSuffix | undefined;
    try {
      if (!hydrationRouteAlive()) {
        effect ??= { effect: "GUARD_INVALID" };
        await route.abort("blockedbyclient").catch(() => undefined);
        return;
      }
      const request = route.request();
      const pageDisposition = await captchaRequestPageDisposition(page, request);
      if (pageDisposition === "OTHER") {
        await route.fallback().catch(() => undefined);
        return;
      }
      if (pageDisposition === "POPUP" || pageDisposition === "UNKNOWN") {
        effect ??= { effect: "POPUP" };
        await route.abort("blockedbyclient").catch(() => undefined);
        return;
      }
      if (await captchaCanonicalRequestAllowed(page, request)) {
        await route.fallback().catch(() => undefined);
        return;
      }
      if (request.isNavigationRequest()) {
        // A popup's initial about:blank/navigation request can reach the
        // context route before the context `page` event handler runs. Identify
        // it by the owning page so it is reported as a popup, not as a main-page
        // navigation.
        let requestPage: Page | null = null;
        try {
          requestPage = request.frame().page();
        } catch {
          // Playwright may expose a popup's first navigation before its frame
          // exists. The new page is nevertheless already registered in the
          // context, so use that signal for this race window.
          requestPage = null;
        }
        const popupPagePresent = context.pages().some((candidate) => candidate !== page);
        effect ??= { effect: requestPage && requestPage !== page || (!requestPage && popupPagePresent) ? "POPUP" : "NAVIGATION" };
        await route.abort("blockedbyclient");
      } else if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
        const requestAnalysis = captchaHydrationRequestAnalysis(page, request, bindingHash, hydrationScope?.actionTarget, sessionCookiePolicy);
        const diagnosticSuffix = captchaHydrationRequestDiagnosticSuffix(page, request, bindingHash, hydrationProofKey, hydrationScope?.actionTarget, sessionCookiePolicy);
        mutationDiagnosticSuffix = diagnosticSuffix;
        const rejection = requestAnalysis.rejection
          ?? (!hydrationAuthority ? "AUTHORITY_MISSING" as const
            : !hydrationScope ? "SCOPE_MISSING" as const
              : hydrationRef || hydrationWork ? "ALREADY_DISPATCHED" as const
                : !controlStillBound ? "FORM_NOT_EMPTY" as const : null);
        if (rejection) {
          effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix, diagnosticProjection: withHydrationRejection(requestAnalysis.projection, rejection) };
          await route.abort("blockedbyclient");
          return;
        }
        if (!hydrationAuthority || !hydrationScope) {
          effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix, diagnosticProjection: withHydrationRejection(requestAnalysis.projection, "SCOPE_MISSING") };
          await route.abort("blockedbyclient");
          return;
        }
        const requestDigest = captchaHydrationRequestDigest(request, bindingHash);
        hydrationWork = (async () => {
          try {
            if (!hydrationRouteAlive()) {
              effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix };
              await route.abort("blockedbyclient").catch(() => undefined);
              return;
            }
            const bindingTimeoutMs = Math.floor(Math.min(CAPTCHA_OBSERVATION_TIMEOUT_MS - 250, deadlineAt - Date.now()));
            if (bindingTimeoutMs <= 0) throw new CaptchaLeaseDeadlineError();
            const binding = await hydrationAuthority.bind(
              {
                triggerBindingHash: bindingHash,
                requestFingerprint: diagnosticSuffix,
                diagnosticSuffix,
                diagnosticProjection: withHydrationRejection(requestAnalysis.projection, "AUTHORITY_MISSING"),
                ...(requestAnalysis.projection.sessionCookie ? { sessionCookie: requestAnalysis.projection.sessionCookie } : {}),
              },
              bindingTimeoutMs,
            );
            if (!/^[A-Za-z0-9_-]{1,160}$/u.test(binding.bindingRef)
              || !captchaHydrationRequestAllowed(
                page,
                request,
                binding.requestFingerprint,
                hydrationScope,
                bindingHash,
                hydrationProofKey,
                sessionCookiePolicy,
              )) throw new Error("CAPTCHA_HYDRATION_BINDING_INVALID");
            const authorizationTimeoutMs = Math.floor(Math.min(CAPTCHA_OBSERVATION_TIMEOUT_MS - 250, deadlineAt - Date.now()));
            if (authorizationTimeoutMs <= 0) throw new CaptchaLeaseDeadlineError();
            const authorization = await hydrationAuthority.authorize(
              {
                bindingRef: binding.bindingRef,
                triggerBindingHash: bindingHash,
                requestFingerprint: binding.requestFingerprint,
                requestDigest,
                ...(requestAnalysis.projection.sessionCookie ? { sessionCookie: requestAnalysis.projection.sessionCookie } : {}),
              },
              authorizationTimeoutMs,
            );
            if (authorization.dispatch !== "CREATED" || !/^[A-Za-z0-9_-]{1,160}$/u.test(authorization.hydrationRef)) throw new Error("CAPTCHA_HYDRATION_REPLAY");
            hydrationRef = authorization.hydrationRef;
            if (!hydrationRouteAlive()) {
              effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix };
              await route.abort("blockedbyclient").catch(() => undefined);
              await settleHydration("DISPATCH_AMBIGUOUS");
              return;
            }
            const remaining = deadlineAt - Date.now();
            if (remaining < 1_000) throw new Error("CAPTCHA_HYDRATION_DEADLINE");
            // route.fetch sends the request once without falling through to the
            // context guard; redirects stay disabled and the original route is
            // fulfilled only after the response is proven safe. The main
            // reveal path proves the exact grid after the paused request is
            // fulfilled, so no page operation is needed while it is paused.
            const response = await route.fetch({ maxRedirects: 0, timeout: Math.min(8_000, remaining) });
            if (!hydrationRouteAlive()) {
              effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix };
              await route.abort("blockedbyclient").catch(() => undefined);
              await settleHydration("DISPATCH_AMBIGUOUS");
              return;
            }
            if (response.status() < 200 || response.status() >= 300) {
              effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix };
              await route.abort("blockedbyclient").catch(() => undefined);
              await settleHydration("RESPONSE_REJECTED");
              return;
            }
            await route.fulfill({ response });
            if (!hydrationRouteAlive()) await settleHydration("DISPATCH_AMBIGUOUS");
          } catch {
            effect ??= { effect: "HTTP_MUTATION", diagnosticSuffix };
            await route.abort("blockedbyclient").catch(() => undefined);
            if (hydrationRef) await settleHydration("DISPATCH_AMBIGUOUS");
          }
        })();
        await hydrationWork;
      } else {
        if (readsSealed) {
          effect ??= { effect: "GUARD_INVALID" };
          await route.abort("blockedbyclient").catch(() => undefined);
          return;
        }
        inFlightAllowedRequests.add(request);
        await route.fallback();
      }
    } catch {
      // Playwright invokes route handlers as event callbacks. Never let one
      // reject after the broker has returned and crash the worker process.
      effect ??= mutationDiagnosticSuffix
        ? { effect: "HTTP_MUTATION", diagnosticSuffix: mutationDiagnosticSuffix }
        : { effect: "GUARD_INVALID" };
      await route.abort("blockedbyclient").catch(() => undefined);
      if (hydrationRef && !hydrationOutcome) await settleHydration("DISPATCH_AMBIGUOUS");
    }
  };
  const pageHandler = (opened: Page) => {
    if (opened === page) return;
    effect = { effect: "POPUP" };
    void opened.close().catch(() => undefined);
  };
  try {
    await boundedCaptchaObservation(page, () => context.route("**/*", routeHandler), remainingCaptchaObservationMs(page, deadlineAt));
    await boundedCaptchaObservation(page, () => page.route("**/*", routeHandler), remainingCaptchaObservationMs(page, deadlineAt));
    page.on("popup", pageHandler);
    await boundedCaptchaObservation(page, () => context.unroute("**/*", bootstrapRoute), remainingCaptchaObservationMs(page, deadlineAt));
    bootstrapRouteArmed = false;
    if (typeof context.off === "function") context.off("page", bootstrapPageHandler);
    if (bootstrapEffect) throw new Error("CAPTCHA_REVEAL_BOOTSTRAP_EFFECT");
    await boundedCaptchaObservation(page, () => page.evaluate(({ boundControl, freshRegistrationChain, listenerAccess }) => {
      type BrowserRevealGuard = {
        effect: "POPUP" | "BEACON" | "WEBSOCKET" | null;
        clickCapture?: EventListener;
        clickBubble?: EventListener;
        open?: typeof window.open;
        webSocket?: typeof WebSocket;
        webSocketSend?: typeof WebSocket.prototype.send;
        sendBeacon?: typeof navigator.sendBeacon;
      };
      const scope = window as typeof window & Record<string, unknown> & { __veriflowCaptchaRevealGuard?: BrowserRevealGuard };
      if (scope.__veriflowCaptchaRevealGuard) {
        throw new Error("CAPTCHA_REVEAL_GUARD_UNAVAILABLE");
      }
      const tracker = listenerAccess ? scope[listenerAccess.apiRef] : undefined;
      if (!listenerAccess || typeof tracker !== "function") {
        throw new Error("CAPTCHA_LISTENER_TRACKING_UNAVAILABLE");
      }
      const addInternalClickListener = (listener: EventListener, capture: boolean) => {
        if (tracker(listenerAccess.token, "mark-internal", document, listener, capture) !== true) {
          throw new Error("CAPTCHA_LISTENER_TRACKING_UNAVAILABLE");
        }
        document.addEventListener("click", listener, capture);
      };
      if (tracker(listenerAccess.token, "scheduler-arm", undefined, undefined, false, {
        mode: "reveal",
        fresh: freshRegistrationChain,
      }) !== true) throw new Error("CAPTCHA_REVEAL_GUARD_UNAVAILABLE");
      const saved: BrowserRevealGuard = {
        effect: null as "POPUP" | "BEACON" | "WEBSOCKET" | null,
        ...(typeof window.open === "function" ? { open: window.open } : {}),
        ...(typeof WebSocket !== "undefined" ? { webSocket: WebSocket, webSocketSend: WebSocket.prototype.send } : {}),
        ...(typeof navigator.sendBeacon === "function" ? { sendBeacon: navigator.sendBeacon.bind(navigator) } : {}),
      };
      if (boundControl) {
        const clickCapture: EventListener = (event) => {
          tracker(listenerAccess.token, "scheduler-reveal-click", event.target, undefined, false, {
            kind: "event",
            boundControl,
          });
        };
        addInternalClickListener(clickCapture, true);
        saved.clickCapture = clickCapture;
        if (!freshRegistrationChain) {
          const clickBubble: EventListener = () => {
            tracker(listenerAccess.token, "scheduler-reveal-click", undefined, undefined, false, { kind: "bubble" });
          };
          addInternalClickListener(clickBubble, false);
          saved.clickBubble = clickBubble;
        }
      }
      scope.__veriflowCaptchaRevealGuard = saved;
      const blocked = (kind: "POPUP" | "BEACON" | "WEBSOCKET") => { saved.effect ??= kind; };
      if (saved.open) window.open = function () {
        blocked("POPUP");
        return null;
      };
      if (typeof WebSocket !== "undefined") {
        WebSocket.prototype.send = function () {
          blocked("WEBSOCKET");
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_WEBSOCKET");
        };
        window.WebSocket = function () {
          blocked("WEBSOCKET");
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_WEBSOCKET");
        } as unknown as typeof WebSocket;
      }
      if (typeof navigator.sendBeacon === "function") navigator.sendBeacon = () => {
        blocked("BEACON");
        return false;
      };
    }, {
      boundControl: hydrationAuthority && hydrationScope && controlStillBound ? control : null,
      freshRegistrationChain,
      listenerAccess,
    }), remainingCaptchaObservationMs(page, deadlineAt));
  } catch (error) {
    closing = true;
    let cleanupTimeout = error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError ? error : null;
    if (!timedOutCaptchaPages.has(page)) {
      try {
        await boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
          const scope = window as typeof window & Record<string, unknown> & { __veriflowCaptchaRevealGuard?: {
              open?: typeof window.open;
              clickCapture?: EventListener;
              clickBubble?: EventListener;
              webSocket?: typeof WebSocket;
              webSocketSend?: typeof WebSocket.prototype.send;
              sendBeacon?: typeof navigator.sendBeacon;
            };
          };
          const tracker = listenerAccess ? scope[listenerAccess.apiRef] : undefined;
          if (typeof tracker === "function") tracker(listenerAccess!.token, "scheduler-reset");
          const saved = scope.__veriflowCaptchaRevealGuard;
          if (saved?.clickCapture) document.removeEventListener("click", saved.clickCapture, true);
          if (saved?.clickBubble) document.removeEventListener("click", saved.clickBubble, false);
          if (saved?.open) window.open = saved.open;
          if (saved?.webSocket) {
            if (saved.webSocketSend) saved.webSocket.prototype.send = saved.webSocketSend;
            window.WebSocket = saved.webSocket;
          }
          if (saved?.sendBeacon) navigator.sendBeacon = saved.sendBeacon;
          delete scope.__veriflowCaptchaRevealGuard;
        }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
      } catch (cleanupError) {
        if (cleanupError instanceof CaptchaObservationTimeoutError || cleanupError instanceof CaptchaLeaseDeadlineError) cleanupTimeout = cleanupError;
      }
    }
    page.off("popup", pageHandler);
    if (typeof context.off === "function") context.off("page", bootstrapPageHandler);
    if (!timedOutCaptchaPages.has(page)) {
      const cleanupWindowMs = remainingCaptchaObservationMs(page, deadlineAt);
      const cleanupResults = await Promise.allSettled([
        boundedCaptchaObservation(page, () => page.unroute("**/*", routeHandler), cleanupWindowMs),
        boundedCaptchaObservation(page, () => context.unroute("**/*", routeHandler), cleanupWindowMs),
        ...(bootstrapRouteArmed ? [boundedCaptchaObservation(page, () => context.unroute("**/*", bootstrapRoute), cleanupWindowMs)] : []),
      ]);
      const timedOutCleanup = cleanupResults.find((result) => result.status === "rejected"
        && (result.reason instanceof CaptchaObservationTimeoutError || result.reason instanceof CaptchaLeaseDeadlineError));
      if (timedOutCleanup?.status === "rejected") cleanupTimeout = timedOutCleanup.reason;
    } else {
      void context.unroute("**/*", routeHandler).catch(() => undefined);
    }
    webSocketGuard.release();
    if (cleanupTimeout) throw cleanupTimeout;
    return null;
  }
  const abandon = () => {
    if (abandoned) return;
    closing = true;
    abandoned = true;
    if (hydrationRef && !hydrationOutcome) void settleHydration("DISPATCH_AMBIGUOUS");
    page.off("popup", pageHandler);
    // The page is already closing after an observation timeout. Its page
    // route disappears with it; remove only the context route asynchronously
    // and do not enqueue more operations on the tainted page.
    void context.unroute("**/*", routeHandler).catch(() => undefined);
    webSocketGuard.release();
  };
  const waitForHydration = async () => {
    if (!hydrationWork) return false;
    await boundedCaptchaObservation(page, () => hydrationWork!, remainingCaptchaObservationMs(page, deadlineAt)).catch((error) => {
      if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
    });
    return Boolean(hydrationRef && !hydrationOutcome && !effect);
  };
  const hydrationFormInvariantValid = async () => {
    if (!hydrationRef) return true;
    if (!hydrationScope) return false;
    const proof = captchaHydrationFormProofs.get(page);
    return Boolean(proof && await boundedCaptchaFormInvariantStillBound(
      page,
      hydrationScope,
      proof.invariant,
      proof.surface,
      deadlineAt,
    ));
  };
  return Object.freeze({
    abandon,
    sealReads: () => { readsSealed = true; },
    beginProviderWait: async (marker: CaptchaLocator) => {
      if (!readsSealed || mutationObserverArmed || !listenerAccess) return false;
      mutationObserverArmed = await boundedCaptchaObservation(page, () => marker.evaluate((node, listenerAccess) => {
        const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
        const form = node.closest("form");
        return typeof tracker === "function" && form instanceof HTMLFormElement
          && tracker(listenerAccess.token, "mutation-arm", form) === true;
      }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => false);
      if (!mutationObserverArmed) effect ??= { effect: "GUARD_INVALID" };
      return mutationObserverArmed;
    },
    finishProviderWait: async () => {
      if (await providerWaitEffect()) effect ??= { effect: "GUARD_INVALID" };
      return effect === null;
    },
    beginApply: async () => {
      if (await releaseProviderWait()) effect ??= { effect: "GUARD_INVALID" };
      return effect === null;
    },
    waitForHydration,
    settledHydrationOutcome: () => hydrationOutcome,
    sealForFinalScan: async () => {
      await waitForHydration();
      if (effect || hydrationAuthority && !hydrationRef) return false;
      const formState = hydrationRef && hydrationScope
        ? await captchaHydrationFormState(page, hydrationScope, deadlineAt)
        : hydrationRef ? "SCOPE_INVALID" as const : "BOUND_EMPTY" as const;
      if (hydrationRef && formState !== "BOUND_EMPTY") {
        effect ??= { effect: formState === "SCOPE_INVALID" ? "HYDRATION_SCOPE_INVALID" : "HYDRATION_FORM_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      return sealDeferredScheduling();
    },
    confirmArtifact: async (artifact: CaptchaChallengeArtifact) => {
      await waitForHydration();
      if (effect) return false;
      if (hydrationAuthority && !hydrationRef) return false;
      const formState = hydrationRef && hydrationScope
        ? await captchaHydrationFormState(page, hydrationScope, deadlineAt)
        : hydrationRef ? "SCOPE_INVALID" as const : "BOUND_EMPTY" as const;
      if (hydrationRef && formState !== "BOUND_EMPTY") {
        effect ??= { effect: formState === "SCOPE_INVALID" ? "HYDRATION_SCOPE_INVALID" : "HYDRATION_FORM_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      const surfaceArtifact = ["visual_click_coordinates", "image_grid_click"].includes(artifact.artifactKind)
        && artifact.bindingHash !== undefined
        && boundedVisualSurfaceProofs.get(page)?.has(artifact.bindingHash) === true;
      if (surfaceArtifact && !await hydrationFormInvariantValid()) {
        effect ??= { effect: "GUARD_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      if (!hydrationRef) return true;
      if (!await sealDeferredScheduling()) {
        effect ??= { effect: "GUARD_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      return await boundedCaptchaObservation(
        page,
        () => settleHydration("ARTIFACT_PROVEN"),
        remainingCaptchaObservationMs(page, deadlineAt),
      );
    },
    confirmGrid: async (marker: CaptchaLocator) => {
      await waitForHydration();
      if (effect) return false;
      if (hydrationAuthority && !hydrationRef) return false;
      if (hydrationRef && (!hydrationScope || !await captchaHydrationGridStillBound(page, marker, hydrationScope, deadlineAt))) {
        effect ??= { effect: "HYDRATION_FORM_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      if (!hydrationRef) return true;
      if (!await sealDeferredScheduling()) {
        effect ??= { effect: "GUARD_INVALID" };
        await settleHydration("RESPONSE_REJECTED");
        return false;
      }
      const settled = await boundedCaptchaObservation(page, () => settleHydration("GRID_PROVEN"), remainingCaptchaObservationMs(page, deadlineAt));
      if (settled) confirmedGridMarker = marker;
      return settled;
    },
    effect: async (): Promise<CaptchaRevealEffectReceipt | null> => {
      if (!boundedVisualRealmSafe(page)) {
        effect ??= { effect: "GUARD_INVALID" };
        await quarantineTaintedBoundedVisualPage(page);
        return effect;
      }
      const knownEffect = effect ?? wrapCaptchaRevealEffect(webSocketGuard.effect());
      if (knownEffect) return knownEffect;
      if (await providerWaitEffect()) {
        effect ??= { effect: "GUARD_INVALID" };
        return effect;
      }
      const marker = confirmedGridMarker;
      if (hydrationRef && marker && (!hydrationScope || !await captchaHydrationGridStillBound(page, marker, hydrationScope, deadlineAt))) {
        effect ??= { effect: "HYDRATION_FORM_INVALID" };
        return effect;
      }
      const pageEffect = await boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
        const scope = window as typeof window & Record<string, unknown> & {
          __veriflowCaptchaRevealGuard?: { effect: "POPUP" | "BEACON" | "WEBSOCKET" | null };
        };
        const tracker = listenerAccess ? scope[listenerAccess.apiRef] : undefined;
        const status = typeof tracker === "function" ? tracker(listenerAccess!.token, "scheduler-status") : null;
        if (!status || status.active !== true || !scope.__veriflowCaptchaRevealGuard) return "GUARD_INVALID" as const;
        return status.effect ?? scope.__veriflowCaptchaRevealGuard.effect;
      }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt));
      return wrapCaptchaRevealEffect(pageEffect);
    },
    release: async (): Promise<CaptchaRevealEffectReceipt | null> => {
      if (await releaseProviderWait()) effect ??= { effect: "GUARD_INVALID" };
      if (!boundedVisualRealmSafe(page)) {
        closing = true;
        effect ??= { effect: "GUARD_INVALID" };
        if (hydrationRef && !hydrationOutcome) await settleHydration("DISPATCH_AMBIGUOUS");
        page.off("popup", pageHandler);
        await quarantineTaintedBoundedVisualPage(page);
        await context.unroute("**/*", routeHandler).catch(() => undefined);
        webSocketGuard.release();
        return effect;
      }
      await waitForHydration();
      if (!await waitForAllowedRequestQuiescence()) effect ??= { effect: "GUARD_INVALID" };
      if (!boundedVisualRealmSafe(page)) {
        closing = true;
        effect ??= { effect: "GUARD_INVALID" };
        if (hydrationRef && !hydrationOutcome) await settleHydration("DISPATCH_AMBIGUOUS");
        page.off("popup", pageHandler);
        await quarantineTaintedBoundedVisualPage(page);
        await context.unroute("**/*", routeHandler).catch(() => undefined);
        webSocketGuard.release();
        return effect;
      }
      if (hydrationRef && !hydrationOutcome) {
        await boundedCaptchaObservation(page, () => settleHydration("NO_GRID"), remainingCaptchaObservationMs(page, deadlineAt));
      }
      const pageAttempted = await boundedCaptchaObservation(page, () => page.evaluate((listenerAccess) => {
        const scope = window as typeof window & Record<string, unknown> & { __veriflowCaptchaRevealGuard?: {
          effect: "POPUP" | "BEACON" | "WEBSOCKET" | null;
          open?: typeof window.open;
          clickCapture?: EventListener;
          clickBubble?: EventListener;
          webSocket?: typeof WebSocket;
          webSocketSend?: typeof WebSocket.prototype.send;
          sendBeacon?: typeof navigator.sendBeacon;
        } };
        const saved = scope.__veriflowCaptchaRevealGuard;
        const tracker = listenerAccess ? scope[listenerAccess.apiRef] : undefined;
        if (!saved || typeof tracker !== "function") return "GUARD_INVALID" as const;
        const schedulerStatus = tracker(listenerAccess!.token, "scheduler-status");
        if (!schedulerStatus || schedulerStatus.active !== true) return "GUARD_INVALID" as const;
        if (saved.webSocket) {
          if (saved.webSocketSend) saved.webSocket.prototype.send = saved.webSocketSend;
          window.WebSocket = saved.webSocket;
        }
        if (saved.sendBeacon) navigator.sendBeacon = saved.sendBeacon;
        if (saved.open) window.open = saved.open;
        if (saved.clickCapture) document.removeEventListener("click", saved.clickCapture, true);
        if (saved.clickBubble) document.removeEventListener("click", saved.clickBubble, false);
        const schedulerRelease = tracker(listenerAccess!.token, "scheduler-release");
        delete scope.__veriflowCaptchaRevealGuard;
        if (!schedulerRelease || schedulerRelease.valid !== true) return "GUARD_INVALID" as const;
        return schedulerStatus.effect ?? (schedulerRelease.attempted ? "DEFERRED_JAVASCRIPT" as const : saved.effect);
      }, listenerAccess), remainingCaptchaObservationMs(page, deadlineAt)).catch((error) => {
        if (error instanceof CaptchaObservationTimeoutError || error instanceof CaptchaLeaseDeadlineError) throw error;
        return "GUARD_INVALID" as const;
      });
      const attempted = effect ?? wrapCaptchaRevealEffect(pageAttempted) ?? wrapCaptchaRevealEffect(webSocketGuard.effect());
      const releaseRoutes = async () => {
        closing = true;
        page.off("popup", pageHandler);
        await Promise.all([page.unroute("**/*", routeHandler), context.unroute("**/*", routeHandler)]).catch(() => undefined);
        const socketEffect = webSocketGuard.release();
        return effect === null && socketEffect === null;
      };
      if (attempted) {
        await releaseRoutes();
        return attempted;
      }
      retainCaptchaPostSolveMutationGuard(page, Object.freeze({
        attempted: () => effect !== null || webSocketGuard.effect() !== null || !boundedVisualRealmSafe(page),
        diagnostic: () => {
          const observed = effect?.effect ?? webSocketGuard.effect()
            ?? (!boundedVisualRealmSafe(page) ? "REALM_UNSAFE" as const : undefined);
          return observed ? { source: "RETAINED_REVEAL" as const, effect: observed } : undefined;
        },
        release: releaseRoutes,
      }));
      return null;
    },
  });
}


export async function waitForCustomImageGridSettlement(page: Page, deadlineAt: number, expectedUrl: string) {
  const stopAt = Math.min(deadlineAt, Date.now() + 10_000);
  while (Date.now() < stopAt) {
    if (page.url() !== expectedUrl) return false;
    if (!await findExactCustomImageGrid(page, deadlineAt)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, stopAt - Date.now()))));
  }
  if (Date.now() >= deadlineAt) remainingCaptchaObservationMs(page, deadlineAt);
  return false;
}
