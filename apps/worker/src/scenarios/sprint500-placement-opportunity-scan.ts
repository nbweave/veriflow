import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
  type Response
} from "playwright";
import type { Sprint500PlacementScanBatchStats } from "@veriflow/shared";
import { publicRequestFailure } from "../browser-network-policy";
import {
  closeBrowserWithDeadline,
  closeContextWithDeadline,
  closePageWithDeadline
} from "./sprint500-browser-close";
import type { Sprint500RegistrationProxy } from "./sprint500-registration-executor";
import {
  classifyTechnicalScanFailure,
  isInterruptedBySiteNavigation,
  isReadOnlyScanNoise,
  type Sprint500TechnicalFailureKind
} from "./sprint500-registration-map-backfill";

export type Sprint500PlacementOpportunityType =
  | "direct_submission"
  | "directory_listing"
  | "profile_url"
  | "bio"
  | "forum_topic"
  | "comment"
  | "social_post"
  | "unknown";

export type Sprint500PlacementOpportunityAccess = "anonymous" | "account_required" | "unknown";

export interface Sprint500PlacementOpportunity {
  type: Sprint500PlacementOpportunityType;
  access: Sprint500PlacementOpportunityAccess;
  entryUrl: string;
  formSelector: string | null;
  urlSelector: string | null;
  textSelector: string | null;
  titleSelector: string | null;
  submitSelector: string | null;
  confidence: "low" | "medium" | "high";
  score: number;
  captchaDetected: boolean;
  evidence: string[];
}

export interface Sprint500PlacementOpportunityCandidateRecord {
  id: string;
  siteId?: string | null;
  domain: string;
  url: string;
  analysis?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface Sprint500PlacementOpportunityProxyLease {
  id: string;
  proxyEndpointId?: string | null;
  leaseId?: string | null;
  networkFailureCount?: number | null;
  proxy: Sprint500RegistrationProxy;
}

export interface Sprint500PlacementOpportunityRouteDiagnostic {
  requestedUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  outcome: "observed" | "redirect_rejected" | "access_blocked" | "site_error" | "transport_error" | "policy_blocked";
  failureKind?: Sprint500TechnicalFailureKind | "site";
  reason?: string;
  server?: string;
  protection?: "cloudflare" | "akamai" | "imperva" | "fastly" | "other";
}

export interface Sprint500PlacementOpportunityObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  authWall: boolean;
  paywall: boolean;
  captchaDetected: boolean;
  opportunities: Sprint500PlacementOpportunity[];
  discoveredUrls: string[];
}

export interface Sprint500PlacementOpportunityNetwork {
  path: "direct" | "proxy_fallback";
  directAttemptedRoutes: number;
  proxyAttemptedRoutes: number;
  proxyFallbackReason?: string;
  proxyFallbackSkippedReason?: "budget" | "unavailable";
}

export type Sprint500PlacementOpportunityResult = (
  | {
      status: "detected";
      outcome: "ready_direct" | "account_required" | "candidate_found";
      reason: string;
      bestOpportunity: Sprint500PlacementOpportunity;
      opportunities: Sprint500PlacementOpportunity[];
      currentUrl: string | null;
      durationMs: number;
      retryable: false;
      attemptedUrls: string[];
      batchId?: string;
    }
  | {
      status: "deferred";
      outcome: "no_placement_surface" | "paywall" | "manual_review";
      reason: string;
      bestOpportunity: null;
      opportunities: Sprint500PlacementOpportunity[];
      currentUrl: string | null;
      durationMs: number;
      failureKind?: "site";
      retryable: false;
      attemptedUrls: string[];
      batchId?: string;
    }
  | {
      status: "failed";
      outcome: "technical_error" | "access_blocked";
      reason: string;
      bestOpportunity: null;
      opportunities: [];
      currentUrl: string | null;
      durationMs: number;
      failureKind: Sprint500TechnicalFailureKind;
      retryable: true;
      attemptedUrls: string[];
      batchId?: string;
    }
) & {
  scanNetwork?: Sprint500PlacementOpportunityNetwork;
  routeDiagnostics?: Sprint500PlacementOpportunityRouteDiagnostic[];
};

export interface Sprint500PlacementOpportunityPersistInput {
  candidate: Sprint500PlacementOpportunityCandidateRecord;
  proxy: Sprint500PlacementOpportunityProxyLease | null;
  result: Sprint500PlacementOpportunityResult;
  proxyDisposition: "release" | "increment_failure" | "mark_failed" | "not_assigned";
}

export interface Sprint500PlacementOpportunityRepository {
  fetchPlacementOpportunityCandidates(input: {
    limit: number;
    domains?: string[];
    forceSelected?: boolean;
  }): Promise<Sprint500PlacementOpportunityCandidateRecord[]>;
  reserveActiveProxies(input: {
    limit: number;
    candidateCount: number;
    concurrency: number;
    purpose: "placement_scan";
  }): Promise<Sprint500PlacementOpportunityProxyLease[]>;
  persistPlacementOpportunityResult(input: Sprint500PlacementOpportunityPersistInput): Promise<void>;
  markPlacementOpportunityBatchState?(input: {
    candidateIds: string[];
    batchId?: string;
    status: "scanning" | "failed";
    reason?: string;
    failureKind?: Sprint500TechnicalFailureKind;
  }): Promise<void>;
}

export interface Sprint500PlacementOpportunityOptions {
  batchId?: string;
  batchSize?: number;
  concurrency?: number;
  proxyLimit?: number;
  domains?: string[];
  forceSelected?: boolean;
  headless?: boolean;
  navigationTimeoutMs?: number;
  settleMs?: number;
  maxRoutes?: number;
  proxyMaxRoutes?: number;
  proxyFallbackLimit?: number;
  onProgress?: (progress: Sprint500PlacementScanBatchStats) => Promise<void> | void;
  observe?: (
    candidate: Sprint500PlacementOpportunityCandidateRecord,
    proxy: Sprint500RegistrationProxy | null,
    options: Required<Pick<Sprint500PlacementOpportunityOptions, "headless" | "navigationTimeoutMs" | "settleMs" | "maxRoutes">>
  ) => Promise<Sprint500PlacementOpportunityResult>;
}

export interface Sprint500PlacementOpportunityRunResult {
  candidateCount: number;
  proxyCount: number;
  results: Sprint500PlacementOpportunityResult[];
  stats: Sprint500PlacementScanBatchStats;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 25_000;
const DEFAULT_SETTLE_MS = 500;
const DEFAULT_MAX_ROUTES = 12;
const DEFAULT_PROXY_MAX_ROUTES = 2;
const DEFAULT_PROXY_FALLBACK_LIMIT = 20;

export async function runSprint500PlacementOpportunityScan(
  repository: Sprint500PlacementOpportunityRepository,
  options: Sprint500PlacementOpportunityOptions = {}
): Promise<Sprint500PlacementOpportunityRunResult> {
  const startedAt = Date.now();
  const batchSize = boundedInt(options.batchSize, DEFAULT_BATCH_SIZE, 1, 100);
  const concurrency = boundedInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 20);
  const candidates = await repository.fetchPlacementOpportunityCandidates({
    limit: batchSize,
    domains: options.domains,
    forceSelected: options.forceSelected
  });
  if (!candidates.length) return summarizePlacementOpportunityRun(0, 0, Date.now() - startedAt, []);

  await repository.markPlacementOpportunityBatchState?.({
    candidateIds: candidates.map((candidate) => candidate.id),
    ...(options.batchId ? { batchId: options.batchId } : {}),
    status: "scanning"
  });

  const proxyLimit = boundedInt(options.proxyLimit, Math.min(concurrency, candidates.length), 0, 100);
  const proxies = proxyLimit > 0
    ? await repository.reserveActiveProxies({
        limit: proxyLimit,
        candidateCount: candidates.length,
        concurrency,
        purpose: "placement_scan"
      })
    : [];
  const observerOptions = {
    headless: options.headless ?? true,
    navigationTimeoutMs: boundedInt(options.navigationTimeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS, 5_000, 60_000),
    settleMs: boundedInt(options.settleMs, DEFAULT_SETTLE_MS, 0, 3_000),
    maxRoutes: boundedInt(options.maxRoutes, DEFAULT_MAX_ROUTES, 1, 12)
  };
  const proxyMaxRoutes = boundedInt(options.proxyMaxRoutes, DEFAULT_PROXY_MAX_ROUTES, 1, 4);
  const proxyFallbackLimit = boundedInt(
    options.proxyFallbackLimit,
    Math.min(DEFAULT_PROXY_FALLBACK_LIMIT, candidates.length),
    0,
    candidates.length
  );
  const results: Sprint500PlacementOpportunityResult[] = [];
  const completedCandidateIds = new Set<string>();
  let proxyFallbackClaims = 0;
  let progressTail = Promise.resolve();
  let browser: Browser | null = null;

  function reportProgress() {
    if (!options.onProgress) return Promise.resolve();
    const stats = summarizePlacementOpportunityRun(
      candidates.length,
      proxies.length,
      Date.now() - startedAt,
      results
    ).stats;
    progressTail = progressTail
      .then(() => options.onProgress?.(stats))
      .then(() => undefined)
      .catch(() => undefined);
    return progressTail;
  }

  async function markPendingFailed(error: unknown) {
    const ids = candidates.filter((candidate) => !completedCandidateIds.has(candidate.id)).map((candidate) => candidate.id);
    if (!ids.length) return;
    await repository.markPlacementOpportunityBatchState?.({
      candidateIds: ids,
      ...(options.batchId ? { batchId: options.batchId } : {}),
      status: "failed",
      reason: safeReason(error instanceof Error ? error.message : String(error)),
      failureKind: "network"
    }).catch(() => undefined);
  }

  try {
    if (!options.observe) browser = await chromium.launch({ headless: observerOptions.headless });
    const observe = options.observe ?? ((
      candidate: Sprint500PlacementOpportunityCandidateRecord,
      proxy: Sprint500RegistrationProxy | null,
      attemptOptions: typeof observerOptions
    ) => observePlacementOpportunityWithBrowser(browser!, candidate, proxy, attemptOptions));
    let cursor = 0;

    async function observeWithFallback(
      candidate: Sprint500PlacementOpportunityCandidateRecord,
      proxy: Sprint500PlacementOpportunityProxyLease | null
    ) {
      const direct = await observe(candidate, null, observerOptions);
      const directRoutes = direct.attemptedUrls.length;
      const fallbackReason = placementProxyFallbackReason(direct);
      if (!fallbackReason) {
        return withNetwork(direct, {
          path: "direct",
          directAttemptedRoutes: directRoutes,
          proxyAttemptedRoutes: 0
        });
      }
      if (!proxy) {
        return withNetwork(direct, {
          path: "direct",
          directAttemptedRoutes: directRoutes,
          proxyAttemptedRoutes: 0,
          proxyFallbackReason: fallbackReason,
          proxyFallbackSkippedReason: "unavailable"
        });
      }
      if (proxyFallbackClaims >= proxyFallbackLimit) {
        return withNetwork(direct, {
          path: "direct",
          directAttemptedRoutes: directRoutes,
          proxyAttemptedRoutes: 0,
          proxyFallbackReason: fallbackReason,
          proxyFallbackSkippedReason: "budget"
        });
      }
      proxyFallbackClaims += 1;
      const proxied = await observe(candidate, proxy.proxy, {
        ...observerOptions,
        maxRoutes: proxyMaxRoutes
      });
      return withNetwork({
        ...proxied,
        durationMs: direct.durationMs + proxied.durationMs,
        attemptedUrls: [...new Set([...direct.attemptedUrls, ...proxied.attemptedUrls])].slice(0, 12),
        routeDiagnostics: [...(direct.routeDiagnostics ?? []), ...(proxied.routeDiagnostics ?? [])].slice(0, 12)
      }, {
        path: "proxy_fallback",
        directAttemptedRoutes: directRoutes,
        proxyAttemptedRoutes: proxied.attemptedUrls.length,
        proxyFallbackReason: fallbackReason
      });
    }

    async function worker(workerIndex: number) {
      while (cursor < candidates.length) {
        const candidate = candidates[cursor++];
        if (!candidate) continue;
        const proxy = proxies.length ? proxies[workerIndex % proxies.length] ?? proxies[0] ?? null : null;
        const observed = await observeWithFallback(candidate, proxy).catch((error) =>
          failedPlacementOpportunity(
            safeReason(error instanceof Error ? error.message : String(error)),
            classifyTechnicalScanFailure(error instanceof Error ? error.message : String(error)),
            [],
            null,
            0
          )
        );
        const result = options.batchId ? { ...observed, batchId: options.batchId } : observed;
        results.push(result);
        await repository.persistPlacementOpportunityResult({
          candidate,
          proxy,
          result,
          proxyDisposition: placementOpportunityProxyDisposition(result, proxy)
        });
        completedCandidateIds.add(candidate.id);
        await reportProgress();
      }
    }

    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, candidates.length) }, (_, index) => worker(index))
    );
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
    await progressTail;
    return summarizePlacementOpportunityRun(candidates.length, proxies.length, Date.now() - startedAt, results);
  } catch (error) {
    await markPendingFailed(error);
    throw error;
  } finally {
    await closeBrowserWithDeadline(browser, { label: "sprint500 placement opportunity scan browser" });
  }
}

export async function observeSprint500PlacementOpportunity(
  candidate: Sprint500PlacementOpportunityCandidateRecord,
  proxy: Sprint500RegistrationProxy | null,
  options: Required<Pick<Sprint500PlacementOpportunityOptions, "headless" | "navigationTimeoutMs" | "settleMs" | "maxRoutes">>
) {
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: options.headless });
    return await observePlacementOpportunityWithBrowser(browser, candidate, proxy, options);
  } finally {
    await closeBrowserWithDeadline(browser, { label: "standalone placement opportunity scan browser" });
  }
}

async function observePlacementOpportunityWithBrowser(
  browser: Browser,
  candidate: Sprint500PlacementOpportunityCandidateRecord,
  proxy: Sprint500RegistrationProxy | null,
  options: Required<Pick<Sprint500PlacementOpportunityOptions, "navigationTimeoutMs" | "settleMs" | "maxRoutes">>
): Promise<Sprint500PlacementOpportunityResult> {
  const startedAt = Date.now();
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let currentUrl: string | null = null;
  let observedPages = 0;
  let paywallObserved = false;
  let lastSiteReason: string | null = null;
  let blockedNavigationReason: string | null = null;
  const attemptedUrls: string[] = [];
  const routeDiagnostics: Sprint500PlacementOpportunityRouteDiagnostic[] = [];
  const opportunities: Sprint500PlacementOpportunity[] = [];
  const technicalFailures: Array<{ reason: string; kind: Sprint500TechnicalFailureKind }> = [];

  try {
    context = await browser.newContext(placementContextOptions(proxy));
    await installPlacementReadOnlyRouting(context, (reason) => { blockedNavigationReason = reason; });
    page = await context.newPage();
    const routeQueue = buildPlacementOpportunityCandidateUrls(candidate);
    const visited = new Set<string>();

    while (routeQueue.length && attemptedUrls.length < options.maxRoutes) {
      const routeUrl = normalizeRoute(routeQueue.shift() ?? "");
      if (!routeUrl || visited.has(routeUrl)) continue;
      visited.add(routeUrl);
      attemptedUrls.push(routeUrl);
      blockedNavigationReason = null;
      try {
        const response = await page.goto(routeUrl, {
          waitUntil: "domcontentloaded",
          timeout: Math.min(options.navigationTimeoutMs, 15_000)
        });
        currentUrl = page.url();
        if (!isCandidateSiteUrl(currentUrl, candidate)) {
          lastSiteReason = "cross_origin_redirect";
          routeDiagnostics.push(routeDiagnostic(routeUrl, currentUrl, response, "redirect_rejected", "site", lastSiteReason));
          continue;
        }
        const status = response?.status() ?? 599;
        if (status === 403 || status === 429) {
          technicalFailures.push({ reason: `http_status_${status}`, kind: "access_blocked" });
          routeDiagnostics.push(routeDiagnostic(routeUrl, currentUrl, response, "access_blocked", "access_blocked", `http_status_${status}`));
          continue;
        }
        if (status >= 500) {
          technicalFailures.push({ reason: `http_status_${status}`, kind: "site_unavailable" });
          routeDiagnostics.push(routeDiagnostic(routeUrl, currentUrl, response, "site_error", "site_unavailable", `http_status_${status}`));
          continue;
        }
        if (status >= 400) {
          lastSiteReason = `http_status_${status}`;
          routeDiagnostics.push(routeDiagnostic(routeUrl, currentUrl, response, "site_error", "site", lastSiteReason));
          continue;
        }
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
        const observed = await withDeadline(
          page.evaluate(buildReadOnlyPlacementObserverScript()),
          5_000,
          "placement_page_evaluate_timeout"
        ) as Omit<Sprint500PlacementOpportunityObservation, "observedUrl" | "observedAt">;
        observedPages += 1;
        paywallObserved ||= observed.paywall;
        const normalizedOpportunities = observed.opportunities.map((opportunity) => ({
          ...opportunity,
          entryUrl: currentUrl!
        }));
        opportunities.push(...normalizedOpportunities);
        routeQueue.unshift(...observed.discoveredUrls);
        routeDiagnostics.push(routeDiagnostic(routeUrl, currentUrl, response, "observed"));
        const best = rankPlacementOpportunities(opportunities)[0];
        if (best?.access === "anonymous" && best.confidence === "high") {
          return detectedPlacementOpportunity(best, opportunities, attemptedUrls, currentUrl, Date.now() - startedAt, routeDiagnostics);
        }
      } catch (error) {
        if (blockedNavigationReason) {
          const kind = /dns/i.test(blockedNavigationReason) ? "dns" : "network";
          technicalFailures.push({ reason: blockedNavigationReason, kind });
          routeDiagnostics.push({
            requestedUrl: routeUrl,
            finalUrl: page.url() || null,
            httpStatus: null,
            outcome: "policy_blocked",
            failureKind: kind,
            reason: blockedNavigationReason
          });
          continue;
        }
        const reason = safeReason(error instanceof Error ? error.message : String(error));
        const kind = classifyTechnicalScanFailure(reason);
        if (isInterruptedBySiteNavigation(reason)) {
          await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
          await page.waitForTimeout(250);
          currentUrl = page.url() || currentUrl;
          if (currentUrl && !isCandidateSiteUrl(currentUrl, candidate)) {
            lastSiteReason = "cross_origin_redirect";
            routeDiagnostics.push({
              requestedUrl: routeUrl,
              finalUrl: currentUrl,
              httpStatus: null,
              outcome: "redirect_rejected",
              failureKind: "site",
              reason: lastSiteReason
            });
            continue;
          }
          const recovered = await recoverPlacementObservation(page, candidate).catch(() => null);
          if (recovered) {
            currentUrl = page.url();
            observedPages += 1;
            paywallObserved ||= recovered.paywall;
            opportunities.push(...recovered.opportunities.map((opportunity) => ({ ...opportunity, entryUrl: currentUrl! })));
            routeQueue.unshift(...recovered.discoveredUrls);
            routeDiagnostics.push({
              requestedUrl: routeUrl,
              finalUrl: currentUrl,
              httpStatus: null,
              outcome: "observed",
              reason: "recovered_after_navigation"
            });
            continue;
          }
        }
        technicalFailures.push({ reason, kind });
        routeDiagnostics.push({
          requestedUrl: routeUrl,
          finalUrl: page.url() || null,
          httpStatus: null,
          outcome: "transport_error",
          failureKind: kind,
          reason
        });
      }
    }

    const ranked = rankPlacementOpportunities(opportunities);
    const best = ranked[0];
    if (best) {
      return detectedPlacementOpportunity(best, ranked, attemptedUrls, currentUrl, Date.now() - startedAt, routeDiagnostics);
    }
    if (paywallObserved) {
      return {
        status: "deferred",
        outcome: "paywall",
        reason: "paywall",
        bestOpportunity: null,
        opportunities: [],
        currentUrl,
        durationMs: Date.now() - startedAt,
        failureKind: "site",
        retryable: false,
        attemptedUrls,
        routeDiagnostics
      };
    }
    if (!observedPages && lastSiteReason === "cross_origin_redirect") {
      return {
        status: "deferred",
        outcome: "manual_review",
        reason: "cross_origin_redirect",
        bestOpportunity: null,
        opportunities: [],
        currentUrl,
        durationMs: Date.now() - startedAt,
        failureKind: "site",
        retryable: false,
        attemptedUrls,
        routeDiagnostics
      };
    }
    if (!observedPages && technicalFailures.length) {
      const failure = technicalFailures[technicalFailures.length - 1]!;
      return failedPlacementOpportunity(failure.reason, failure.kind, attemptedUrls, currentUrl, Date.now() - startedAt, routeDiagnostics);
    }
    return {
      status: "deferred",
      outcome: "no_placement_surface",
      reason: "no_placement_surface",
      bestOpportunity: null,
      opportunities: [],
      currentUrl,
      durationMs: Date.now() - startedAt,
      failureKind: "site",
      retryable: false,
      attemptedUrls,
      routeDiagnostics
    };
  } catch (error) {
    const reason = safeReason(error instanceof Error ? error.message : String(error));
    return failedPlacementOpportunity(reason, classifyTechnicalScanFailure(reason), attemptedUrls, currentUrl, Date.now() - startedAt, routeDiagnostics);
  } finally {
    await closePageWithDeadline(page, { label: "placement opportunity scan page", timeoutMs: 2_000 });
    await closeContextWithDeadline(context, { label: "placement opportunity scan context", timeoutMs: 2_000 });
  }
}

function detectedPlacementOpportunity(
  best: Sprint500PlacementOpportunity,
  opportunities: Sprint500PlacementOpportunity[],
  attemptedUrls: string[],
  currentUrl: string | null,
  durationMs: number,
  routeDiagnostics: Sprint500PlacementOpportunityRouteDiagnostic[]
): Sprint500PlacementOpportunityResult {
  const outcome = placementOpportunityOutcome(best);
  return {
    status: "detected",
    outcome,
    reason: outcome,
    bestOpportunity: best,
    opportunities: rankPlacementOpportunities(opportunities).slice(0, 20),
    currentUrl,
    durationMs,
    retryable: false,
    attemptedUrls,
    routeDiagnostics
  };
}

export function placementOpportunityOutcome(best: Sprint500PlacementOpportunity) {
  if (best.access === "account_required") return "account_required" as const;
  if (best.access === "anonymous" && best.confidence === "high") return "ready_direct" as const;
  return "candidate_found" as const;
}

function failedPlacementOpportunity(
  reason: string,
  failureKind: Sprint500TechnicalFailureKind,
  attemptedUrls: string[],
  currentUrl: string | null,
  durationMs: number,
  routeDiagnostics: Sprint500PlacementOpportunityRouteDiagnostic[] = []
): Sprint500PlacementOpportunityResult {
  return {
    status: "failed",
    outcome: failureKind === "access_blocked" ? "access_blocked" : "technical_error",
    reason: safeReason(reason),
    bestOpportunity: null,
    opportunities: [],
    currentUrl,
    durationMs,
    failureKind,
    retryable: true,
    attemptedUrls,
    routeDiagnostics
  };
}

export function buildPlacementOpportunityCandidateUrls(candidate: Pick<Sprint500PlacementOpportunityCandidateRecord, "url">) {
  const urls = [candidate.url];
  try {
    const parsed = new URL(candidate.url);
    const origins = [parsed.origin];
    if (parsed.protocol === "http:" && !parsed.port) {
      const secure = new URL(parsed.toString());
      secure.protocol = "https:";
      origins.unshift(secure.origin);
      urls.unshift(secure.toString());
    }
    for (const origin of origins) {
      urls.push(
        `${origin}/submit`,
        `${origin}/add-site`,
        `${origin}/submit-site`,
        `${origin}/add-listing`,
        `${origin}/list-your-business`,
        `${origin}/settings/profile`,
        `${origin}/profile/edit`,
        `${origin}/account/profile`,
        `${origin}/new-topic`,
        `${origin}/forum`
      );
    }
  } catch {
    // Invalid URLs are removed below.
  }
  return [...new Set(urls.map(normalizeRoute).filter((value): value is string => Boolean(value)))];
}

export function rankPlacementOpportunities(input: Sprint500PlacementOpportunity[]) {
  const byKey = new Map<string, Sprint500PlacementOpportunity>();
  for (const opportunity of input) {
    const key = [
      opportunity.type,
      opportunity.access,
      opportunity.entryUrl,
      opportunity.urlSelector,
      opportunity.textSelector
    ].join("|");
    const existing = byKey.get(key);
    if (!existing || opportunity.score > existing.score) byKey.set(key, opportunity);
  }
  return [...byKey.values()].sort((left, right) =>
    right.score - left.score ||
    confidenceScore(right.confidence) - confidenceScore(left.confidence) ||
    left.entryUrl.localeCompare(right.entryUrl)
  );
}

export function buildReadOnlyPlacementObserverScript() {
  const source = READ_ONLY_PLACEMENT_OBSERVER.toString();
  return `(() => { const __name = (target) => target; return eval(${JSON.stringify(`(${source})()`)}); })()`;
}

const READ_ONLY_PLACEMENT_OBSERVER = (): Omit<Sprint500PlacementOpportunityObservation, "observedUrl" | "observedAt"> => {
  const bodyText = (document.body?.innerText || document.body?.textContent || "").replace(/\s+/g, " ").trim();
  const forms = Array.from(document.forms || []);
  const authWall = forms.some((form) => Boolean(form.querySelector("input[type='password']"))) ||
    /\b(?:sign in|log in|login|войдите|авторизуйтесь)\b.{0,80}\b(?:continue|post|submit|profile|comment|publish|размест|добав)/i.test(bodyText);
  const paywall = /\b(?:paid listing|payment required|subscription required|upgrade (?:your )?(?:plan|account) to (?:submit|post|publish)|purchase (?:a )?(?:listing|plan)|оплатите размещение|платное размещение)\b/i.test(bodyText);
  const captchaDetected = Boolean(document.querySelector(
    "[data-sitekey], iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='challenges.cloudflare.com'], textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response']"
  ));
  const discoveredUrls = Array.from(document.querySelectorAll("a[href]"))
    .map((element) => {
      const anchor = element as HTMLAnchorElement;
      let url: URL;
      try {
        url = new URL(anchor.href, location.href);
      } catch {
        return null;
      }
      if (url.origin !== location.origin || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
      const label = `${anchor.textContent || ""} ${anchor.getAttribute("aria-label") || ""} ${anchor.title || ""}`.replace(/\s+/g, " ").trim();
      const haystack = `${label} ${url.pathname}`.toLowerCase();
      const positive =
        /submit.?site|add.?site|add.?url|suggest.?site|list.?your.?business|add.?business|add.?listing|create.?listing|submit.?listing|размест|добав.{0,6}(?:сайт|ссыл|компан)|предлож.{0,6}сайт/.test(haystack) ? 12 :
        /edit.?profile|profile.?settings|website|homepage|bio|signature|about.?me|профил|подпис/.test(haystack) ? 9 :
        /new.?topic|create.?topic|new.?thread|post.?reply|forum|discussion|комментар|написать.{0,5}пост/.test(haystack) ? 7 : 0;
      if (!positive) return null;
      const negative = /privacy|terms|policy|help|support|login|logout/.test(haystack) ? 5 : 0;
      if (positive - negative <= 0) return null;
      url.hash = "";
      return { url: url.toString(), score: positive - negative };
    })
    .filter((value): value is { url: string; score: number } => Boolean(value))
    .sort((left, right) => right.score - left.score)
    .map((value) => value.url);

  const opportunities: Sprint500PlacementOpportunity[] = [];
  for (const form of forms) {
    const controls = Array.from(form.querySelectorAll("input, textarea, select"))
      .filter((control) => {
        const input = control as HTMLInputElement;
        return input.type !== "hidden" && input.type !== "password" && !input.disabled;
      });
    const described = controls.map((control) => ({
      control,
      selector: selectorFor(control, form),
      text: controlDescription(control)
    }));
    const urlField = bestField(described, /(?:^|\\b)(?:url|website|homepage|web.?site|site.?url|link|ссыл|сайт)(?:\\b|$)/i);
    const textField = bestField(described, /(?:description|bio|about|comment|content|message|body|signature|text|описан|комментар|сообщен|подпис)/i);
    const titleField = bestField(described, /(?:title|subject|topic|headline|name|назван|заголов)/i);
    const formText = `${controlDescription(form)} ${described.map((entry) => entry.text).join(" ")}`.replace(/\s+/g, " ").trim();
    const routeText = `${document.title} ${location.pathname} ${formText}`;
    const strongPlacementIntent =
      /submit.?site|add.?site|add.?url|suggest.?site|listing|business.?directory|add.?business|new.?topic|new.?thread|post.?reply|publish|размест|добав.{0,6}(?:сайт|ссыл|компан)|предлож.{0,6}сайт|профил|комментар/i.test(routeText);
    const profileIntent =
      /edit.?profile|profile.?settings|account.?profile|bio|signature|about.?me|профил|подпис/i.test(routeText);
    const obviousNonPlacement =
      /contact|support|newsletter|subscribe|search|reset.?password|forgot.?password|обратн.{0,5}связ|поиск|подписаться/i.test(routeText);
    if (
      (!strongPlacementIntent && !(profileIntent && (urlField || textField))) ||
      (obviousNonPlacement && !strongPlacementIntent) ||
      (!urlField && !textField)
    ) continue;
    const submit = Array.from(form.querySelectorAll("button, input[type='submit'], input[type='button']"))
      .map((control) => ({ control, text: controlDescription(control) }))
      .sort((left, right) => submitScore(right.text) - submitScore(left.text))[0]?.control ?? null;
    const type = placementType(routeText, Boolean(urlField), Boolean(textField));
    const formRequiresAuth = Boolean(form.querySelector("input[type='password']")) ||
      /\b(?:sign in|log in|login|войдите|авторизуйтесь)\b/i.test(formText);
    const access: Sprint500PlacementOpportunityAccess = formRequiresAuth ? "account_required" : "anonymous";
    const confidence = urlField && submit
      ? "high"
      : (textField && submit ? "medium" : "low");
    const score = placementTypeScore(type) +
      (urlField ? 25 : 0) +
      (textField ? 12 : 0) +
      (submit ? 10 : 0) +
      (access === "anonymous" ? 8 : 0);
    opportunities.push({
      type,
      access,
      entryUrl: location.href,
      formSelector: selectorFor(form, null),
      urlSelector: urlField?.selector ?? null,
      textSelector: textField?.selector ?? null,
      titleSelector: titleField?.selector ?? null,
      submitSelector: submit ? selectorFor(submit, form) : null,
      confidence,
      score,
      captchaDetected,
      evidence: [
        ...(urlField ? [`url_field:${urlField.text.slice(0, 80)}`] : []),
        ...(textField ? [`text_field:${textField.text.slice(0, 80)}`] : []),
        ...(submit ? [`submit:${controlDescription(submit).slice(0, 80)}`] : []),
        ...(formRequiresAuth ? ["form_requires_auth"] : [])
      ]
    });
  }

  if (!opportunities.length && authWall && placementPath(location.pathname)) {
    const type = placementType(`${document.title} ${location.pathname} ${bodyText.slice(0, 500)}`, false, true);
    opportunities.push({
      type,
      access: "account_required",
      entryUrl: location.href,
      formSelector: null,
      urlSelector: null,
      textSelector: null,
      titleSelector: null,
      submitSelector: null,
      confidence: "low",
      score: placementTypeScore(type) - 15,
      captchaDetected,
      evidence: ["placement_route_requires_auth"]
    });
  }

  return {
    formCount: forms.length,
    authWall,
    paywall,
    captchaDetected,
    opportunities,
    discoveredUrls: [...new Set(discoveredUrls)].slice(0, 8)
  };

  function bestField(
    controls: Array<{ control: Element; selector: string | null; text: string }>,
    pattern: RegExp
  ) {
    return controls
      .filter((entry): entry is { control: Element; selector: string; text: string } => Boolean(entry.selector))
      .map((entry) => ({ ...entry, score: pattern.test(entry.text) ? 10 : 0 }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)[0] ?? null;
  }

  function controlDescription(element: Element) {
    const input = element as HTMLInputElement;
    const id = input.id;
    const label = id ? document.querySelector(`label[for='${cssEscape(id)}']`)?.textContent : "";
    return [
      input.name,
      input.id,
      input.type,
      input.placeholder,
      input.getAttribute("aria-label"),
      input.getAttribute("title"),
      label,
      element.textContent
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }

  function selectorFor(element: Element, boundary: Element | null): string | null {
    const tag = element.tagName.toLowerCase();
    const id = stableIdent(element.getAttribute("id"));
    if (id) return `${tag}#${cssEscape(id)}`;
    const name = stableIdent(element.getAttribute("name"));
    if (name) {
      const selector = `${tag}[name='${cssEscape(name)}']`;
      const root = boundary ?? document;
      if (root.querySelectorAll(selector).length === 1) {
        const formSelector = boundary?.tagName === "FORM" ? selectorFor(boundary, null) : null;
        return formSelector ? `${formSelector} ${selector}` : selector;
      }
    }
    const parent = element.parentElement;
    if (!parent) return null;
    const siblings = Array.from(parent.children).filter((child) => child.tagName === element.tagName);
    const index = siblings.indexOf(element) + 1;
    const selector = `${tag}:nth-of-type(${index})`;
    const parentId = stableIdent(parent.id);
    const full = parentId ? `#${cssEscape(parentId)} > ${selector}` : selector;
    try {
      return document.querySelectorAll(full).length === 1 ? full : null;
    } catch {
      return null;
    }
  }

  function stableIdent(value: string | null) {
    const normalized = value?.trim();
    return normalized && normalized.length <= 120 && !/[\\s"'<>]/.test(normalized) ? normalized : null;
  }

  function cssEscape(value: string) {
    return typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(value)
      : value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\\\${character}`);
  }

  function submitScore(text: string) {
    if (/submit|publish|post|save|add|create|send|размест|добав|опублик|сохран/i.test(text)) return 10;
    return 1;
  }

  function placementType(text: string, hasUrl: boolean, hasText: boolean): Sprint500PlacementOpportunityType {
    if (/listing|directory|business|company|каталог|компан/i.test(text)) return "directory_listing";
    if (/profile|website|homepage|профил/i.test(text) && hasUrl) return "profile_url";
    if (/bio|about|signature|подпис/i.test(text)) return "bio";
    if (/topic|thread|forum|discussion|форум|тема/i.test(text)) return "forum_topic";
    if (/comment|комментар/i.test(text)) return "comment";
    if (/feed|status|social|post/i.test(text) && hasText) return "social_post";
    if (hasUrl || hasText) return "direct_submission";
    return "unknown";
  }

  function placementTypeScore(type: Sprint500PlacementOpportunityType) {
    return ({
      direct_submission: 70,
      directory_listing: 68,
      profile_url: 62,
      bio: 56,
      forum_topic: 50,
      comment: 42,
      social_post: 46,
      unknown: 20
    } as Record<Sprint500PlacementOpportunityType, number>)[type];
  }

  function placementPath(pathname: string) {
    return /submit|add(?:-|_)?(?:site|url|listing|business)|listing|profile|settings|account|new(?:-|_)?(?:topic|thread)|forum|comment|publish|post/i.test(pathname);
  }
};

async function recoverPlacementObservation(
  page: Page,
  candidate: Sprint500PlacementOpportunityCandidateRecord
) {
  if (!isCandidateSiteUrl(page.url(), candidate)) return null;
  const usable = await withDeadline(page.evaluate(() =>
    !location.href.startsWith("chrome-error:") &&
    Boolean(document.body) &&
    (document.body?.innerText || document.body?.textContent || "").trim().length >= 80
  ), 3_000, "placement_recovery_timeout").catch(() => false);
  if (!usable) return null;
  return withDeadline(
    page.evaluate(buildReadOnlyPlacementObserverScript()),
    5_000,
    "placement_page_evaluate_timeout"
  ) as Promise<Omit<Sprint500PlacementOpportunityObservation, "observedUrl" | "observedAt">>;
}

function placementContextOptions(proxy: Sprint500RegistrationProxy | null): BrowserContextOptions {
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

async function installPlacementReadOnlyRouting(
  context: BrowserContext,
  onBlockedNavigation: (reason: string) => void
) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.abort();
    const resourceType = request.resourceType();
    if (isReadOnlyScanNoise(request.url(), resourceType)) return route.abort();
    const failure = await publicRequestFailure(request.url()).catch(() => "browser_request_policy_failed");
    if (failure) {
      if (request.isNavigationRequest() && resourceType === "document") onBlockedNavigation(failure);
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
}

function routeDiagnostic(
  requestedUrl: string,
  finalUrl: string | null,
  response: Response | null,
  outcome: Sprint500PlacementOpportunityRouteDiagnostic["outcome"],
  failureKind?: Sprint500PlacementOpportunityRouteDiagnostic["failureKind"],
  reason?: string
): Sprint500PlacementOpportunityRouteDiagnostic {
  const headers = response?.headers() ?? {};
  const server = safeHeader(headers.server);
  const protection = detectProtection(headers);
  return {
    requestedUrl,
    finalUrl,
    httpStatus: response?.status() ?? null,
    outcome,
    ...(failureKind ? { failureKind } : {}),
    ...(reason ? { reason } : {}),
    ...(server ? { server } : {}),
    ...(protection ? { protection } : {})
  };
}

function detectProtection(headers: Record<string, string>) {
  const text = `${headers.server ?? ""} ${headers.via ?? ""}`.toLowerCase();
  if (headers["cf-ray"] || /cloudflare/.test(text)) return "cloudflare" as const;
  if (headers["akamai-grn"] || /akamai/.test(text)) return "akamai" as const;
  if (headers["x-iinfo"] || /imperva|incapsula/.test(text)) return "imperva" as const;
  if (headers["x-served-by"] || /fastly/.test(text)) return "fastly" as const;
  if (/sucuri|varnish|waf/.test(text)) return "other" as const;
  return null;
}

function placementProxyFallbackReason(result: Sprint500PlacementOpportunityResult) {
  if (
    result.status === "failed" &&
    ["access_blocked", "network", "dns", "timeout", "tls"].includes(result.failureKind)
  ) {
    return result.failureKind;
  }
  return null;
}

function placementOpportunityProxyDisposition(
  result: Sprint500PlacementOpportunityResult,
  proxy: Sprint500PlacementOpportunityProxyLease | null
) {
  if (!proxy) return "not_assigned" as const;
  if (
    result.scanNetwork?.path === "proxy_fallback" &&
    result.status === "failed" &&
    ["proxy", "network", "dns", "timeout"].includes(result.failureKind)
  ) {
    return "increment_failure" as const;
  }
  return "release" as const;
}

function withNetwork(
  result: Sprint500PlacementOpportunityResult,
  scanNetwork: Sprint500PlacementOpportunityNetwork
) {
  return { ...result, scanNetwork } as Sprint500PlacementOpportunityResult;
}

function summarizePlacementOpportunityRun(
  candidateCount: number,
  proxyCount: number,
  totalDurationMs: number,
  results: Sprint500PlacementOpportunityResult[]
): Sprint500PlacementOpportunityRunResult {
  const byReason: Record<string, number> = {};
  const byPlacementType: Record<string, number> = {};
  for (const result of results) {
    byReason[result.reason] = (byReason[result.reason] ?? 0) + 1;
    const type = result.bestOpportunity?.type;
    if (type) byPlacementType[type] = (byPlacementType[type] ?? 0) + 1;
  }
  return {
    candidateCount,
    proxyCount,
    results,
    stats: {
      total: candidateCount,
      processed: results.length,
      opportunitiesFound: results.filter((result) => result.status === "detected").length,
      withCaptcha: results.filter((result) => result.bestOpportunity?.captchaDetected === true).length,
      readyDirect: results.filter((result) => result.status === "detected" && result.outcome === "ready_direct").length,
      accountRequired: results.filter((result) => result.status === "detected" && result.outcome === "account_required").length,
      candidateFound: results.filter((result) => result.status === "detected" && result.outcome === "candidate_found").length,
      noSurface: results.filter((result) => result.status === "deferred" && result.outcome === "no_placement_surface").length,
      deferred: results.filter((result) => result.status === "deferred").length,
      failed: results.filter((result) => result.status === "failed").length,
      retryableFailed: results.filter((result) => result.status === "failed" && result.retryable).length,
      proxyUnavailable: results.some((result) => result.scanNetwork?.proxyFallbackSkippedReason === "unavailable"),
      directAttempts: results.filter((result) => Boolean(result.scanNetwork)).length,
      proxyFallbackAttempts: results.filter((result) => result.scanNetwork?.path === "proxy_fallback").length,
      proxyFallbackSkipped: results.filter((result) => Boolean(result.scanNetwork?.proxyFallbackSkippedReason)).length,
      directRouteAttempts: results.reduce((sum, result) => sum + (result.scanNetwork?.directAttemptedRoutes ?? 0), 0),
      proxyRouteAttempts: results.reduce((sum, result) => sum + (result.scanNetwork?.proxyAttemptedRoutes ?? 0), 0),
      byReason,
      byPlacementType,
      totalDurationMs
    }
  };
}

function isCandidateSiteUrl(input: string, candidate: Pick<Sprint500PlacementOpportunityCandidateRecord, "domain" | "url">) {
  try {
    const observed = normalizedHostname(new URL(input).hostname);
    const trusted = [candidate.domain, candidate.url]
      .map((value) => {
        try {
          return normalizedHostname(value.includes("://") ? new URL(value).hostname : value);
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    return trusted.some((hostname) =>
      observed === hostname ||
      observed.endsWith(`.${hostname}`) ||
      hostname.endsWith(`.${observed}`)
    );
  } catch {
    return false;
  }
}

function normalizeRoute(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function normalizedHostname(input: string) {
  return input.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

function confidenceScore(input: Sprint500PlacementOpportunity["confidence"]) {
  return input === "high" ? 3 : input === "medium" ? 2 : 1;
}

function safeHeader(input: string | undefined) {
  const value = input?.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  return value ? value.slice(0, 120) : null;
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
