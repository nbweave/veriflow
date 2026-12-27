import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Response } from "playwright";
import type {
  Sprint500RegistrationMap,
  Sprint500RegistrationProxy,
  Sprint500SupportedCaptchaKind
} from "./sprint500-registration-executor";
import { closeBrowserWithDeadline, closeContextWithDeadline, closePageWithDeadline } from "./sprint500-browser-close";
import type { Sprint500ScanBatchStats } from "@veriflow/shared";
import { publicRequestFailure } from "../browser-network-policy";
import {
  isInterruptedBySiteNavigation,
  classifyPolicyFailure,
  isReadOnlyScanNoise,
  proxyDispositionForBackfillResult,
  proxyFallbackReason,
  buildRegistrationScanCandidateUrls,
  classifyTechnicalScanFailure,
  httpFallbackForHttpsTransportFailure,
  normalizeReadOnlyRouteUrl,
  isCandidateSiteUrl,
  type Sprint500RegistrationMapBackfillCandidateRecord,
  type Sprint500ScanNetworkObservation,
  type Sprint500RegistrationMapBackfillCandidateResult,
  type Sprint500TechnicalFailureKind,
  type Sprint500UnsupportedRequiredControl,
  type Sprint500DetectedAdditionalField,
  type Sprint500RegistrationRouteDiagnostic,
  type Sprint500RegistrationReadOnlyObservation,
  type Sprint500ReadOnlyCaptchaObservation
} from "./sprint500-registration-map-backfill-scan-policy";

export {
  isInterruptedBySiteNavigation,
  isReadOnlyScanNoise,
  proxyFallbackReason,
  buildRegistrationScanCandidateUrls,
  classifyTechnicalScanFailure,
  httpFallbackForHttpsTransportFailure
};

export type {
  Sprint500RegistrationMapBackfillCandidateRecord,
  Sprint500ScanNetworkObservation,
  Sprint500RegistrationMapBackfillCandidateResult,
  Sprint500TechnicalFailureKind,
  Sprint500UnsupportedRequiredControl,
  Sprint500DetectedAdditionalField,
  Sprint500RegistrationRouteDiagnostic,
  Sprint500RegistrationReadOnlyObservation,
  Sprint500ReadOnlyCaptchaObservation
};

export interface Sprint500ReadOnlyProxyLease {
  id: string;
  proxyEndpointId?: string | null;
  leaseId?: string | null;
  networkFailureCount?: number | null;
  proxy: Sprint500RegistrationProxy;
}

export interface Sprint500RegistrationMapBackfillPersistInput {
  candidate: Sprint500RegistrationMapBackfillCandidateRecord;
  proxy: Sprint500ReadOnlyProxyLease | null;
  result: Sprint500RegistrationMapBackfillCandidateResult;
  proxyDisposition: "release" | "increment_failure" | "mark_failed" | "not_assigned";
}

export interface Sprint500RegistrationMapBackfillRepository {
  fetchRegistrationMapBackfillCandidates(input: {
    limit: number;
    domains?: string[];
    includeTesting?: boolean;
    forceSelected?: boolean;
    retryTechnicalOnly?: boolean;
  }): Promise<Sprint500RegistrationMapBackfillCandidateRecord[]>;
  reserveActiveProxies(input: {
    limit: number;
    candidateCount: number;
    concurrency: number;
    purpose: "scan_fallback";
  }): Promise<Sprint500ReadOnlyProxyLease[]>;
  persistRegistrationMapBackfillResult(input: Sprint500RegistrationMapBackfillPersistInput): Promise<void>;
  markRegistrationMapBackfillBatchState?(input: {
    candidateIds: string[];
    batchId?: string;
    status: "scanning" | "failed";
    reason?: string;
    failureKind?: Sprint500TechnicalFailureKind;
  }): Promise<void>;
}

export interface Sprint500RegistrationMapBackfillOptions {
  batchSize?: number;
  concurrency?: number;
  proxyLimit?: number;
  includeTesting?: boolean;
  domains?: string[];
  batchId?: string;
  forceSelected?: boolean;
  retryTechnicalOnly?: boolean;
  navigationTimeoutMs?: number;
  settleMs?: number;
  headless?: boolean;
  maxRoutes?: number;
  proxyMaxRoutes?: number;
  proxyFallbackLimit?: number;
  requestPolicy?: (url: string) => Promise<string | null>;
  onProgress?: (progress: Sprint500ScanBatchStats) => Promise<void> | void;
  observe?: (
    candidate: Sprint500RegistrationMapBackfillCandidateRecord,
    proxy: Sprint500RegistrationProxy | null,
    options: Required<Pick<Sprint500RegistrationMapBackfillOptions, "navigationTimeoutMs" | "settleMs" | "headless" | "maxRoutes">>
  ) => Promise<Sprint500RegistrationMapBackfillCandidateResult>;
}

export interface Sprint500RegistrationMapBackfillRunResult {
  candidateCount: number;
  proxyCount: number;
  stats: Sprint500ScanBatchStats;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_CONCURRENCY = 10;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
const DEFAULT_SETTLE_MS = 750;
const DEFAULT_MAX_ROUTES = 12;
const DEFAULT_PROXY_MAX_ROUTES = 2;
const DEFAULT_PROXY_FALLBACK_LIMIT = 20;

export function buildReadOnlyRegistrationObserverScript() {
  const source = READ_ONLY_REGISTRATION_OBSERVER.toString();
  return `(() => { const __name = (target) => target; return eval(${JSON.stringify(`(${source})(document.body)`)}); })()`;
}

export async function runSprint500RegistrationMapBackfill(
  repository: Sprint500RegistrationMapBackfillRepository,
  options: Sprint500RegistrationMapBackfillOptions = {}
): Promise<Sprint500RegistrationMapBackfillRunResult> {
  const startedAt = Date.now();
  const batchSize = boundedInt(options.batchSize, DEFAULT_BATCH_SIZE, 1, 250);
  const candidates = await repository.fetchRegistrationMapBackfillCandidates({
    limit: batchSize,
    ...(options.domains?.length ? { domains: options.domains } : {}),
    ...(options.includeTesting ? { includeTesting: true } : {}),
    ...(options.forceSelected ? { forceSelected: true } : {}),
    ...(options.retryTechnicalOnly ? { retryTechnicalOnly: true } : {})
  });
  if (!candidates.length) {
    const empty = summarizeBackfillRun({
      candidateCount: 0,
      proxyCount: 0,
      totalDurationMs: Date.now() - startedAt,
      results: []
    });
    await options.onProgress?.(empty.stats);
    return empty;
  }
  await repository.markRegistrationMapBackfillBatchState?.({
    candidateIds: candidates.map((candidate) => candidate.id),
    ...(options.batchId ? { batchId: options.batchId } : {}),
    status: "scanning"
  }).catch(() => undefined);
  const concurrency = boundedInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 50);
  const proxyLimit = boundedInt(options.proxyLimit, Math.min(concurrency, Math.max(candidates.length, 1)), 0, 100);
  const proxies = proxyLimit > 0
    ? await repository.reserveActiveProxies({
        limit: proxyLimit,
        candidateCount: candidates.length,
        concurrency,
        purpose: "scan_fallback"
      })
    : [];
  const observerOptions = {
    navigationTimeoutMs: boundedInt(options.navigationTimeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS, 5_000, 60_000),
    settleMs: boundedInt(options.settleMs, DEFAULT_SETTLE_MS, 0, 5_000),
    headless: options.headless ?? true,
    maxRoutes: boundedInt(options.maxRoutes, DEFAULT_MAX_ROUTES, 1, 12),
    requestPolicy: options.requestPolicy ?? publicRequestFailure
  };
  const proxyMaxRoutes = boundedInt(options.proxyMaxRoutes, DEFAULT_PROXY_MAX_ROUTES, 1, 4);
  const proxyFallbackLimit = boundedInt(
    options.proxyFallbackLimit,
    Math.min(DEFAULT_PROXY_FALLBACK_LIMIT, candidates.length),
    0,
    candidates.length
  );
  let proxyFallbackClaims = 0;
  const results: Sprint500RegistrationMapBackfillCandidateResult[] = [];
  const completedCandidateIds = new Set<string>();
  let progressTail = Promise.resolve();

  function reportProgress() {
    if (!options.onProgress) return Promise.resolve();
    const progress = summarizeBackfillRun({
      candidateCount: candidates.length,
      proxyCount: proxies.length,
      totalDurationMs: Date.now() - startedAt,
      results
    }).stats;
    progressTail = progressTail
      .then(() => options.onProgress?.(progress))
      .then(() => undefined)
      .catch(() => undefined);
    return progressTail;
  }

  async function markPendingBatchFailed(error: unknown) {
    const pendingCandidateIds = candidates
      .filter((candidate) => !completedCandidateIds.has(candidate.id))
      .map((candidate) => candidate.id);
    if (!pendingCandidateIds.length) return;
    await repository.markRegistrationMapBackfillBatchState?.({
      candidateIds: pendingCandidateIds,
      ...(options.batchId ? { batchId: options.batchId } : {}),
      status: "failed",
      reason: safeReason(error instanceof Error ? error.message : String(error)),
      failureKind: "network"
    }).catch(() => undefined);
  }

  let browser: Browser | null = null;
  if (!options.observe) {
    try {
      browser = await chromium.launch({ headless: observerOptions.headless });
    } catch (error) {
      const reason = safeReason(error instanceof Error ? error.message : String(error));
      for (const [index, candidate] of candidates.entries()) {
        const proxy = proxies.length ? proxies[index % proxies.length] ?? proxies[0] ?? null : null;
        const failure: Sprint500RegistrationMapBackfillCandidateResult = {
          status: "failed",
          reason,
          currentUrl: null,
          durationMs: Date.now() - startedAt,
          blockers: [],
          observation: null,
          failureKind: "browser",
          retryable: true,
          attemptedUrls: [],
          scanNetwork: {
            path: "direct",
            directAttemptedRoutes: 0,
            proxyAttemptedRoutes: 0
          },
          ...(options.batchId ? { batchId: options.batchId } : {})
        };
        results.push(failure);
        try {
          await repository.persistRegistrationMapBackfillResult({
            candidate,
            proxy,
            result: failure,
            proxyDisposition: "release"
          });
          completedCandidateIds.add(candidate.id);
          await reportProgress();
        } catch (persistError) {
          await markPendingBatchFailed(persistError);
          throw persistError;
        }
      }
      return summarizeBackfillRun({
        candidateCount: candidates.length,
        proxyCount: proxies.length,
        totalDurationMs: Date.now() - startedAt,
        results
      });
    }
  }
  const observeAttempt = options.observe
    ?? ((
      candidate: Sprint500RegistrationMapBackfillCandidateRecord,
      proxy: Sprint500RegistrationProxy | null,
      attemptOptions: Required<Pick<Sprint500RegistrationMapBackfillOptions, "navigationTimeoutMs" | "settleMs" | "headless" | "maxRoutes">>
    ) =>
      observeSprint500RegistrationMapWithBrowser(browser!, candidate, proxy, {
        ...observerOptions,
        ...attemptOptions
      }));
  let cursor = 0;

  async function observeWithProxyFallback(
    candidate: Sprint500RegistrationMapBackfillCandidateRecord,
    proxy: Sprint500RegistrationProxy | null
  ) {
    const direct = await observeAttempt(candidate, null, observerOptions);
    const directAttemptedRoutes = direct.attemptedUrls?.length ?? 0;
    const fallbackReason = proxyFallbackReason(direct);
    if (!fallbackReason) {
      return withScanNetwork(direct, {
        path: "direct",
        directAttemptedRoutes,
        proxyAttemptedRoutes: 0
      });
    }
    if (!proxy) {
      return withScanNetwork(direct, {
        path: "direct",
        directAttemptedRoutes,
        proxyAttemptedRoutes: 0,
        proxyFallbackReason: fallbackReason,
        proxyFallbackSkippedReason: "unavailable"
      });
    }
    if (proxyFallbackClaims >= proxyFallbackLimit) {
      return withScanNetwork(direct, {
        path: "direct",
        directAttemptedRoutes,
        proxyAttemptedRoutes: 0,
        proxyFallbackReason: fallbackReason,
        proxyFallbackSkippedReason: "budget"
      });
    }
    proxyFallbackClaims += 1;
    const proxied = await observeAttempt(candidate, proxy, {
      ...observerOptions,
      maxRoutes: proxyMaxRoutes
    });
    return withScanNetwork(
      {
        ...proxied,
        durationMs: direct.durationMs + proxied.durationMs,
        attemptedUrls: [...new Set([...(direct.attemptedUrls ?? []), ...(proxied.attemptedUrls ?? [])])].slice(0, 12)
      },
      {
        path: "proxy_fallback",
        directAttemptedRoutes,
        proxyAttemptedRoutes: proxied.attemptedUrls?.length ?? 0,
        proxyFallbackReason: fallbackReason
      }
    );
  }

  async function worker(workerIndex: number) {
    while (cursor < candidates.length) {
      const candidate = candidates[cursor++];
      if (!candidate) continue;
      const proxy = proxies.length ? proxies[workerIndex % proxies.length] ?? proxies[0] ?? null : null;
      const observedResult = await observeWithProxyFallback(candidate, proxy?.proxy ?? null)
        .catch((error) => ({
          status: "failed" as const,
          reason: safeReason(error instanceof Error ? error.message : String(error)),
          currentUrl: null,
          durationMs: 0,
          blockers: [] as [],
          observation: null,
          failureKind: "browser" as const,
          retryable: true,
          scanNetwork: {
            path: "direct" as const,
            directAttemptedRoutes: 0,
            proxyAttemptedRoutes: 0
          }
        }));
      const result = options.batchId ? { ...observedResult, batchId: options.batchId } : observedResult;
      results.push(result);
      await repository.persistRegistrationMapBackfillResult({
        candidate,
        proxy,
        result,
        proxyDisposition: proxyDispositionForBackfillResult(result)
      });
      completedCandidateIds.add(candidate.id);
      await reportProgress();
    }
  }

  try {
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, Math.max(candidates.length, 1)) }, (_, index) => worker(index))
    );
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
  } catch (error) {
    await markPendingBatchFailed(error);
    throw error;
  } finally {
    await closeBrowserWithDeadline(browser, { label: "sprint500 map backfill browser" });
  }
  return summarizeBackfillRun({
    candidateCount: candidates.length,
    proxyCount: proxies.length,
    totalDurationMs: Date.now() - startedAt,
    results
  });
}

export async function observeSprint500RegistrationMap(
  candidate: Sprint500RegistrationMapBackfillCandidateRecord,
  proxy: Sprint500RegistrationProxy | null,
  options: Required<Pick<Sprint500RegistrationMapBackfillOptions, "navigationTimeoutMs" | "settleMs" | "headless">>
    & Pick<Sprint500RegistrationMapBackfillOptions, "maxRoutes" | "requestPolicy">
): Promise<Sprint500RegistrationMapBackfillCandidateResult> {
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: options.headless });
    return await observeSprint500RegistrationMapWithBrowser(browser, candidate, proxy, options);
  } finally {
    await closeBrowserWithDeadline(browser, { label: "sprint500 standalone map backfill browser" });
  }
}

async function observeSprint500RegistrationMapWithBrowser(
  browser: Browser,
  candidate: Sprint500RegistrationMapBackfillCandidateRecord,
  proxy: Sprint500RegistrationProxy | null,
  options: Required<Pick<Sprint500RegistrationMapBackfillOptions, "navigationTimeoutMs" | "settleMs" | "headless">>
    & Pick<Sprint500RegistrationMapBackfillOptions, "maxRoutes" | "requestPolicy">
): Promise<Sprint500RegistrationMapBackfillCandidateResult> {
  const startedAt = Date.now();
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let currentUrl: string | null = null;
  const attemptedUrls: string[] = [];
  const routeDiagnostics: Sprint500RegistrationRouteDiagnostic[] = [];
  const technicalFailures: Array<{ reason: string; kind: Sprint500TechnicalFailureKind }> = [];
  let lastNoFormObservation: Sprint500RegistrationReadOnlyObservation | null = null;
  let lastDeferredResult: Extract<Sprint500RegistrationMapBackfillCandidateResult, { status: "deferred" }> | null = null;
  let lastSiteReason: string | null = null;
  let blockedNavigationReason: string | null = null;
  let registrationControlActivated = false;
  try {
    context = await browser.newContext(contextOptions(proxy));
    await installReadOnlyRouting(
      context,
      options.requestPolicy ?? publicRequestFailure,
      (reason) => { blockedNavigationReason = reason; }
    );
    page = await context.newPage();
    const routeQueue = buildRegistrationScanCandidateUrls(candidate);
    const visited = new Set<string>();
    const maxRoutes = boundedInt(options.maxRoutes, DEFAULT_MAX_ROUTES, 1, 12);
    while (routeQueue.length && attemptedUrls.length < maxRoutes) {
      const routeUrl = routeQueue.shift()!;
      const normalizedRoute = normalizeReadOnlyRouteUrl(routeUrl);
      if (!normalizedRoute || visited.has(normalizedRoute)) continue;
      visited.add(normalizedRoute);
      attemptedUrls.push(normalizedRoute);
      blockedNavigationReason = null;
      try {
        const response = await page.goto(normalizedRoute, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(options.navigationTimeoutMs, 15_000)
        });
        currentUrl = page.url();
        if (!isCandidateSiteUrl(currentUrl, candidate)) {
          lastSiteReason = "cross_origin_redirect";
          routeDiagnostics.push({
            requestedUrl: normalizedRoute,
            finalUrl: currentUrl,
            httpStatus: response?.status() ?? null,
            outcome: "redirect_rejected",
            failureKind: "site",
            reason: lastSiteReason
          });
          continue;
        }
        const httpStatus = response?.status() ?? 599;
        if (httpStatus >= 500) {
          technicalFailures.push({ reason: `http_status_${httpStatus}`, kind: "site_unavailable" });
          routeDiagnostics.push(responseRouteDiagnostic(normalizedRoute, currentUrl, response, "site_error", "site_unavailable", `http_status_${httpStatus}`));
          continue;
        }
        if (httpStatus === 403 || httpStatus === 429) {
          technicalFailures.push({ reason: `http_status_${httpStatus}`, kind: "access_blocked" });
          routeDiagnostics.push(responseRouteDiagnostic(normalizedRoute, currentUrl, response, "access_blocked", "access_blocked", `http_status_${httpStatus}`));
          continue;
        }
        if (httpStatus >= 400) {
          lastSiteReason = `http_status_${httpStatus}`;
          routeDiagnostics.push(responseRouteDiagnostic(normalizedRoute, currentUrl, response, "site_error", "site", lastSiteReason));
          continue;
        }
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
        const observation = await withDeadline(
          page.evaluate(buildReadOnlyRegistrationObserverScript()),
          5_000,
          "page_evaluate_timeout"
        ) as Omit<Sprint500RegistrationReadOnlyObservation, "observedUrl" | "observedAt">;
        const normalized: Sprint500RegistrationReadOnlyObservation = {
          ...observation,
          observedUrl: currentUrl,
          observedAt: new Date().toISOString()
        };
        const observedResult = resultFromObservation(normalized, Date.now() - startedAt, currentUrl);
        routeDiagnostics.push(responseRouteDiagnostic(normalizedRoute, currentUrl, response, "observed"));
        if (observedResult.status === "detected") {
          return { ...observedResult, attemptedUrls, routeDiagnostics };
        }
        if (observedResult.reason !== "no_registration_form") {
          lastDeferredResult = { ...observedResult, attemptedUrls };
          continue;
        }
        lastNoFormObservation = normalized;
        if (!registrationControlActivated) {
          registrationControlActivated = true;
          const activated = await activateRegistrationEntryControl(page, candidate, startedAt, options.settleMs).catch(() => null);
          if (activated) {
            currentUrl = page.url();
            routeDiagnostics.push({
              requestedUrl: normalizedRoute,
              finalUrl: currentUrl,
              httpStatus: null,
              outcome: "observed",
              reason: "registration_control_activated"
            });
            if (activated.status === "detected") return { ...activated, attemptedUrls, routeDiagnostics };
            if (activated.reason !== "no_registration_form") {
              lastDeferredResult = { ...activated, attemptedUrls };
            } else if (activated.observation) {
              lastNoFormObservation = activated.observation;
            }
          }
        }
        const discoveredUrls = await withDeadline(
          page.evaluate(buildReadOnlyRegistrationLinkDiscoveryScript()),
          5_000,
          "link_discovery_timeout"
        ).catch(() => []) as string[];
        routeQueue.unshift(...discoveredUrls);
      } catch (error) {
        if (blockedNavigationReason) {
          const policyKind = classifyPolicyFailure(blockedNavigationReason);
          routeDiagnostics.push({
            requestedUrl: normalizedRoute,
            finalUrl: page.url() || null,
            httpStatus: null,
            outcome: "policy_blocked",
            failureKind: policyKind,
            reason: blockedNavigationReason
          });
          if (policyKind === "dns" || policyKind === "network") {
            technicalFailures.push({ reason: blockedNavigationReason, kind: policyKind });
          } else {
            lastSiteReason = blockedNavigationReason;
          }
          continue;
        }
        const reason = safeReason(error instanceof Error ? error.message : String(error));
        const kind = classifyTechnicalScanFailure(reason);
        if (isInterruptedBySiteNavigation(reason)) {
          await waitForInterruptedSiteNavigation(page, options.settleMs).catch(() => undefined);
        }
        const recovered = await recoverObservationAfterNavigationError(page, candidate, startedAt).catch(() => null);
        if (recovered) {
          currentUrl = page.url();
          routeDiagnostics.push({
            requestedUrl: normalizedRoute,
            finalUrl: currentUrl,
            httpStatus: null,
            outcome: "observed",
            reason: `recovered_after_${kind}`
          });
          if (recovered.status === "detected") return { ...recovered, attemptedUrls, routeDiagnostics };
          if (recovered.reason !== "no_registration_form") {
            lastDeferredResult = { ...recovered, attemptedUrls };
          } else if (recovered.observation) {
            lastNoFormObservation = recovered.observation;
            const discoveredUrls = await withDeadline(
              page.evaluate(buildReadOnlyRegistrationLinkDiscoveryScript()),
              5_000,
              "link_discovery_timeout"
            ).catch(() => []) as string[];
            routeQueue.unshift(...discoveredUrls);
          }
          continue;
        }
        technicalFailures.push({ reason, kind });
        routeDiagnostics.push({
          requestedUrl: normalizedRoute,
          finalUrl: page.url() || null,
          httpStatus: null,
          outcome: "transport_error",
          failureKind: kind,
          reason
        });
        const httpFallback = httpFallbackForHttpsTransportFailure(normalizedRoute, kind);
        if (httpFallback && !visited.has(httpFallback)) routeQueue.unshift(httpFallback);
      }
    }
    if (lastDeferredResult) {
      return { ...lastDeferredResult, attemptedUrls, routeDiagnostics };
    }
    if (lastSiteReason === "cross_origin_redirect") {
      return {
        status: "deferred",
        reason: lastSiteReason,
        currentUrl,
        durationMs: Date.now() - startedAt,
        blockers: [{ type: "site_http_error", message: lastSiteReason }],
        observation: null,
        failureKind: "site",
        retryable: false,
        attemptedUrls,
        routeDiagnostics
      };
    }
    if (technicalFailures.length) {
      const failure = technicalFailures[technicalFailures.length - 1]!;
      return failed(failure.reason, failure.kind);
    }
    if (lastNoFormObservation) {
      return {
        status: "deferred",
        reason: "no_registration_form",
        currentUrl: lastNoFormObservation.observedUrl,
        durationMs: Date.now() - startedAt,
        blockers: [{ type: "no_registration_form", message: "no_registration_form" }],
        observation: lastNoFormObservation,
        failureKind: "site",
        retryable: false,
        attemptedUrls,
        routeDiagnostics
      };
    }
    if (!technicalFailures.length && lastSiteReason) {
      return {
        status: "deferred",
        reason: lastSiteReason,
        currentUrl,
        durationMs: Date.now() - startedAt,
        blockers: [{ type: "site_http_error", message: lastSiteReason }],
        observation: null,
        failureKind: "site",
        retryable: false,
        attemptedUrls,
        routeDiagnostics
      };
    }
    return failed("registration_route_unavailable", "network");
  } catch (error) {
    const reason = safeReason(error instanceof Error ? error.message : String(error));
    return failed(reason, classifyTechnicalScanFailure(reason));
  } finally {
    await closePageWithDeadline(page, { label: "sprint500 map backfill page", timeoutMs: 2_000 });
    await closeContextWithDeadline(context, { label: "sprint500 map backfill context", timeoutMs: 2_000 });
  }

  function failed(reason: string, failureKind: Sprint500TechnicalFailureKind): Sprint500RegistrationMapBackfillCandidateResult {
    return {
      status: "failed",
      reason: safeReason(reason),
      currentUrl,
      durationMs: Date.now() - startedAt,
      blockers: [],
      observation: null,
      failureKind,
      retryable: true,
      attemptedUrls,
      routeDiagnostics
    };
  }
}

async function activateRegistrationEntryControl(
  page: Page,
  candidate: Sprint500RegistrationMapBackfillCandidateRecord,
  startedAt: number,
  settleMs: number
) {
  const clicked = await withDeadline(page.evaluate(() => {
    const pattern = /register|registration|sign.?up|create.?account|join now|регистрац|зарегистр|inscription|registrarse|registrieren|cr[eé]er.{0,3}(?:un.)?compte|crear.{0,3}cuenta|cadastro/i;
    const controls = Array.from(document.querySelectorAll("button, [role='button'], a[href='#'], a[href='javascript:void(0)']"));
    const target = controls.find((control) => {
      if (!(control instanceof HTMLElement)) return false;
      const style = getComputedStyle(control);
      const rect = control.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || rect.width <= 0 || rect.height <= 0) return false;
      const label = `${control.textContent || ""} ${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`.replace(/\s+/g, " ").trim();
      if (!pattern.test(label) || /login|sign.?in|newsletter|subscribe/i.test(label)) return false;
      if (control.closest("form") && (control as HTMLButtonElement).type === "submit") return false;
      return true;
    }) as HTMLElement | undefined;
    target?.click();
    return Boolean(target);
  }), 5_000, "registration_control_timeout").catch(() => false);
  if (!clicked) return null;
  await page.waitForTimeout(Math.max(300, Math.min(settleMs || 750, 1_500)));
  if (!isCandidateSiteUrl(page.url(), candidate)) return null;
  const observation = await withDeadline(
    page.evaluate(buildReadOnlyRegistrationObserverScript()),
    5_000,
    "page_evaluate_timeout"
  ).catch(() => null) as Omit<Sprint500RegistrationReadOnlyObservation, "observedUrl" | "observedAt"> | null;
  if (!observation) return null;
  const normalized: Sprint500RegistrationReadOnlyObservation = {
    ...observation,
    observedUrl: page.url(),
    observedAt: new Date().toISOString()
  };
  return resultFromObservation(normalized, Date.now() - startedAt, page.url());
}

async function recoverObservationAfterNavigationError(
  page: Page,
  candidate: Sprint500RegistrationMapBackfillCandidateRecord,
  startedAt: number
) {
  const currentUrl = page.url();
  if (!isCandidateSiteUrl(currentUrl, candidate)) return null;
  const usable = await withDeadline(page.evaluate(() => {
    const textLength = (document.body?.innerText || document.body?.textContent || "").trim().length;
    return !location.href.startsWith("chrome-error:") && textLength >= 120;
  }), 3_000, "page_recovery_timeout").catch(() => false);
  if (!usable) return null;
  const observation = await withDeadline(
    page.evaluate(buildReadOnlyRegistrationObserverScript()),
    5_000,
    "page_evaluate_timeout"
  ).catch(() => null) as Omit<Sprint500RegistrationReadOnlyObservation, "observedUrl" | "observedAt"> | null;
  if (!observation) return null;
  const normalized: Sprint500RegistrationReadOnlyObservation = {
    ...observation,
    observedUrl: currentUrl,
    observedAt: new Date().toISOString()
  };
  return resultFromObservation(normalized, Date.now() - startedAt, currentUrl);
}

async function waitForInterruptedSiteNavigation(page: Page, settleMs: number) {
  await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(Math.max(150, Math.min(settleMs || 500, 1_000)));
}

function responseRouteDiagnostic(
  requestedUrl: string,
  finalUrl: string,
  response: Response | null,
  outcome: Sprint500RegistrationRouteDiagnostic["outcome"],
  failureKind?: Sprint500RegistrationRouteDiagnostic["failureKind"],
  reason?: string
): Sprint500RegistrationRouteDiagnostic {
  const headers = response?.headers() ?? {};
  const server = safeDiagnosticHeader(headers.server);
  const protection = detectProtectionProvider(headers);
  return {
    requestedUrl,
    finalUrl,
    httpStatus: response?.status() ?? null,
    outcome,
    ...(failureKind ? { failureKind } : {}),
    ...(reason ? { reason } : {}),
    ...(safeDiagnosticHeader(headers["retry-after"]) ? { retryAfter: safeDiagnosticHeader(headers["retry-after"])! } : {}),
    ...(server ? { server } : {}),
    ...(protection ? { protection } : {})
  };
}

function detectProtectionProvider(headers: Record<string, string>) {
  const haystack = `${headers.server ?? ""} ${headers.via ?? ""} ${headers["x-powered-by"] ?? ""}`.toLowerCase();
  if (headers["cf-ray"] || /cloudflare/.test(haystack)) return "cloudflare" as const;
  if (headers["akamai-grn"] || headers["x-akamai-transformed"] || /akamai/.test(haystack)) return "akamai" as const;
  if (headers["x-iinfo"] || /imperva|incapsula/.test(haystack)) return "imperva" as const;
  if (headers["x-served-by"] || /fastly/.test(haystack)) return "fastly" as const;
  if (/sucuri|varnish|waf/.test(haystack)) return "other" as const;
  return null;
}

function safeDiagnosticHeader(input: string | undefined) {
  const value = input?.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  return value ? value.slice(0, 120) : null;
}

function resultFromObservation(
  observation: Sprint500RegistrationReadOnlyObservation,
  durationMs: number,
  currentUrl: string | null
): Exclude<Sprint500RegistrationMapBackfillCandidateResult, { status: "failed" }> {
  if (observation.blocker) {
    return deferred(observation.blocker, observation);
  }
  if (observation.captcha.kind === "bot_wall") return deferred("bot_wall", observation);
  if (observation.captcha.kind === "unsupported") return deferred(observation.captcha.reason, observation);
  if (observation.unsupportedRequiredClipAount > 0) return deferred("unsupported_required_control", observation);
  if (!observation.emailSelector || !observation.passwordSelector || !observation.submitSelector) {
    return deferred("no_registration_form", observation);
  }
  const captcha = executableCaptcha(observation.captcha);
  const map: Sprint500RegistrationMap = {
    version: 1,
    mode: "registration",
    registrationUrl: currentUrl ?? observation.observedUrl,
    fields: {
      email: detectedField(observation.emailSelector, "email"),
      password: detectedField(observation.passwordSelector, "password"),
      ...(observation.passwordConfirmationSelector
        ? { passwordConfirmation: { ...detectedField(observation.passwordConfirmationSelector, "password_confirmation"), optional: true } }
        : {}),
      ...(observation.usernameSelector
        ? { username: { ...detectedField(observation.usernameSelector, "username"), optional: false } }
        : {})
    },
    ...(observation.additionalFields?.length
      ? {
          additionalFields: observation.additionalFields.map((field) => ({
            selector: field.selector,
            name: field.name,
            kind: field.kind,
            source: "detected",
            inputMode: field.inputMode,
            ...(field.value ? { value: field.value } : {}),
            ...(field.valueSource ? { valueSource: field.valueSource } : {})
          }))
        }
      : {}),
    requiredCheckboxes: observation.requiredCheckboxSelectors.map((selector) => ({
      selector,
      source: "detected",
      evidence: ["Sprint500 read-only mapper observed required consent checkbox"]
    })),
    submit: {
      selector: observation.submitSelector,
      source: "detected",
      evidence: ["Sprint500 read-only mapper observed bounded registration submit"]
    },
    ...(captcha ? { captcha } : {}),
    blockers: []
  };
  return {
    status: "detected",
    registrationMap: map,
    admissionStatus: captcha ? "ready_with_captcha" : "ready_no_captcha",
    currentUrl,
    durationMs,
    blockers: [],
    observation
  };

  function deferred(
    reason: string,
    evidence: Sprint500RegistrationReadOnlyObservation
  ): Exclude<Sprint500RegistrationMapBackfillCandidateResult, { status: "failed" }> {
    return {
      status: "deferred",
      reason,
      currentUrl,
      durationMs,
      blockers: [{ type: blockerTypeForReason(reason), message: reason }],
      observation: evidence,
      failureKind: "site",
      retryable: false
    };
  }
}

function executableCaptcha(captcha: Sprint500ReadOnlyCaptchaObservation) {
  if (
    captcha.kind === "turnstile" ||
    captcha.kind === "recaptcha_v2" ||
    captcha.kind === "recaptcha_v2_enterprise" ||
    captcha.kind === "recaptcha_v3" ||
    captcha.kind === "hcaptcha"
  ) {
    return {
      kind: captcha.kind,
      source: "detected",
      siteKey: captcha.siteKey,
      siteKeySelector: captcha.siteKeySelector,
      responseSelector: captcha.responseSelector
    };
  }
  return null;
}

function detectedField(selector: string, kind: string) {
  return { selector, kind, source: "detected" as const };
}

function contextOptions(proxy: Sprint500RegistrationProxy | null): BrowserContextOptions {
  return {
    viewport: { width: 1440, height: 1100 },
    ignoreHTTPSErrors: true,
    serviceWorkers: "block",
    ...(proxy
      ? {
          proxy: {
            server: proxy.server,
            ...(proxy.username ? { username: proxy.username } : {}),
            ...(proxy.password ? { password: proxy.password } : {})
          }
        }
      : {})
  };
}

async function installReadOnlyRouting(
  context: BrowserContext,
  requestPolicy: (url: string) => Promise<string | null>,
  onBlockedNavigation: (reason: string) => void
) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.abort();
    const resourceType = request.resourceType();
    const url = request.url();
    if (isReadOnlyScanNoise(url, resourceType)) {
      return route.abort();
    }
    const policyFailure = await requestPolicy(url).catch(() => "browser_request_policy_failed");
    if (policyFailure) {
      if (request.isNavigationRequest() && resourceType === "document") onBlockedNavigation(policyFailure);
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
}

function withScanNetwork(
  result: Sprint500RegistrationMapBackfillCandidateResult,
  scanNetwork: Sprint500ScanNetworkObservation
): Sprint500RegistrationMapBackfillCandidateResult {
  return { ...result, scanNetwork };
}

function summarizeBackfillRun(input: {
  candidateCount: number;
  proxyCount: number;
  totalDurationMs: number;
  results: Sprint500RegistrationMapBackfillCandidateResult[];
}): Sprint500RegistrationMapBackfillRunResult {
  const byReason: Record<string, number> = {};
  for (const result of input.results) {
    const reason = result.status === "detected" ? result.admissionStatus : result.reason;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
  }
  return {
    candidateCount: input.candidateCount,
    proxyCount: input.proxyCount,
    stats: {
      total: input.candidateCount,
      processed: input.results.length,
      detected: input.results.filter((result) => result.status === "detected").length,
      readyNoCaptcha: input.results.filter((result) => result.status === "detected" && result.admissionStatus === "ready_no_captcha").length,
      readyWithCaptcha: input.results.filter((result) => result.status === "detected" && result.admissionStatus === "ready_with_captcha").length,
      deferred: input.results.filter((result) => result.status === "deferred").length,
      failed: input.results.filter((result) => result.status === "failed").length,
      retryableFailed: input.results.filter((result) => result.status === "failed" && result.retryable === true).length,
      proxyUnavailable: input.results.some((result) => result.scanNetwork?.proxyFallbackSkippedReason === "unavailable"),
      directAttempts: input.results.filter((result) => Boolean(result.scanNetwork)).length,
      proxyFallbackAttempts: input.results.filter((result) => result.scanNetwork?.path === "proxy_fallback").length,
      proxyFallbackSkipped: input.results.filter((result) => Boolean(result.scanNetwork?.proxyFallbackSkippedReason)).length,
      directRouteAttempts: input.results.reduce((sum, result) => sum + (result.scanNetwork?.directAttemptedRoutes ?? 0), 0),
      proxyRouteAttempts: input.results.reduce((sum, result) => sum + (result.scanNetwork?.proxyAttemptedRoutes ?? 0), 0),
      byReason,
      totalDurationMs: input.totalDurationMs
    }
  };
}

function buildReadOnlyRegistrationLinkDiscoveryScript() {
  const source = READ_ONLY_REGISTRATION_LINK_DISCOVERY.toString();
  return `(() => { const __name = (target) => target; return eval(${JSON.stringify(`(${source})()`)}); })()`;
}

const READ_ONLY_REGISTRATION_LINK_DISCOVERY = () => {
  const scored = Array.from(document.querySelectorAll("a[href]"))
    .map((element) => {
      const anchor = element as HTMLAnchorElement;
      const label = `${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""} ${anchor.title || ""}`.replace(/\s+/g, " ").trim();
      let url: URL;
      try {
        url = new URL(anchor.href, location.href);
      } catch {
        return null;
      }
      if (url.origin !== location.origin || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
      const haystack = `${label} ${url.pathname}`.toLowerCase();
      const score =
        (
          /register|registration|signup|sign-up|create.?account|регистрац|зарегистр|созда.{0,3}аккаунт|inscription|registrar|registrarse|registrazione|registrati|registrieren|cr[eé]er.{0,3}(?:un.)?compte|crear.{0,3}cuenta|cadastro|cadastrar|criar.{0,3}conta|konto.{0,3}erstellen/.test(haystack)
            ? 10
            : 0
        ) +
        (/join|become.?member|new.?account/.test(haystack) ? 6 : 0) -
        (/login|signin|sign-in|logout|password|privacy|terms/.test(haystack) ? 5 : 0);
      if (score <= 0) return null;
      url.hash = "";
      return { url: url.toString(), score };
    })
    .filter((value): value is { url: string; score: number } => Boolean(value))
    .sort((left, right) => right.score - left.score);
  return [...new Set(scored.map((item) => item.url))].slice(0, 8);
};

function blockerTypeForReason(reason: string) {
  if (/browser_request_|unsafe_network/i.test(reason)) return "unsafe_network_target";
  if (/captcha/i.test(reason)) return "unsupported_captcha";
  if (/bot|cloudflare|spam/i.test(reason)) return "bot_wall";
  if (/phone|sms/i.test(reason)) return "phone_required";
  if (/oauth|social/i.test(reason)) return "oauth_only";
  if (/pay|billing|subscribe/i.test(reason)) return "paywall";
  if (/unsupported/i.test(reason)) return "unsupported_required_control";
  return "no_registration_form";
}

function safeReason(input: string) {
  return input.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").slice(0, 300) || "unknown_error";
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, reason: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function boundedInt(input: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(input ?? fallback);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const READ_ONLY_REGISTRATION_OBSERVER = (root: Element): Omit<Sprint500RegistrationReadOnlyObservation, "observedUrl" | "observedAt"> => {
  const selectorFor = (element: Element, form?: HTMLFormElement | null): string | null => {
    const tag = element.tagName.toLowerCase();
    const id = stableIdent(element.getAttribute("id"));
    if (id) return `${tag}#${cssEscape(id)}`;
    const name = stableIdent(element.getAttribute("name"));
    if (name && form && form.querySelectorAll(`${tag}[name='${cssEscape(name)}']`).length === 1) {
      const formSelector = selectorForForm(form);
      return formSelector ? `${formSelector} ${tag}[name='${cssEscape(name)}']` : `${tag}[name='${cssEscape(name)}']`;
    }
    return structuralSelector(element, form ?? null);
  };
  const selectorForForm = (form: HTMLFormElement): string | null => {
    const id = stableIdent(form.getAttribute("id"));
    if (id) return `form#${cssEscape(id)}`;
    const name = stableIdent(form.getAttribute("name"));
    if (name && document.querySelectorAll(`form[name='${cssEscape(name)}']`).length === 1) return `form[name='${cssEscape(name)}']`;
    return structuralSelector(form, null);
  };
  const structuralSelector = (element: Element, boundary: Element | null): string | null => {
    const segments: string[] = [];
    let current: Element | null = element;
    let anchoredById = false;
    while (current && current !== boundary && current !== document.documentElement) {
      const tag = current.tagName.toLowerCase();
      const currentId = stableIdent(current.getAttribute("id"));
      if (currentId) {
        segments.unshift(`${tag}#${cssEscape(currentId)}`);
        anchoredById = true;
        break;
      }
      const parent: Element | null = current.parentElement;
      if (!parent) return null;
      const sameTagSiblings: Element[] = Array.from(parent.children)
        .filter((sibling: Element) => sibling.tagName === current!.tagName);
      const position = sameTagSiblings.indexOf(current) + 1;
      segments.unshift(sameTagSiblings.length > 1 ? `${tag}:nth-of-type(${position})` : tag);
      current = parent;
    }
    if (!segments.length) return null;
    const prefix: string | null = !anchoredById && boundary instanceof HTMLFormElement ? selectorForForm(boundary) : null;
    const selector: string = prefix ? `${prefix} > ${segments.join(" > ")}` : segments.join(" > ");
    try {
      return document.querySelectorAll(selector).length === 1 ? selector : null;
    } catch {
      return null;
    }
  };
  const forms = Array.from(root.querySelectorAll("form"));
  const rankedForms = forms
    .map((candidate) => ({ candidate, score: registrationFormScore(candidate) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  const registrationForms = rankedForms.filter((entry) => entry.score >= 8).map((entry) => entry.candidate);
  const form = registrationForms[0] ?? null;
  const blockerEvidence = detectBlocker(form);
  const blocker = blockerEvidence?.type ?? null;
  const captcha = observeCaptcha(form);
  if (!form) return emptyObservation(registrationForms.length || forms.length, captcha, blocker, blockerEvidence);

  const inputs = Array.from(form.querySelectorAll("input"));
  const visibleInputs = inputs.filter((input) => isVisible(input) && input.type.toLowerCase() !== "hidden");
  const emailCandidates = visibleInputs.filter(isEmailControl);
  const emailConfirmation = bestControl(
    emailCandidates.filter((input) => /confirm|verify|repeat|retype|again|email2|email_confirm|email_verify/i.test(controlIdentity(input))),
    emailScore
  );
  const email = bestControl(emailCandidates.filter((input) => input !== emailConfirmation), emailScore)
    ?? (emailCandidates.length === 1 ? emailCandidates[0]! : null);
  const passwords = visibleInputs.filter((input) => input.type.toLowerCase() === "password");
  const confirmation = bestControl(
    passwords.filter((input) => /confirm|repeat|again|verify|retype|password2|password_?confirm|plainpassword.*second|pass2|pwd2/i.test(controlIdentity(input))),
    passwordScore
  ) ?? (passwords.length === 2 ? passwords[1]! : null);
  const password = bestControl(passwords.filter((input) => input !== confirmation), passwordScore) ?? passwords[0] ?? null;
  const username = bestControl(visibleInputs.filter((input) =>
    input !== email && input !== password && input !== confirmation &&
    isUsernameControl(input)
  ), usernameScore);
  const submitControls = Array.from(form.querySelectorAll("button, input")).filter(isSubmitControl);
  const submit = bestControl(submitControls, submitScore) ?? submitControls[0] ?? null;
  const requiredCheckboxes = Array.from(form.querySelectorAll("input[type='checkbox']"))
    .filter((input) => isConsentCheckbox(input as HTMLInputElement));
  const checkboxSelectorPairs = requiredCheckboxes.map((input) => ({
    input,
    selector: selectorFor(input, form)
  }));
  const requiredCheckboxSelectors = checkboxSelectorPairs
    .map(({ selector }) => selector)
    .filter((value): value is string => Boolean(value))
    .slice(0, 10);
  const accepted = new Set<Element>([email, emailConfirmation, password, confirmation, username, submit].filter(Boolean) as Element[]);
  const supportedCheckboxes = checkboxSelectorPairs
    .filter(({ selector }) => Boolean(selector))
    .slice(0, requiredCheckboxSelectors.length);
  for (const { input } of supportedCheckboxes) accepted.add(input);
  const requiredControls = Array.from(form.querySelectorAll("input[required], textarea[required], select[required], [aria-required='true']"))
    .filter((control) =>
      !accepted.has(control) &&
      !isCaptchaResponse(control) &&
      !(control instanceof HTMLInputElement && ["hidden", "checkbox"].includes(control.type.toLowerCase()))
    );
  const additionalFields: Sprint500DetectedAdditionalField[] = [];
  if (emailConfirmation) {
    const selector = selectorFor(emailConfirmation, form);
    if (selector) {
      additionalFields.push({
        selector,
        name: emailConfirmation.name || emailConfirmation.id || "email_confirmation",
        kind: "email_confirmation",
        inputMode: "fill",
        valueSource: "session_email"
      });
    }
  }
  const handledRadioGroups = new Set<string>();
  for (const control of requiredControls) {
    if (accepted.has(control)) continue;
    const additional = detectedAdditionalField(control, form);
    if (!additional) continue;
    if (control instanceof HTMLInputElement && control.type.toLowerCase() === "radio") {
      const groupName = control.name || additional.selector;
      if (handledRadioGroups.has(groupName)) {
        accepted.add(control);
        continue;
      }
      handledRadioGroups.add(groupName);
      for (const radio of Array.from(form.querySelectorAll("input[type='radio']"))) {
        if ((radio as HTMLInputElement).name === control.name) accepted.add(radio);
      }
    }
    accepted.add(control);
    additionalFields.push(additional);
  }
  const unsupportedCheckboxes = checkboxSelectorPairs
    .filter(({ input }) => !accepted.has(input))
    .map(({ input }) => input);
  const unsupportedOtherControls = requiredControls.filter((control) => !accepted.has(control));
  const unsupportedRequiredControls = [...unsupportedCheckboxes, ...unsupportedOtherControls]
    .slice(0, 20)
    .map((control) => describeRequiredControl(control, form));
  return {
    formCount: registrationForms.length || forms.length,
    emailSelector: email ? selectorFor(email, form) : null,
    passwordSelector: password ? selectorFor(password, form) : null,
    passwordConfirmationSelector: confirmation ? selectorFor(confirmation, form) : null,
    usernameSelector: username ? selectorFor(username, form) : null,
    submitSelector: submit ? selectorFor(submit, form) : null,
    requiredCheckboxSelectors,
    additionalFields,
    unsupportedRequiredClipAount: unsupportedCheckboxes.length + unsupportedOtherControls.length,
    unsupportedRequiredControls,
    captcha,
    blocker,
    blockerEvidence: blockerEvidence ?? undefined
  };

  function emptyObservation(
    formCount: number,
    observedCaptcha: Sprint500ReadOnlyCaptchaObservation,
    observedBlocker: string | null,
    observedBlockerEvidence: { type: string; phrase: string | null; scope: "page" | "form" } | null
  ) {
    return {
      formCount,
      emailSelector: null,
      passwordSelector: null,
      passwordConfirmationSelector: null,
      usernameSelector: null,
      submitSelector: null,
      requiredCheckboxSelectors: [],
      additionalFields: [],
      unsupportedRequiredClipAount: 0,
      unsupportedRequiredControls: [],
      captcha: observedCaptcha,
      blocker: observedBlocker,
      blockerEvidence: observedBlockerEvidence ?? undefined
    };
  }
  function detectBlocker(activeForm: HTMLFormElement | null) {
    const pageText = normalizedText(document.body);
    const formText = normalizedText(activeForm);
    const strongPagePatterns: Array<{ type: string; pattern: RegExp }> = [
      { type: "blocked_by_spam_filter", pattern: /stop spammers|blocked by spam|anti[-\s]?spam (?:service|filter)|your ip (?:is|was) blacklisted/ },
      { type: "bot_wall", pattern: /verify you are human|checking your browser|security verification|performing security verification|just a moment/ }
    ];
    for (const entry of strongPagePatterns) {
      const phrase = pageText.match(entry.pattern)?.[0] ?? null;
      if (phrase) return { type: entry.type, phrase, scope: "page" as const };
    }
    if (!activeForm) return null;
    const requiredPhone = Array.from(activeForm.querySelectorAll("input[type='tel'], input[name*='phone' i], input[id*='phone' i], input[name*='mobile' i], input[id*='mobile' i]"))
      .some((control) => control.hasAttribute("required") || control.getAttribute("aria-required") === "true");
    const phonePhrase = formText.match(/phone number required|sms verification|required mobile|verify (?:your )?phone|mobile verification/)?.[0] ?? null;
    if (requiredPhone || phonePhrase) return { type: "phone_required", phrase: phonePhrase, scope: "form" as const };
    const paymentControl = activeForm.querySelector(
      "input[name*='card' i], input[id*='card' i], input[autocomplete='cc-number'], input[name*='billing' i], select[name*='plan' i]"
    );
    const paywallPhrase = formText.match(
      /payment required|paid (?:plan|membership) required|subscription required|choose (?:a|your) paid plan|upgrade (?:your account )?to (?:register|continue|create)|billing details required/
    )?.[0] ?? null;
    if (paymentControl || paywallPhrase) return { type: "paywall", phrase: paywallPhrase, scope: "form" as const };
    return null;
  }
  function normalizedText(element: Element | null) {
    return (element?.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  }
  function controlIdentity(control: Element) {
    const input = control as HTMLInputElement;
    const labels = "labels" in input && input.labels
      ? Array.from(input.labels).map((label) => label.textContent || "").join(" ")
      : "";
    return `${control.getAttribute("id") || ""} ${control.getAttribute("name") || ""} ${control.getAttribute("placeholder") || ""} ${control.getAttribute("autocomplete") || ""} ${labels}`.replace(/\s+/g, " ").trim().toLowerCase();
  }
  function isEmailControl(input: HTMLInputElement) {
    return input.type.toLowerCase() === "email" || /(?:^|[_\-[\]\s])e-?mail(?:$|[_\-[\]\s])/.test(controlIdentity(input));
  }
  function isUsernameControl(input: HTMLInputElement) {
    const identity = controlIdentity(input);
    if (/first.?name|last.?name|full.?name|company.?name|display.?name|email/.test(identity)) return false;
    return input.autocomplete === "username" || /(?:^|[_\-[\]\s])(?:user_?name|login|nick_?name|handle)(?:$|[_\-[\]\s])/.test(identity);
  }
  function bestControl<T extends Element>(controls: T[], score: (control: T) => number): T | null {
    return controls
      .map((control, index) => ({ control, index, score: score(control) }))
      .sort((left, right) => right.score - left.score || left.index - right.index)[0]?.control ?? null;
  }
  function emailScore(input: HTMLInputElement) {
    const identity = controlIdentity(input);
    return (input.type.toLowerCase() === "email" ? 8 : 0)
      + (/^(?:e-?mail|user_email)$/i.test(input.name || input.id) ? 5 : 0)
      - (/confirm|verify|repeat|retype|again/.test(identity) ? 10 : 0);
  }
  function passwordScore(input: HTMLInputElement) {
    return 10 - (/confirm|verify|repeat|retype|again|second|pass2|pwd2/.test(controlIdentity(input)) ? 10 : 0);
  }
  function usernameScore(input: HTMLInputElement) {
    const identity = controlIdentity(input);
    return (input.autocomplete === "username" ? 8 : 0) + (/user_?name/.test(identity) ? 5 : 0) + (/login|handle|nick/.test(identity) ? 3 : 0);
  }
  function submitScore(control: Element) {
    const identity = `${controlIdentity(control)} ${control.textContent || ""}`.toLowerCase();
    return (/register|sign.?up|create|join|continue|зарегистр|регистрац/.test(identity) ? 8 : 0)
      - (/login|sign.?in|search|subscribe/.test(identity) ? 6 : 0);
  }
  function registrationFormScore(candidate: HTMLFormElement) {
    if (!isVisible(candidate)) return 0;
    const identity = `${candidate.id} ${candidate.name} ${candidate.action} ${normalizedText(candidate)}`.toLowerCase();
    const passwordCount = candidate.querySelectorAll("input[type='password']").length;
    const emailCount = candidate.querySelectorAll("input[type='email'], input[name*='email' i], input[id*='email' i]").length;
    const usernameCount = candidate.querySelectorAll("input[autocomplete='username'], input[name*='username' i], input[id*='username' i]").length;
    return (/register|registration|signup|sign-up|create.?account|join|inscription|registr|регистрац|зарегистр/.test(identity) ? 8 : 0)
      + (passwordCount > 0 ? 5 : 0)
      + (emailCount > 0 ? 4 : 0)
      + (usernameCount > 0 ? 2 : 0)
      - (/newsletter|mailing.?list|search/.test(identity) && passwordCount === 0 ? 10 : 0)
      - (/forgot.?password|reset.?password/.test(identity) ? 8 : 0);
  }
  function detectedAdditionalField(control: Element, activeForm: HTMLFormElement): Sprint500DetectedAdditionalField | null {
    const selector = selectorFor(control, activeForm);
    if (!selector) return null;
    const identity = controlIdentity(control);
    const name = control.getAttribute("name")?.trim() || control.getAttribute("id")?.trim() || "additional";
    if (/captcha|security.?code|verification.?code|sec_code|cptch/.test(identity)) return null;
    if (control instanceof HTMLInputElement) {
      const type = control.type.toLowerCase() || "text";
      if (["file", "tel", "hidden", "checkbox"].includes(type)) return null;
      if (type === "radio") {
        if (!control.value) return null;
        return { selector, name, kind: "radio", inputMode: "check", value: control.value, valueSource: "literal" };
      }
      if (/(?:birth|bday|dob).*(?:year|yyyy)|(?:year|yyyy).*(?:birth|bday|dob)/.test(identity)) {
        return { selector, name, kind: "birth_year", inputMode: "fill", value: "1990", valueSource: "literal" };
      }
      if (type === "date" || /birth|birthday|bday|dob/.test(identity)) {
        return { selector, name, kind: "birthdate", inputMode: "fill", value: "1990-01-01", valueSource: "literal" };
      }
      if (/e-?mail/.test(identity) && /confirm|verify|repeat|retype|again/.test(identity)) {
        return { selector, name, kind: "email_confirmation", inputMode: "fill", valueSource: "session_email" };
      }
      if (type === "password" && /confirm|verify|repeat|retype|again|second|pass2|pwd2/.test(identity)) {
        return { selector, name, kind: "password_confirmation", inputMode: "fill", valueSource: "session_password" };
      }
      if (isUsernameControl(control)) {
        return { selector, name, kind: "username", inputMode: "fill", valueSource: "session_username" };
      }
      if (/first.?name|given.?name|firstname/.test(identity)) {
        return { selector, name, kind: "first_name", inputMode: "fill", value: "Alex", valueSource: "literal" };
      }
      if (/last.?name|family.?name|surname|lastname/.test(identity)) {
        return { selector, name, kind: "last_name", inputMode: "fill", value: "Morgan", valueSource: "literal" };
      }
      if (/full.?name|display.?name|(?:^|[_\-[\]\s])name(?:$|[_\-[\]\s])/.test(identity)) {
        return { selector, name, kind: "full_name", inputMode: "fill", value: "Alex Morgan", valueSource: "literal" };
      }
      if (/company|organization|organisation/.test(identity)) {
        return { selector, name, kind: "organization", inputMode: "fill", value: "Independent", valueSource: "literal" };
      }
      return null;
    }
    if (control instanceof HTMLSelectElement) {
      const options = Array.from(control.options).filter((option) => !option.disabled && option.value.trim());
      const preferred = options.find((option) => /prefer not|rather not|other/i.test(option.text))
        ?? options.find((option) => /united states|usa/i.test(option.text))
        ?? options[0];
      if (!preferred) return null;
      return { selector, name, kind: /country/.test(identity) ? "country" : "select", inputMode: "select", value: preferred.value, valueSource: "literal" };
    }
    if (control instanceof HTMLTextAreaElement && /about|bio|reason|description/.test(identity)) {
      return {
        selector,
        name,
        kind: "profile_text",
        inputMode: "fill",
        value: "Creating an account to use the service.",
        valueSource: "literal"
      };
    }
    return null;
  }
  function describeRequiredControl(control: Element, activeForm: HTMLFormElement): Sprint500UnsupportedRequiredControl {
    const labels = control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement
      ? Array.from(control.labels ?? []).map((label) => label.textContent || "").join(" ")
      : "";
    const nearbyText = control.parentElement?.textContent || "";
    const label = `${labels} ${nearbyText}`.replace(/\s+/g, " ").trim().slice(0, 160) || null;
    return {
      tag: control.tagName.toLowerCase(),
      type: control instanceof HTMLInputElement ? control.type.toLowerCase() || "text" : null,
      name: control.getAttribute("name")?.trim().slice(0, 120) || null,
      id: control.getAttribute("id")?.trim().slice(0, 120) || null,
      label,
      selector: selectorFor(control, activeForm)
    };
  }
  function isLikelyRegistrationForm(form: HTMLFormElement) {
    const identity = `${form.id} ${form.name} ${form.action}`.toLowerCase();
    if (/register|registration|signup|sign-up|join|create/.test(identity)) return true;
    return Boolean(form.querySelector("input[type='password']") && form.querySelector("input[type='email'], input[name*='email' i], input[id*='email' i]"));
  }
  function isSubmitControl(element: Element) {
    if (element instanceof HTMLButtonElement) return (element.type || "submit").toLowerCase() === "submit";
    if (element instanceof HTMLInputElement) return ["submit", "image"].includes(element.type.toLowerCase());
    return false;
  }
  function isVisible(element: Element) {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  }
  function isConsentCheckbox(input: HTMLInputElement) {
    const context = `${input.id} ${input.name} ${input.value} ${input.labels ? Array.from(input.labels).map((label) => label.textContent || "").join(" ") : ""}`.toLowerCase();
    const terms = /agree|accept|terms|privacy|policy|conditions|rules|tos|gdpr|consent/.test(context);
    const marketingOnly = /newsletter|marketing|promo|offers?|subscribe/.test(context) && !terms;
    return !marketingOnly && (input.required || input.getAttribute("aria-required") === "true" || terms);
  }
  function observeCaptcha(activeForm: HTMLFormElement | null): Sprint500ReadOnlyCaptchaObservation {
    if (blocker === "bot_wall" || blocker === "blocked_by_spam_filter") return { kind: "bot_wall" };
    const scope = activeForm ?? document;
    const iframeHosts = Array.from(scope.querySelectorAll("iframe[src]"))
      .map((frame) => {
        try {
          return new URL(frame.getAttribute("src") || "", location.href).hostname;
        } catch {
          return "";
        }
      })
      .filter(Boolean)
      .slice(0, 10);
    const turnstileWidgets = Array.from(scope.querySelectorAll(".cf-turnstile[data-sitekey], [data-sitekey][class*='turnstile' i]"));
    if (turnstileWidgets.length > 1) return unsupportedCaptcha("captcha_multiple_widgets", "turnstile", turnstileWidgets, iframeHosts);
    const turnstile = exactlyOne(turnstileWidgets);
    if (turnstile) return tokenCaptcha("turnstile", turnstile, "input[name='cf-turnstile-response']", ".cf-turnstile[data-sitekey]");
    const recaptchaWidgets = Array.from(scope.querySelectorAll(".g-recaptcha[data-sitekey], [data-sitekey][class*='recaptcha' i]"));
    if (recaptchaWidgets.length > 1) return unsupportedCaptcha("captcha_multiple_widgets", "recaptcha", recaptchaWidgets, iframeHosts);
    const recaptcha = exactlyOne(recaptchaWidgets);
    if (recaptcha) return tokenCaptcha("recaptcha_v2", recaptcha, "textarea[name='g-recaptcha-response']", ".g-recaptcha[data-sitekey]");
    const hcaptchaWidgets = Array.from(scope.querySelectorAll(".h-captcha[data-sitekey], [data-sitekey][class*='h-captcha' i]"));
    if (hcaptchaWidgets.length > 1) return unsupportedCaptcha("captcha_multiple_widgets", "hcaptcha", hcaptchaWidgets, iframeHosts);
    const hcaptcha = exactlyOne(hcaptchaWidgets);
    if (hcaptcha) {
      const responseSelector = scope.querySelectorAll("textarea[name='h-captcha-response']").length === 1
        ? "textarea[name='h-captcha-response']"
        : "input[name='h-captcha-response']";
      return tokenCaptcha("hcaptcha", hcaptcha, responseSelector, ".h-captcha[data-sitekey]");
    }
    if (scope.querySelector("iframe[src*='hcaptcha.com' i], textarea[name='h-captcha-response'], input[name='h-captcha-response']")) {
      return unsupportedCaptcha("captcha_sitekey_missing", "hcaptcha", [], iframeHosts);
    }
    if (scope.querySelector("iframe[src*='recaptcha' i], iframe[src*='google.com/recaptcha' i], textarea[name='g-recaptcha-response']")) {
      return unsupportedCaptcha("captcha_sitekey_missing", "recaptcha", [], iframeHosts);
    }
    if (scope.querySelector("iframe[src*='arkoselabs' i], iframe[src*='funcaptcha' i], [data-pkey], [class*='funcaptcha' i]")) {
      return unsupportedCaptcha("captcha_funcaptcha", "funcaptcha", [], iframeHosts);
    }
    if (scope.querySelector("[class*='geetest' i], iframe[src*='geetest' i]")) {
      return unsupportedCaptcha("captcha_geetest", "geetest", [], iframeHosts);
    }
    if (scope.querySelector("img[src*='captcha' i], img[alt*='captcha' i]")) {
      return unsupportedCaptcha("captcha_image", "image", [], iframeHosts);
    }
    if (scope.querySelector("input[name*='captcha' i], input[id*='captcha' i], input[name*='security_code' i], input[id*='security_code' i]")) {
      return unsupportedCaptcha("captcha_text_input", "text", [], iframeHosts);
    }
    const genericWidgets = Array.from(scope.querySelectorAll(
      "iframe[src*='captcha' i], [data-sitekey], [data-site-key], textarea[name$='captcha-response' i], input[name$='captcha-response' i]"
    ));
    if (genericWidgets.length) {
      return unsupportedCaptcha("captcha_provider_unidentified", "unknown", genericWidgets, iframeHosts);
    }
    return { kind: "none" };
  }
  function tokenCaptcha(kind: Sprint500SupportedCaptchaKind, element: Element, responseSelector: string, siteKeySelector: string): Sprint500ReadOnlyCaptchaObservation {
    const siteKey = element.getAttribute("data-sitekey")?.trim() || "";
    return siteKey
      ? { kind, siteKey, siteKeySelector, responseSelector }
      : unsupportedCaptcha("captcha_sitekey_missing", kind, [element], []);
  }
  function unsupportedCaptcha(
    reason: string,
    providerHint: string,
    elements: Element[],
    iframeHosts: string[]
  ): Sprint500ReadOnlyCaptchaObservation {
    return {
      kind: "unsupported",
      reason,
      providerHint,
      widgetCount: elements.length,
      siteKeyPresent: elements.some((element) => Boolean(element.getAttribute("data-sitekey") || element.getAttribute("data-site-key"))),
      evidenceSelectors: elements.map((element) => selectorFor(element, form)).filter((value): value is string => Boolean(value)).slice(0, 10),
      iframeHosts: [...new Set(iframeHosts)].slice(0, 10)
    };
  }
  function isCaptchaResponse(control: Element) {
    const name = control.getAttribute("name") ?? "";
    return /^(?:g-recaptcha-response|h-captcha-response|cf-turnstile-response)$/.test(name);
  }
  function exactlyOne<T>(items: T[]) {
    return items.length === 1 ? items[0] : null;
  }
  function stableIdent(value: string | null) {
    return value && /^[A-Za-z][A-Za-z0-9_-]{0,100}$/.test(value) ? value : null;
  }
  function cssEscape(value: string) {
    return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/['"\\]/g, "\\$&");
  }
};
