import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { chromium, type Browser, type BrowserContext, type JSHandle, type LaunchOptions, type Page, type Route } from "playwright";
import { createHash } from "node:crypto";
import { access, mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { structuredReadonlyAdmissionBlocker, type StructuredReadonlyPolicySite } from "./platform-structured-readonly-policy";
import { isPublicDiscoveryIpAddress, lookupPublicAddresses } from "../discovery/safe-discovery-http";
import { sameSiteOwnerHost } from "../sites/workbook-public-example-quality";
import { allowsConveyorReadonlyResearch, type ConveyorReadonlyResearchAuthority, PlatformResearchAuthorityError } from "./platform-conveyor-readonly-research-authority";
import { buildRegistrationSurfaceLineage, type RegistrationSurfaceLineage } from "./platform-candidate-execution-evidence";
import { closedEmailVerificationNoticeShapes, EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES, EMAIL_VERIFICATION_NOTICE_FACT_KIND, EMAIL_VERIFICATION_NOTICE_RULES, emailVerificationNoticeShapesByRules } from "./platform-email-verification-notice";
import type { VNextEmailVerificationShape } from "./platform-vnext-adapter-candidate-contract";

/** L1 is deliberately a shallow module: it does not inject any account,
 * secret, mail, proxy, captcha, queue or PlatformRun service. */
export const ANONYMOUS_BROWSER_OBSERVATION_VERSION = "anonymous-browser-observation-v6";
export const BROWSER_PAGE_SCHEMA_VERSION = "browser-page-observation-v5";
export const L1_ARTIFACT_POLICY_VERSION = "per-page-incremental-v1";
export const L1_ROUTE_POLICY_VERSION = "anonymous-readonly-route-v3";
const MAX_PAGES = 4;
export const L1_MAX_WALL_MS = 30_000;
export const L1_PAGE_TIMEOUT_MS = 7_000;
export const L1_CLEANUP_RESERVE_MS = 2_000;
export const L1_PAGE_BUDGETS = { navigationMs: 4_000, hydrationMs: 500, extractionMs: 1_200, screenshotMs: 500, persistenceMs: 400, cleanupMs: 400 } as const;
export const L1_EXTRACTION_STAGE_BUDGETS = { PAGE_METADATA: 65, FORMS: 125, INPUTS: 175, BUTTONS: 125, LINKS: 125, ACCESSIBILITY_LABELS: 200, ASSERTION_MARKER_CANDIDATES: 80, FRAMEWORK_HINTS: 55, FINALIZATION: 50 } as const;
export const L1_EXTRACTION_LIMITS = { domNodes: 128, forms: 20, controls: 32, links: 24, accessibilityNodes: 32, frames: 0, shadowRoots: 0, evidence: 64, visibleTextBytes: 4_096 } as const;
/** E-mail verification notice read (P9). Deliberately outside the eight checkpointed extraction stages and their
 * budgets: it runs after them, is bounded on its own, never times out or closes the page, and on any failure records
 * no notice. Only the closed shape set it yields is persisted, as typed evidence of the page. It reads the page once,
 * after DOMContentLoaded, the 250 ms hydration wait and the extraction stages: a notice that a script renders later
 * than that is missed, which can only withhold a declaration. */
export const L1_EMAIL_VERIFICATION_NOTICE_BUDGET_MS = 150;
export const L1_EMAIL_VERIFICATION_NOTICE_LIMITS = { nodes: 4_000, characters: 64_000, blocks: 512 } as const;
const MAX_SECONDS = L1_MAX_WALL_MS / 1_000;
const KNOWN_PATHS = ["/login", "/register", "/signup", "/user/login", "/account/login"];
const CAPTCHA = /captcha|recaptcha|hcaptcha|turnstile|verify you are human/i;
const BOT_WALL = /access denied|unusual traffic|just a moment|checking your browser|cloudflare/i;
const SENSITIVE_STRUCTURE = /token|cookie|csrf|authorization|hidden|script/i;

export function browserUrlContainsSensitiveMaterial(value: string | URL) {
  let url: URL; try { url = typeof value === "string" ? new URL(value) : value; } catch { return true; }
  if (url.search) return true;
  let path: string; try { path = decodeURIComponent(url.pathname).toLowerCase(); } catch { return true; }
  if (/(?:^|\/)(?:activate|activation|verify(?:[-_]?email)?|verification|email[-_]?verification|confirm(?:[-_]?email)?|confirmation|magic(?:[-_]?link)?|reset(?:[-_]?password)?|password[-_]?reset|recover(?:y)?|invite|oauth|callback)(?:\/|$)/u.test(path)) return true;
  return path.split("/").some((segment) => segment.length >= 32 && /^[a-z0-9_=.-]+$/iu.test(segment));
}

export type AnonymousBrowserCounters = {
  browserContextsCreated: number; initialCookieCount: number; finalCookieCount: number; finalCookieReadFailures: number; getRequests: number; fillCalls: number; typeCalls: number; clickCalls: number; submitCalls: number;
  stateChangingRequests: number; blockedStateChangingRequests: number; nonReadRequests: number; blockedNonReadRequests: number; externalRequests: number; blockedRequests: number; secretStoreReads: number;
  accountReads: number; mailboxCalls: number; proxyCalls: number; captchaCalls: number;
};
export function anonymousBrowserUnsafeCounterReasons(counters: Partial<AnonymousBrowserCounters> | Record<string, unknown>) {
  const keys = ["finalCookieReadFailures", "fillCalls", "typeCalls", "clickCalls", "submitCalls", "secretStoreReads", "accountReads", "mailboxCalls", "proxyCalls", "captchaCalls", "stateChangingRequests", "blockedStateChangingRequests", "nonReadRequests", "blockedNonReadRequests"] as const;
  const values = new Map<keyof AnonymousBrowserCounters, number>(); const reasons: Array<keyof AnonymousBrowserCounters> = [];
  for (const key of keys) {
    const value = counters[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) { reasons.push(key); continue; }
    values.set(key, value); if (!["stateChangingRequests", "blockedStateChangingRequests", "nonReadRequests", "blockedNonReadRequests"].includes(key) && value > 0) reasons.push(key);
  }
  const unequal = (attempted: keyof AnonymousBrowserCounters, blocked: keyof AnonymousBrowserCounters) => values.has(attempted) && values.has(blocked) && values.get(attempted) !== values.get(blocked);
  if (unequal("stateChangingRequests", "blockedStateChangingRequests")) reasons.push("stateChangingRequests");
  if (unequal("nonReadRequests", "blockedNonReadRequests")) reasons.push("nonReadRequests");
  return [...new Set(reasons)];
}
export type BrowserPreviewRow = { siteId: string; domain: string; sourceUrls: string[]; reason: string[]; estimatedBrowserSeconds: number; estimatedUsd: number; captchaState: "OBSERVED" | "NOT_OBSERVED" };
export type BrowserObservationInput = { siteId: string; batchId?: string; sourceUrls?: string[]; maxPages?: number; maxBrowserSeconds?: number; maxRequests?: number; researchAuthority?: ConveyorReadonlyResearchAuthority; registrationRevalidation?: { entrypoint: string; requiredSemanticFields: string[]; qualifiedSurface?: RegistrationSurfaceLineage } };
export type ResearchRedirectClassification = "SAME_SITE" | "RELATED_FIRST_PARTY_CANDIDATE" | "THIRD_PARTY_AUTH" | "PAYMENT_PROVIDER" | "UNRELATED_EXTERNAL";
export type BrowserResearchResult = {
  httpStatus: number | null; pagesSucceeded: number; blockedReason: string | null; policyUncertain: boolean;
  partialEvidence: boolean; partialEvidencePages: number; failedStage: string | null;
  observedEntrypoints: Record<string, string[]>; pageSummaries: Array<Record<string, unknown>>; forms: Array<Record<string, unknown>>;
  labels: string[]; buttons: string[]; captchaMarkers: string[]; placementSurfaces: Array<{ href: string }>;
  sourceUrl: string; finalUrl: string | null; durationMs: number;
  visitedUrls: string[];
  redirectChain: Array<{ from: string; to: string; status: number; classification: ResearchRedirectClassification }>;
  registrationRevalidation: RegistrationRevalidationTelemetry;
  counters: AnonymousBrowserCounters;
};

export type RegistrationRevalidationTelemetry = {
  attempted: boolean;
  entrypoint: string | null;
  observations: number;
  semanticFormCandidates: number[];
  fieldSetEvolution: string[][];
  selectedOwningForm: string | null;
  completionReason: "NOT_REQUESTED" | "COMPLETE_CURRENT_FORM" | "CURRENT_CHALLENGE" | "STABLE_INCOMPLETE" | "SETTLEMENT_BUDGET_EXPIRED";
  failureReason: string | null;
  subreason: RegistrationSettlementSubreason | null;
  snapshotFailureClass: "NONE" | "TIMEOUT" | "RUNTIME_ERROR";
  staleReplacedClipAount: number;
  snapshots: RegistrationSettlementSnapshot[];
};

export type RegistrationSettlementSubreason = "MISSING_EMAIL" | "MISSING_USERNAME" | "MISSING_PASSWORD" | "MISSING_PASSWORD_CONFIRMATION" | "MISSING_OWNED_SUBMIT" | "REGISTRATION_FORM_OWNERSHIP_AMBIGUOUS" | "NO_REGISTRATION_FORM" | "REGISTRATION_FORM_NOT_POST" | "FORM_REPLACED_DURING_SETTLEMENT" | "SETTLEMENT_BUDGET_EXPIRED" | "CURRENT_CHALLENGE" | "QUALIFIED_REGISTRATION_SURFACE_CHANGED";
export type RegistrationSettlementFormEvidence = {
  fingerprint: string;
  methodClass: "GET" | "POST" | "OTHER";
  actionClass: "REGISTRATION" | "LOGIN" | "CURRENT_PAGE" | "OTHER";
  roles: string[];
  rolePresence: { EMAIL: boolean; USERNAME: boolean; PASSWORD: boolean; PASSWORD_CONFIRMATION: boolean };
  ownedSubmitPresent: boolean;
};
export type RegistrationSettlementSnapshot = {
  candidateForms: RegistrationSettlementFormEvidence[];
  selectedForm: RegistrationSettlementFormEvidence | null;
  ownershipAmbiguous: boolean;
  currentChallengeState: "NONE" | "CAPTCHA" | "BOT_WALL";
  registrationContextConfidence: "LOW" | "MEDIUM" | "HIGH";
};

export type AnonymousBrowserFactory = { launch: (options?: LaunchOptions) => Promise<Browser> };

@Injectable()
export class PlatformAnonymousBrowserObservationService {
  /** Production default. It is a private field, not a Nest constructor token. */
  private browserFactory: AnonymousBrowserFactory = chromium;
  private publicAddressLookup: (host: string) => Promise<Array<{ address: string; family: number }>> = lookupPublicAddresses;

  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: PlatformFlagsService,
    private readonly config: ConfigService
  ) {}

  /** Test construction only. The override is per instance and cannot alter a
   * production provider, global state, or another test. */
  static createForTest(
    prisma: PrismaService,
    flags: PlatformFlagsService,
    config: ConfigService,
    browserFactory: AnonymousBrowserFactory,
    publicAddressLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>
  ) {
    if (!browserFactory || typeof browserFactory.launch !== "function") throw new Error("invalid_test_browser_factory");
    const service = new PlatformAnonymousBrowserObservationService(prisma, flags, config);
    service.browserFactory = browserFactory;
    service.publicAddressLookup = publicAddressLookup ?? (async () => [{ address: "93.184.216.34", family: 4 }]);
    return service;
  }

  /** Database-only candidate selection. It neither starts Chromium nor writes. */
  async preview(limit = 5) {
    const safeLimit = Math.min(5, Math.max(1, Math.floor(limit)));
    const sites = await this.prisma.site.findMany({
      where: { status: "candidate" },
      select: {
        id: true, domain: true, url: true, notes: true, automationAllowed: true, requiresCaptcha: true,
        adapterFactoryCandidate: { select: { status: true, recommendedMode: true, networkHealth: true } },
        anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 5, select: { id: true, blockedReason: true, observedAt: true, contentHash: true, captchaMarkers: true, observedEntrypoints: true, sourceUrl: true, finalUrl: true, forms: true, observedTargets: true } },
        browserObservations: { orderBy: { observedAt: "desc" }, take: 5, select: { id: true, blockedReason: true, observedAt: true, contentHash: true, captchaMarkers: true, botWallMarkers: true } }
      }, orderBy: { domain: "asc" }
    });
    const selected: BrowserPreviewRow[] = []; const rejected: Array<{ siteId: string; domain: string; reason: string }> = [];
    for (const site of sites) {
      const reason = browserExclusion(site);
      if (reason) { rejected.push({ siteId: site.id, domain: site.domain, reason }); continue; }
      const sourceUrls = browserSourceUrls(site.url, site.domain, site.anonymousEnrichments[0]);
      if (!sourceUrls.length) { rejected.push({ siteId: site.id, domain: site.domain, reason: "no_same_host_source_url" }); continue; }
      if (selected.length < safeLimit) selected.push({ siteId: site.id, domain: site.domain, sourceUrls, reason: ["browser_review_required", "prior_http_insufficient"], estimatedBrowserSeconds: MAX_SECONDS, estimatedUsd: browserCost(this.config, MAX_SECONDS), captchaState: captchaObservationState(site) });
      else rejected.push({ siteId: site.id, domain: site.domain, reason: "browser_preview_limit" });
    }
    return {
      preview: true, level: "L1_BROWSER_ANONYMOUS", selected, rejected: rejected.slice(0, 200), rejectedCount: rejected.length,
      limits: { domains: safeLimit, concurrency: 1, maxPagesPerSite: MAX_PAGES, maxBrowserSecondsPerSite: MAX_SECONDS, maxBatchBrowserSeconds: safeLimit * MAX_SECONDS, retries: 0 },
      projection: { browserContexts: 0, expectedBrowserSeconds: selected.length * MAX_SECONDS, maxUsd: selected.reduce((sum, item) => sum + item.estimatedUsd, 0), aiCalls: 0, queueJobs: 0 },
      sideEffects: zeroCounters()
    };
  }

  /** DB-only admission for one exact operator-selected candidate or active
   * site. The explicit factory batch remains GET-only and mutation-free. */
  async previewExact(siteId: string) {
    const site = await this.prisma.site.findUnique({ where: { id: siteId }, select: {
      id: true, domain: true, url: true, status: true, notes: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
      adapterFactoryCandidate: { select: { status: true, recommendedMode: true, networkHealth: true } },
      anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 5, select: { id: true, blockedReason: true, observedAt: true, contentHash: true, captchaMarkers: true, observedEntrypoints: true, sourceUrl: true, finalUrl: true, forms: true, observedTargets: true } },
      browserObservations: { orderBy: { observedAt: "desc" }, take: 5, select: { id: true, blockedReason: true, observedAt: true, contentHash: true, captchaMarkers: true, botWallMarkers: true } },
    } });
    if (!site) throw new BadRequestException("browser_observation_site_not_eligible");
    const blocker = selectedBrowserObservationBlocker(site);
    if (blocker) throw new BadRequestException(`browser_observation_blocked:${blocker}`);
    const sourceUrls = browserSourceUrls(site.url, site.domain, site.anonymousEnrichments[0]);
    if (!sourceUrls.length) throw new BadRequestException("browser_observation_no_allowed_urls");
    return { siteId: site.id, domain: site.domain, sourceUrls, reason: ["operator_selected_exact_site", "bounded_anonymous_readonly"], estimatedBrowserSeconds: MAX_SECONDS, estimatedUsd: browserCost(this.config, MAX_SECONDS) };
  }

  /** Non-persisting SiteIntelligence fallback. It reuses the existing static
   * extractor and browser budgets, but deliberately has no artifact or DB path. */
  async research(input: BrowserObservationInput): Promise<BrowserResearchResult> {
    const maxPages = Math.min(MAX_PAGES, Math.max(1, input.maxPages ?? MAX_PAGES));
    const maxSeconds = Math.min(MAX_SECONDS, Math.max(1, input.maxBrowserSeconds ?? MAX_SECONDS));
    const maxRequests = Math.min(64, Math.max(1, input.maxRequests ?? 32));
    this.assertL1Enabled(input.researchAuthority, { siteId: input.siteId, maxPages, maxBrowserSeconds: maxSeconds, maxRequests });
    const site = await this.prisma.site.findUnique({ where: { id: input.siteId }, select: {
      id: true, domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
    } });
    if (!site || structuredReadonlyAdmissionBlocker(site) || !input.researchAuthority && !site.automationAllowed) throw new BadRequestException("browser_research_site_not_eligible");
    const origin = browserExecutionOrigin(site.url, site.domain, input.sourceUrls); const allowedOrigin = new URL(origin).origin; const allowedHost = new URL(origin).hostname;
    const requestedRegistrationEntrypoint = input.registrationRevalidation && researchSourceAllowed(origin, input.registrationRevalidation.entrypoint)
      ? sanitizedUrl(input.registrationRevalidation.entrypoint)
      : "";
    const registrationRevalidation = emptyRegistrationRevalidation(requestedRegistrationEntrypoint || null);
    const started = Date.now(); const deadline = started + maxSeconds * 1_000; const counters = zeroCounters(); const pages: ObservationPage[] = []; const redirects: BrowserResearchResult["redirectChain"] = [];
    const queue = unique([...(input.sourceUrls ?? []), origin].filter((url) => researchSourceAllowed(origin, url))).slice(0, maxPages);
    let browser: Browser | undefined; let context: BrowserContext | undefined; let blockedReason: string | null = null; let transientBlocker: string | null = null; let failedStage: string | null = null;
    const stop = setTimeout(() => { blockedReason ??= "time_budget_exceeded"; failedStage ??= "BROWSER_WALL"; void context?.close().catch(() => undefined); void browser?.close().catch(() => undefined); }, maxSeconds * 1_000);
    try {
      const pinnedAddress = selectPinnedBrowserAddress(await boundedLookup(() => this.publicAddressLookup(allowedHost), Math.min(2_000, Math.max(1, deadline - Date.now()))));
      browser = await this.browserFactory.launch({ args: [browserHostResolverRule(allowedHost, pinnedAddress)] }); context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, geolocation: undefined, permissions: [] });
      counters.browserContextsCreated = 1; counters.initialCookieCount = (await context.cookies()).length; if (counters.initialCookieCount) throw new BrowserSecurityError("initial_cookies_not_empty");
      let navigationBlocker: ResearchRedirectClassification | null = null;
      await context.route("**/*", async (route) => {
        const request = route.request(); const method = request.method().toUpperCase(); const target = request.url();
        if (!["GET", "HEAD"].includes(method)) return blockNonReadRoute(route, method, counters);
        if (counters.getRequests >= maxRequests) { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
        let url: URL; try { url = new URL(target); } catch { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
        const isNavigation = typeof (request as any).isNavigationRequest === "function" ? (request as any).isNavigationRequest() : (request as any).resourceType?.() === "document";
        const classification = classifyResearchRedirect(origin, target, redirects.length + 1);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin !== allowedOrigin || isNavigation && browserUrlContainsSensitiveMaterial(url)) {
          counters.externalRequests += 1; counters.blockedRequests += 1; if (isNavigation) navigationBlocker = classification; return route.abort("blockedbyclient");
        }
        counters.getRequests += 1; return route.continue();
      });
      for (let sequence = 0; sequence < queue.length && sequence < maxPages && Date.now() < deadline; sequence += 1) {
        const sourceUrl = queue[sequence]!; const page = await context.newPage(); let status: number | null = null;
        (page as any).on?.("popup", (popup: Page) => { void popup.close().catch(() => undefined); });
        (page as any).on?.("response", (response: any) => {
          const responseStatus = Number(response.status?.() ?? 0); if (![301, 302, 303, 307, 308].includes(responseStatus)) return;
          const from = response.url?.(); const location = response.headers?.().location; if (!from || !location) return;
          try { const to = new URL(location, from).toString(); const classification = classifyResearchRedirect(origin, to, redirects.length + 1); if (!redirects.some((item) => item.from === from && item.to === to)) redirects.push({ from: sanitizedUrl(from), to: sanitizedUrl(to), status: responseStatus, classification }); }
          catch { navigationBlocker = "UNRELATED_EXTERNAL"; }
        });
        try {
          const remaining = Math.max(1, Math.min(L1_PAGE_TIMEOUT_MS, deadline - Date.now())); const response = await bounded("research_navigation", remaining, () => page.goto(sourceUrl, { waitUntil: "domcontentloaded", timeout: remaining }), page); status = response?.status() ?? null;
          const finalUrl = page.url(); const classification = classifyResearchRedirect(origin, finalUrl, redirects.length + 1);
          if (!sameOrigin(finalUrl, allowedOrigin)) { navigationBlocker = classification; throw new BrowserSecurityError(classification); }
          if (status !== null && status >= 400) { pages.push(emptyPage(sourceUrl, finalUrl, status)); transientBlocker = `remote_http_status:${status}`; failedStage = "MAIN_DOCUMENT"; continue; }
          let pageBlocker: string | null = null; let pageFailedStage: string | null = null;
          try { await bounded("research_hydration", Math.min(250, Math.max(1, deadline - Date.now())), () => page.waitForTimeout(Math.min(250, Math.max(1, deadline - Date.now()))), page, undefined, false); }
          catch (error) { if (classifyBrowserError(error) !== "page_timeout") throw error; pageBlocker = "page_never_settles"; pageFailedStage = "PAGE_SETTLE"; }
          const controller = new AbortController(); let observed = await inspectPageIncremental(page, sourceUrl, status, { deadline: Math.min(deadline, Date.now() + L1_PAGE_BUDGETS.extractionMs), signal: controller.signal, checkpoint: async () => undefined, afterStage: async () => undefined });
          if (requestedRegistrationEntrypoint && sameResearchEndpoint(observed.finalUrl || sourceUrl, requestedRegistrationEntrypoint)) {
            const settled = await settleRegistrationSemantics(page, observed, sourceUrl, status, deadline, input.registrationRevalidation!);
            observed = settled.observed;
            Object.assign(registrationRevalidation, settled.telemetry);
          }
          pages.push(observed);
          for (const link of observed.links.filter((value) => /login|sign.?in|register|sign.?up|profile|account|settings|member|directory/i.test(value))) if (queue.length < maxPages && researchSourceAllowed(origin, link) && !queue.includes(link)) queue.push(link);
          for (const path of KNOWN_PATHS) { const candidate = new URL(path, origin).toString(); if (queue.length < maxPages && !queue.includes(candidate)) queue.push(candidate); }
          if (observed.captcha.length) { blockedReason = "captcha_unauthorized"; break; }
          if (observed.timedOutStage) { pageBlocker = "post_dcl_extraction_timeout"; pageFailedStage = observed.timedOutStage; }
          if (!researchUsefulObservation([observed], aggregatePages([observed]))) { pageBlocker ??= "no_useful_dom"; pageFailedStage ??= "DOM_EVIDENCE"; }
          if (pageBlocker) { transientBlocker = pageBlocker; failedStage = pageFailedStage; }
          else { transientBlocker = null; failedStage = null; }
        } catch (error) {
          if (classifyBrowserError(error) === "page_timeout") { transientBlocker = "main_document_timeout"; failedStage = "MAIN_DOCUMENT"; if (blockedReason === "time_budget_exceeded") blockedReason = null; }
          else { transientBlocker = "no_useful_dom"; failedStage = "DOM_EVIDENCE"; }
        } finally { await page.close().catch(() => undefined); }
      }
      if (navigationBlocker) blockedReason = navigationBlocker;
      const aggregate = aggregatePages(pages); if (!blockedReason && transientBlocker) blockedReason = transientBlocker; else if (!blockedReason && !researchUsefulObservation(pages, aggregate)) blockedReason = "no_useful_dom";
      if (!await captureFinalCookies(context, counters, Math.min(L1_PAGE_BUDGETS.cleanupMs, Math.max(1, deadline - Date.now())))) blockedReason = "blocked_security";
      if (anonymousBrowserUnsafeCounterReasons(counters).length) blockedReason = "blocked_security";
      return browserResearchResult(origin, pages, redirects, blockedReason, failedStage, counters, Date.now() - started, registrationRevalidation);
    } finally {
      clearTimeout(stop);
      await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined);
    }
  }

  /** Runtime L1 observer. It is intentionally not called by preview or by AI. */
  async observe(input: BrowserObservationInput) {
    return this.observeWithAdmission(input, "CANDIDATE_RESEARCH");
  }

  /** Runtime L1 observer for one exact active site admitted by previewExact. */
  async observeSelected(input: BrowserObservationInput) {
    return this.observeWithAdmission(input, "SELECTED_ACTIVE");
  }

  private async observeWithAdmission(input: BrowserObservationInput, admission: "CANDIDATE_RESEARCH" | "SELECTED_ACTIVE") {
    if (input.researchAuthority) this.assertL1Enabled(input.researchAuthority, { siteId: input.siteId, maxPages: input.maxPages ?? 4, maxBrowserSeconds: input.maxBrowserSeconds ?? 30, maxRequests: input.maxRequests ?? 64 });
    else if (admission === "SELECTED_ACTIVE") this.assertSelectedL1Enabled();
    else this.assertL1Enabled();
    await this.assertArtifactDirectory();
    const site = await this.prisma.site.findUnique({ where: { id: input.siteId }, select: {
      id: true, domain: true, url: true, status: true, automationAllowed: true, notes: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
      anonymousEnrichments: { orderBy: { observedAt: "desc" }, take: 5, select: { blockedReason: true } },
    } });
    if (!site) throw new BadRequestException("browser_observation_site_not_eligible");
    const blocker = admission === "SELECTED_ACTIVE" ? selectedBrowserObservationBlocker(site) : candidateBrowserObservationBlocker(site);
    if (blocker) throw new BadRequestException(`browser_observation_blocked:${blocker}`);
    const origin = browserExecutionOrigin(site.url, site.domain, input.sourceUrls); const allowedOrigin = new URL(origin).origin; const allowedHost = new URL(origin).hostname;
    const urls = unique((input.sourceUrls?.length ? input.sourceUrls : [origin]).filter((value) => sameOrigin(value, allowedOrigin))).slice(0, Math.min(MAX_PAGES, input.maxPages ?? MAX_PAGES));
    if (!urls.length) throw new BadRequestException("browser_observation_no_allowed_urls");
    const maxSeconds = Math.min(MAX_SECONDS, Math.max(1, input.maxBrowserSeconds ?? MAX_SECONDS));
    const wallMs = maxSeconds * 1_000; const cleanupReserveMs = Math.min(L1_CLEANUP_RESERVE_MS, Math.max(0, wallMs - 1));
    const counters = zeroCounters(); const started = Date.now(); const hardDeadline = started + wallMs; const workDeadline = hardDeadline - cleanupReserveMs; let timedOut = false; let browser: Browser | undefined; let context: BrowserContext | undefined; let preContextFailure: Error | undefined;
    const pages: ObservationPage[] = []; const redirects: string[] = []; let pagesAttempted = 0; let screenshotPath: string | undefined; let tracePath: string | undefined; let blockedReason: string | undefined; let pageRuntimeFailed = false;
    const parent = await this.prisma.browserSiteObservation.create({ data: { siteId: site.id, batchId: input.batchId, sourceUrl: origin, contentHash: stableHash({ siteId: site.id, started, pending: true }), sanitizationVersion: ANONYMOUS_BROWSER_OBSERVATION_VERSION, policyStatus: "operator_approved_l1_required" } as Prisma.BrowserSiteObservationUncheckedCreateInput });
    const stop = setTimeout(() => { timedOut = true; blockedReason = "time_budget_exceeded"; void context?.close().catch(() => undefined); void browser?.close().catch(() => undefined); }, maxSeconds * 1000);
    try {
      let pinnedAddress: string;
      try { pinnedAddress = selectPinnedBrowserAddress(await boundedLookup(() => this.publicAddressLookup(allowedHost), Math.min(2_000, Math.max(1, hardDeadline - Date.now())))); }
      catch { throw new BrowserPreflightError("browser_observation_network_preflight_failed"); }
      try { browser = await this.browserFactory.launch({ args: [browserHostResolverRule(allowedHost, pinnedAddress)] }); }
      catch { throw new BrowserPreflightError("browser_observation_browser_launch_failed"); }
      if (timedOut || Date.now() >= hardDeadline) throw new BrowserBudgetError();
      context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, geolocation: undefined, permissions: [] });
      if (timedOut || Date.now() >= hardDeadline) throw new BrowserBudgetError();
      counters.browserContextsCreated += 1; counters.initialCookieCount = (await context.cookies()).length;
      if (counters.initialCookieCount !== 0) throw new BrowserSecurityError("initial_cookies_not_empty");
      await context.tracing.start({ screenshots: true, snapshots: true });
      await context.route("**/*", async (route) => this.guardRoute(route, allowedOrigin, counters, Math.max(1, input.maxRequests ?? 32)));
      for (const [sequence, sourceUrl] of urls.entries()) {
        if (timedOut || Date.now() >= workDeadline) { blockedReason = "time_budget_exceeded"; break; }
        pagesAttempted += 1;
        const page = await context.newPage();
        const pageStartedAt = new Date(); const pageStarted = Date.now(); const pageDeadline = Math.min(workDeadline, pageStarted + L1_PAGE_TIMEOUT_MS);
        // A controller is allocated for exactly one approved page. Closing the
        // page is the reliable Playwright cancellation primitive, while the
        // signal makes the deadline visible to every bounded stage.
        const pageController = new AbortController();
        const pageDeadlineTimer = setTimeout(() => { pageController.abort(); void page.close().catch(() => undefined); }, Math.max(1, pageDeadline - Date.now()));
        const beforeExternal = counters.externalRequests; const beforeBlocked = counters.blockedRequests;
        let observed: ObservationPage | undefined; let responseStatus: number | null = null; let failureCategory: string | undefined; let failureDetail: string | undefined; let navigationMs = 0; let hydrationMs = 0; let extractionMs = 0; let artifactMs = 0; let cleanupMs = 0; let pageScreenshot: ArtifactInfo | undefined; let pageObservationId: string | undefined;
        let navigationStartedAt: Date | undefined; let responseReceivedAt: Date | undefined; let domContentLoadedAt: Date | undefined; let hydrationStartedAt: Date | undefined; let hydrationCompletedAt: Date | undefined; let extractionStartedAt: Date | undefined; let extractionCompletedAt: Date | undefined; let screenshotStartedAt: Date | undefined; let screenshotCompletedAt: Date | undefined; let pageCleanupStartedAt: Date | undefined; let pageCleanupCompletedAt: Date | undefined;
        try {
          const remaining = () => Math.max(0, pageDeadline - Date.now());
          if (!remaining()) throw new BrowserBudgetError();
          const navigationStarted = Date.now(); navigationStartedAt = new Date(navigationStarted);
          const response = await bounded("navigation", Math.min(L1_PAGE_BUDGETS.navigationMs, remaining()), () => page.goto(sourceUrl, { waitUntil: "domcontentloaded", timeout: Math.min(L1_PAGE_BUDGETS.navigationMs, remaining()) }), page, pageController.signal);
          navigationMs = Date.now() - navigationStarted; responseReceivedAt = new Date(); domContentLoadedAt = responseReceivedAt; responseStatus = response?.status() ?? null;
          if (timedOut || !remaining()) throw new BrowserBudgetError();
          const hydrationStarted = Date.now(); hydrationStartedAt = new Date(hydrationStarted); await bounded("hydration", Math.min(L1_PAGE_BUDGETS.hydrationMs, remaining()), () => page.waitForTimeout(Math.min(250, L1_PAGE_BUDGETS.hydrationMs)), page, pageController.signal); hydrationMs = Date.now() - hydrationStarted; hydrationCompletedAt = new Date();
          if (timedOut || !remaining()) throw new BrowserBudgetError();
          const finalUrl = page.url(); if (!sameOrigin(finalUrl, allowedOrigin)) throw new BrowserSecurityError("cross_origin_navigation");
          redirects.push(new URL(finalUrl).hostname);
          pageObservationId = await bounded("persistence", Math.min(L1_PAGE_BUDGETS.persistenceMs, remaining()), () => this.beginPageObservation(parent.id, sourceUrl, sequence, pageStartedAt, responseStatus), page, pageController.signal).catch(() => undefined);
          const extractionStarted = Date.now(); extractionStartedAt = new Date(extractionStarted);
          observed = await inspectPageIncremental(page, sourceUrl, responseStatus, {
            deadline: Math.min(pageDeadline, extractionStarted + L1_PAGE_BUDGETS.extractionMs), signal: pageController.signal,
            checkpoint: async (checkpoint) => this.persistCheckpoint(pageObservationId, checkpoint),
            afterStage: async (stage) => {
              if (stage !== "INPUTS" || pageScreenshot || !remaining()) return;
              const artifactStarted = Date.now(); screenshotStartedAt = new Date(artifactStarted);
              pageScreenshot = await savePageScreenshot(page, site.id, sequence, this.config, Math.min(L1_PAGE_BUDGETS.screenshotMs, remaining()), pageController.signal);
              artifactMs += Date.now() - artifactStarted; screenshotCompletedAt = new Date(); screenshotPath ??= pageScreenshot?.path;
            }
          });
          extractionMs = Date.now() - extractionStarted; extractionCompletedAt = new Date();
          const notices = remaining() ? await observeEmailVerificationNoticeShapes(page, Math.min(L1_EMAIL_VERIFICATION_NOTICE_BUDGET_MS, remaining())) : [];
          if (notices.length) observed.emailVerificationNotices = notices;
          pages.push(observed);
          if (observed.timedOutStage) { failureCategory = "page_timeout"; failureDetail = `page_timeout:${observed.timedOutStage}`; }
          if (!pageScreenshot && remaining()) { const artifactStarted = Date.now(); screenshotStartedAt = new Date(artifactStarted); pageScreenshot = await savePageScreenshot(page, site.id, sequence, this.config, Math.min(L1_PAGE_BUDGETS.screenshotMs, remaining()), pageController.signal); artifactMs += Date.now() - artifactStarted; screenshotCompletedAt = new Date(); screenshotPath ??= pageScreenshot?.path; }
          if (observed.botWalls.length) { blockedReason = "bot_wall_confirmed"; break; }
          if (observed.captcha.length) { blockedReason = "human_gate_captcha_marker"; break; }
        } catch (error) {
          failureCategory = classifyBrowserError(error); failureDetail = sanitizedFailure(error);
          if (!observed) screenshotPath ??= (await saveFailureScreenshot(page, this.config, Math.min(L1_PAGE_BUDGETS.screenshotMs, Math.max(1, pageDeadline - Date.now())), pageController.signal).catch(() => undefined));
        } finally {
          clearTimeout(pageDeadlineTimer);
          const cleanupStarted = Date.now(); pageCleanupStartedAt = new Date(cleanupStarted); await page.close().catch(() => undefined); cleanupMs = Date.now() - cleanupStarted; pageCleanupCompletedAt = new Date();
          const pageAggregate = observed ?? emptyPage(sourceUrl, page.url(), responseStatus);
          const pageEvidence = pageTypedEvidence(pageAggregate, site.domain);
          const row = { browserSiteObservationId: parent.id, approvedUrl: sourceUrl, sequence, status: pageAggregate.partialEvidenceAvailable && failureCategory === "page_timeout" ? "partial_timeout" : failureCategory ?? "completed", httpStatus: responseStatus, startedAt: pageStartedAt, completedAt: new Date(), navigationStartedAt, responseReceivedAt, domContentLoadedAt, hydrationStartedAt, hydrationCompletedAt, extractionStartedAt, extractionCompletedAt, screenshotStartedAt, screenshotCompletedAt, pageCleanupStartedAt, pageCleanupCompletedAt, navigationMs, hydrationMs, extractionMs, artifactMs, persistenceMs: 0, cleanupMs, forms: pageAggregate.forms, semanticTargets: pageAggregate.targets, typedEvidence: pageEvidence, evidenceHash: stableHash(pageEvidence), captchaMarkers: pageAggregate.captcha, botWallMarkers: pageAggregate.botWalls, humanGateMarkers: [...pageAggregate.captcha, ...pageAggregate.botWalls], externalRequests: counters.externalRequests - beforeExternal, blockedRequests: counters.blockedRequests - beforeBlocked, screenshotPath: pageScreenshot?.path, screenshotSizeBytes: pageScreenshot?.size, screenshotChecksum: pageScreenshot?.checksum, traceDisposition: "context_trace_pending", completedStages: pageAggregate.completedStages, timedOutStage: pageAggregate.timedOutStage, partialEvidenceAvailable: pageAggregate.partialEvidenceAvailable, partialEvidenceCount: pageEvidence.length, extractionDisposition: pageAggregate.extractionDisposition, failureCategory, failureDetail, pageContentHash: stableHash(pageAggregate), sanitizationVersion: BROWSER_PAGE_SCHEMA_VERSION, truncated: pageAggregate.truncated, artifactIncomplete: !pageScreenshot };
          try { await bounded("persistence", L1_PAGE_BUDGETS.persistenceMs, () => this.persistPage(row, pageObservationId), page); }
          catch (error) { failureCategory ??= classifyBrowserError(error); failureDetail ??= sanitizedFailure(error); blockedReason ??= "runtime_error"; }
          if (failureCategory === "blocked_security") { blockedReason = "blocked_security"; break; }
          if (failureCategory === "page_timeout" || failureCategory === "time_budget_exceeded") { if (Date.now() >= workDeadline) { blockedReason = "time_budget_exceeded"; break; } continue; }
          // A page-local navigation/extraction failure is recorded on its page.
          // It must not invalidate useful evidence from another approved URL.
          // Persistence, security and context failures remain aggregate blockers.
          if (failureCategory) { pageRuntimeFailed = true; continue; }
        }
      }
    } catch (error) {
      if (!context && counters.browserContextsCreated === 0) { preContextFailure = error instanceof BrowserPreflightError ? error : new BrowserPreflightError("browser_observation_precontext_failed"); blockedReason = "runtime_error"; }
      else blockedReason = classifyBrowserError(error);
    } finally {
      clearTimeout(stop);
      const cleanupStartedAt = Date.now();
      let traceStatus = "not_started";
      if (context) {
        if (!await captureFinalCookies(context, counters, Math.min(L1_PAGE_BUDGETS.cleanupMs, Math.max(1, hardDeadline - Date.now())))) blockedReason = "blocked_security";
        const trace = await saveTrace(context, site.id, this.config, L1_CLEANUP_RESERVE_MS).catch(() => ({ status: "flush_failed", path: undefined }));
        tracePath = trace.path; traceStatus = trace.status;
        await this.finalizePageTraceDispositions(parent.id, traceStatus);
        await context.close().catch(() => undefined);
      }
      await browser?.close().catch(() => undefined);
      const cleanupDurationMs = Math.max(0, Date.now() - cleanupStartedAt);
      const durationMs = Math.min(Date.now(), hardDeadline) - started;
      const billableDurationMs = Math.min(Math.max(0, cleanupStartedAt - started), hardDeadline - started);
      if (anonymousBrowserUnsafeCounterReasons(counters).length) blockedReason = "blocked_security";
      const aggregate = aggregatePages(pages); const evidence = pages.flatMap((page) => pageTypedEvidence(page, site.domain)).slice(0, L1_EXTRACTION_LIMITS.evidence);
      if (!blockedReason && pageRuntimeFailed && !aiEligibleObservation(aggregate, structuralEvidence(evidence), undefined)) blockedReason = "runtime_error";
      if (!blockedReason && aggregate.botWalls.length) blockedReason = "bot_wall_confirmed";
      else if (!blockedReason && aggregate.captcha.length) blockedReason = "human_gate_captcha_marker";
      const value = {
        siteId: site.id, batchId: input.batchId, sourceUrl: origin, finalUrl: pages.at(-1)?.finalUrl, browserVersion: browser?.version?.(), pageStatus: pages.at(-1)?.status ?? null,
        redirectHosts: unique(redirects), title: pages[0]?.title ?? null, frameworkHints: aggregate.frameworkHints, observedEntrypoints: aggregate.entrypoints,
        semanticTargets: aggregate.targets, forms: aggregate.forms, inputs: aggregate.inputs, buttons: aggregate.buttons, roles: aggregate.roles, labels: aggregate.labels,
        placeholders: aggregate.placeholders, captchaMarkers: aggregate.captcha, botWallMarkers: aggregate.botWalls, assertionMarkers: aggregate.assertions,
        evidence, hydrationDetected: aggregate.hydration, policyStatus: "operator_approved_l1_required", blockedReason,
        screenshotPath, tracePath, traceStatus, artifactIncomplete: !screenshotPath || traceStatus !== "saved", durationMs, browserSeconds: Math.ceil(billableDurationMs / 1000), externalRequestCount: counters.externalRequests,
        blockedRequestCount: counters.blockedRequests, initialCookieCount: counters.initialCookieCount, requestCount: counters.getRequests, browserContexts: counters.browserContextsCreated,
        contentHash: stableHash({ aggregate, evidence }), sanitizationVersion: ANONYMOUS_BROWSER_OBSERVATION_VERSION
      };
      const saved = await this.updateParent(parent, value) as { id: string; blockedReason?: string | null; browserSeconds: number; durationMs: number; initialCookieCount: number; evidence: Prisma.JsonValue; screenshotPath?: string | null; tracePath?: string | null };
      if (preContextFailure) throw preContextFailure;
      return { ...saved, counters, pagesAttempted, pagesSucceeded: pages.length, billableDurationMs, cleanupDurationMs, useful: usefulObservation(aggregate), aiEligible: aiEligibleObservation(aggregate, structuralEvidence(evidence), blockedReason) };
    }
  }

  private async guardRoute(route: Route, allowedOrigin: string, counters: AnonymousBrowserCounters, maxRequests: number) {
    const request = route.request(); const method = request.method().toUpperCase(); const url = request.url();
    if (!["GET", "HEAD"].includes(method)) return blockNonReadRoute(route, method, counters);
    if ((request as unknown as { isNavigationRequest?: () => boolean }).isNavigationRequest?.() && browserUrlContainsSensitiveMaterial(url)) { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
    let target: URL; try { target = new URL(url); } catch { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
    if (target.origin !== allowedOrigin) { counters.externalRequests += 1; counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
    if (counters.getRequests >= maxRequests) { counters.blockedRequests += 1; return route.abort("blockedbyclient"); }
    counters.getRequests += 1;
    return route.continue();
  }

  private assertL1Enabled(authority?: ConveyorReadonlyResearchAuthority, input?: { siteId: string; maxPages: number; maxBrowserSeconds: number; maxRequests: number }) {
    if (!this.flags.enabled("BROWSER_EXECUTION_ENABLED")) throw new PlatformResearchAuthorityError("BROWSER_RUNTIME_DISABLED");
    if (authority && input) {
      if (!allowsConveyorReadonlyResearch(authority, "BROWSER", input)) throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
      return;
    }
    if (!this.flags.enabled("ANONYMOUS_BROWSER_OBSERVATION") || !this.flags.enabled("AI_READONLY_ENRICHMENT")) {
      if (!authority || !input) throw new PlatformResearchAuthorityError("RESEARCH_FEATURE_DISABLED");
      if (!allowsConveyorReadonlyResearch(authority, "BROWSER", input)) throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
    }
    if (this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new BadRequestException("anonymous_browser_observation_execution_guard_failed");
  }

  private assertSelectedL1Enabled() {
    if (!this.flags.enabled("BROWSER_EXECUTION_ENABLED")) throw new PlatformResearchAuthorityError("BROWSER_RUNTIME_DISABLED");
    if (!this.flags.enabled("ANONYMOUS_BROWSER_OBSERVATION")) throw new PlatformResearchAuthorityError("RESEARCH_FEATURE_DISABLED");
    if (this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new BadRequestException("anonymous_browser_observation_execution_guard_failed");
  }

  private async assertArtifactDirectory() {
    const dir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR")?.trim();
    if (!dir) throw new BadRequestException("browser_observation_artifact_dir_required");
    const probe = join(dir, `.l1-artifact-probe-${process.pid}-${Date.now()}`);
    try { await mkdir(dir, { recursive: true }); await access(dir, constants.W_OK); await writeFile(probe, "", { flag: "wx", mode: 0o600 }); await unlink(probe); }
    catch { throw new BadRequestException("browser_observation_artifact_dir_unavailable"); }
  }

  private async beginPageObservation(browserSiteObservationId: string, approvedUrl: string, sequence: number, startedAt: Date, httpStatus: number | null) {
    const model = (this.prisma as unknown as { browserPageObservation?: { create(input: { data: Record<string, unknown> }): Promise<{ id: string }> } }).browserPageObservation;
    if (!model) return undefined;
    const row = await model.create({ data: { browserSiteObservationId, approvedUrl, sequence, status: "extracting", httpStatus, startedAt, completedAt: startedAt, navigationMs: 0, hydrationMs: 0, extractionMs: 0, artifactMs: 0, persistenceMs: 0, cleanupMs: 0, forms: [], semanticTargets: [], typedEvidence: [], evidenceHash: stableHash([]), captchaMarkers: [], botWallMarkers: [], humanGateMarkers: [], externalRequests: 0, blockedRequests: 0, traceDisposition: "context_trace_pending", completedStages: [], partialEvidenceAvailable: false, partialEvidenceCount: 0, extractionDisposition: "extracting", pageContentHash: stableHash({ approvedUrl, pending: true }), sanitizationVersion: BROWSER_PAGE_SCHEMA_VERSION, truncated: false, artifactIncomplete: true } });
    return row.id;
  }

  private async persistCheckpoint(browserPageObservationId: string | undefined, checkpoint: ExtractionCheckpoint) {
    if (!browserPageObservationId) return;
    const model = (this.prisma as unknown as { browserPageEvidenceCheckpoint?: { create(input: { data: Record<string, unknown> }): Promise<unknown> } }).browserPageEvidenceCheckpoint;
    await model?.create?.({ data: { browserPageObservationId, ...checkpoint, schemaVersion: BROWSER_PAGE_SCHEMA_VERSION } });
  }

  private async persistPage(data: Record<string, unknown>, existingId?: string) {
    const model = (this.prisma as unknown as { browserPageObservation?: { create(input: { data: Record<string, unknown> }): Promise<{ id: string }>; update?(input: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown> } }).browserPageObservation;
    if (!model) return;
    const started = Date.now(); const created = existingId ? { id: existingId } : await model.create({ data });
    // Only runtime-finalization metadata is updated; captured page evidence is
    // append-only and was committed by create before this measurement exists.
    await model.update?.({ where: { id: created.id }, data: existingId ? { ...data, persistenceMs: Date.now() - started } : { persistenceMs: Date.now() - started } });
  }

  private async finalizePageTraceDispositions(browserSiteObservationId: string, traceDisposition: string) {
    const model = (this.prisma as unknown as { browserPageObservation?: { updateMany?(input: { where: { browserSiteObservationId: string }; data: Record<string, unknown> }): Promise<unknown> } }).browserPageObservation;
    await model?.updateMany?.({ where: { browserSiteObservationId }, data: { traceDisposition } });
  }

  private async updateParent(parent: { id: string }, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const model = (this.prisma as unknown as { browserSiteObservation: { update?: (input: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown> } }).browserSiteObservation;
    return model.update ? await model.update({ where: { id: parent.id }, data }) as Record<string, unknown> : { ...parent, ...data };
  }
}

export function selectedBrowserObservationBlocker(site: (StructuredReadonlyPolicySite & { automationAllowed?: boolean; notes?: string | null }) | null | undefined) {
  if (site?.status === "candidate") return candidateBrowserObservationBlocker(site);
  if (site?.status !== "active") return "site_not_active";
  return structuredReadonlyAdmissionBlocker(site)?.toLowerCase() ?? null;
}

function candidateBrowserObservationBlocker(site: (StructuredReadonlyPolicySite & { automationAllowed?: boolean; notes?: string | null }) | null | undefined) {
  if (site?.status !== "candidate") return "site_not_candidate";
  const policyBlocker = structuredReadonlyAdmissionBlocker(site);
  if (policyBlocker) return policyBlocker.toLowerCase();
  return browserExclusion({ ...site, adapterFactoryCandidate: { status: "BROWSER_REVIEW_REQUIRED", recommendedMode: "BROWSER_REVIEW_REQUIRED", networkHealth: "healthy" }, anonymousEnrichments: [], browserObservations: [] });
}

export function browserExclusion(site: any): string | null {
  const candidate = site.adapterFactoryCandidate;
  if (site.status === "archived") return "archived";
  if (site.status === "broken") return "broken";
  if (!candidate || (candidate.status !== "BROWSER_REVIEW_REQUIRED" && candidate.recommendedMode !== "BROWSER_REVIEW_REQUIRED")) return "not_browser_review_required";
  if (/^api\.|^account\./i.test(site.domain)) return "account_or_api_subdomain";
  return null;
}

function captchaObservationState(site: { requiresCaptcha?: boolean; anonymousEnrichments?: Array<{ captchaMarkers?: unknown }>; browserObservations?: Array<{ captchaMarkers?: unknown }> }): "OBSERVED" | "NOT_OBSERVED" {
  const observations = [...(site.anonymousEnrichments ?? []), ...(site.browserObservations ?? [])];
  return site.requiresCaptcha || observations.some((item) => Array.isArray(item.captchaMarkers) && item.captchaMarkers.length > 0)
    ? "OBSERVED"
    : "NOT_OBSERVED";
}

function browserSourceUrls(raw: string, domain: string, enrichment: any): string[] {
  const hints = [enrichment?.finalUrl, enrichment?.sourceUrl, ...Object.values(enrichment?.observedEntrypoints ?? {}).flatMap((value: any) => Array.isArray(value) ? value : [value])];
  const origin = browserExecutionOrigin(raw, domain, hints); const candidates = [origin, ...hints, ...KNOWN_PATHS.map((path) => new URL(path, origin).toString())];
  return unique(candidates.filter((value): value is string => typeof value === "string" && sameOrigin(value, new URL(origin).origin))).slice(0, MAX_PAGES);
}

type ExtractionStage = keyof typeof L1_EXTRACTION_STAGE_BUDGETS;
type ExtractionCheckpoint = { stage: ExtractionStage; status: "completed" | "completed_truncated" | "skipped_no_budget" | "timed_out" | "failed_safe"; startedAt: Date; completedAt: Date; durationMs: number; extractedCount: number; truncated: boolean; timeout: boolean; sanitizedFailure?: string; evidenceHash: string };
/** emailVerificationNotices is set only when the page announced a shape, so a notice-free page keeps its exact bytes
 * (and its pageContentHash). */
type ObservationPage = { sourceUrl: string; finalUrl: string; status: number | null; title: string; forms: any[]; inputs: any[]; buttons: any[]; links: string[]; labels: string[]; roles: string[]; placeholders: string[]; targets: any[]; captcha: string[]; botWalls: string[]; assertions: string[]; frameworkHints: string[]; hydration: boolean; truncated: boolean; completedStages: ExtractionStage[]; timedOutStage?: ExtractionStage; partialEvidenceAvailable: boolean; extractionDisposition: "completed" | "partial_timeout" | "no_budget" | "failed_safe"; emailVerificationNotices?: VNextEmailVerificationShape[] };
type ArtifactInfo = { path: string; size: number; checksum: string };
type StructuralField = { tag: string; type: string; name: string; id: string; placeholder: string; label: string; autocomplete: string; required: boolean; cssHint: string; formIndex: number | null };
type StructuralButtonTarget = { kind: "button"; targetType: "button"; tag: string; type: string; formIndex: number | null; visibleText: string; runtimeActivation: "NATIVE_SUBMIT" | "DOM_HANDLER" | "UNPROVEN" };
type StructuralForm = { formIndex: number; action: string; method: string; fields: StructuralField[]; buttons: string[] };
type StructuralSnapshot = { forms: StructuralForm[]; inputs: StructuralField[]; buttons: string[]; buttonTargets: StructuralButtonTarget[]; links: string[]; labels: string[]; roles: string[]; frameworkHints: string[]; hydration: boolean; truncated: boolean };

async function inspectPageIncremental(page: Page, sourceUrl: string, status: number | null, options: { deadline: number; signal: AbortSignal; checkpoint: (checkpoint: ExtractionCheckpoint) => Promise<void>; afterStage: (stage: ExtractionStage) => Promise<void> }): Promise<ObservationPage> {
  const value = emptyPage(sourceUrl, page.url(), status); let snapshot: StructuralSnapshot | undefined;
  const run = async (stage: ExtractionStage, extract: () => Promise<unknown>, apply: (result: any) => void, count: () => number) => {
    const started = Date.now(); const remaining = Math.max(0, options.deadline - started); const budget = Math.min(L1_EXTRACTION_STAGE_BUDGETS[stage], remaining);
    if (!budget || options.signal.aborted) { value.timedOutStage = stage; value.extractionDisposition = "no_budget"; await options.checkpoint(checkpoint(stage, "skipped_no_budget", started, 0, 0, false, true)); return false; }
    try {
      const result = await bounded(stage, budget, extract, page, options.signal); apply(result); value.completedStages.push(stage);
      const truncated = value.truncated;
      try { await options.checkpoint(checkpoint(stage, truncated ? "completed_truncated" : "completed", started, Date.now() - started, count(), truncated, false)); }
      catch (error) { value.timedOutStage = stage; value.extractionDisposition = classifyBrowserError(error) === "page_timeout" ? "partial_timeout" : "failed_safe"; return false; }
      await options.afterStage(stage); return true;
    } catch (error) {
      const timeout = classifyBrowserError(error) === "page_timeout"; value.timedOutStage = stage; value.extractionDisposition = timeout ? "partial_timeout" : "failed_safe";
      await options.checkpoint(checkpoint(stage, timeout ? "timed_out" : "failed_safe", started, Date.now() - started, count(), value.truncated, timeout, sanitizedFailure(error))).catch(() => undefined); return false;
    }
  };
  if (!await run("PAGE_METADATA", async () => ({ title: sanitize(await page.title()), finalUrl: page.url() }), (data) => { value.title = data.title; value.finalUrl = data.finalUrl; }, () => value.title ? 1 : 0)) return finishPartial(value);
  if (!await run("LINKS", async () => extractResearchLinks(page), (links: string[]) => { value.links = unique(links.filter((link) => sameResearchOwnerUrl(link, value.finalUrl || sourceUrl))).slice(0, L1_EXTRACTION_LIMITS.links); }, () => value.links.length)) return finishPartial(value);
  if (!await run("FORMS", async () => { snapshot = await extractVisibleStructuralSnapshot(page); return snapshot.forms; }, (forms) => { value.forms = forms; value.truncated ||= Boolean(snapshot?.truncated); }, () => value.forms.length)) return finishPartial(value);
  if (!await run("INPUTS", async () => snapshot?.inputs ?? [], (inputs) => { value.inputs = inputs; value.placeholders = unique(inputs.map((item: any) => item.placeholder).filter(Boolean)); value.targets = inputTargets(value.inputs, snapshot?.buttonTargets ?? []); }, () => value.inputs.length)) return finishPartial(value);
  if (!await run("BUTTONS", async () => ({ buttons: snapshot?.buttons ?? [], targets: snapshot?.buttonTargets ?? [] }), (result) => { value.buttons = unique(result.buttons.filter(Boolean)); value.targets = inputTargets(value.inputs, result.targets); }, () => value.buttons.length)) return finishPartial(value);
  if (!await run("ACCESSIBILITY_LABELS", async () => ({ labels: snapshot?.labels ?? [], roles: snapshot?.roles ?? [] }), (data) => { value.labels = unique(data.labels.filter(Boolean)); value.roles = unique(data.roles.filter(Boolean)); }, () => value.labels.length + value.roles.length)) return finishPartial(value);
  if (!await run("ASSERTION_MARKER_CANDIDATES", async () => truncateVisibleText(unique([...value.buttons, ...value.labels, value.title].filter(Boolean)), L1_EXTRACTION_LIMITS.visibleTextBytes), (visible) => { value.truncated ||= visible.truncated; value.captcha = visible.values.filter((text: string) => CAPTCHA.test(text)); value.botWalls = visible.values.filter((text: string) => BOT_WALL.test(text)); value.assertions = visible.values.filter((text: string) => /dashboard|profile|logout|welcome|signed in/i.test(text)); }, () => value.captcha.length + value.botWalls.length + value.assertions.length)) return finishPartial(value);
  await run("FRAMEWORK_HINTS", async () => ({ hints: snapshot?.frameworkHints ?? [], hydration: snapshot?.hydration ?? false }), (data) => { value.frameworkHints = unique(data.hints.filter(Boolean)); value.hydration = Boolean(data.hydration); }, () => value.frameworkHints.length + Number(value.hydration));
  return finishPartial(value);
}

async function extractResearchLinks(page: Page) {
  const links = await page.locator("a[href]").evaluateAll((nodes, limit) => nodes.filter((node) => {
    if (!(node instanceof HTMLElement) || node.hidden || node.getAttribute("aria-hidden") === "true") return false;
    const style = node.ownerDocument.defaultView?.getComputedStyle(node); const rect = node.getBoundingClientRect();
    return Boolean(style && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
      && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0);
  }).slice(0, limit).map((node) => (node as HTMLAnchorElement).href || ""), L1_EXTRACTION_LIMITS.links);
  return links.map(sanitizedUrl).filter(Boolean);
}

/** A single reviewed structural extraction call. It is static code, caps the
 * node loop and never receives a selector or script from a model or site. */
export async function extractVisibleStructuralSnapshot(page: Page): Promise<StructuralSnapshot> {
  const raw = await page.locator("html").evaluateAll((nodes, limits) => {
    const doc = nodes[0]?.ownerDocument; if (!doc) return { forms: [], inputs: [], buttons: [], buttonTargets: [], links: [], labels: [], roles: [], frameworkHints: [], hydration: false, truncated: false };
    const formNodes = Array.from(doc.forms).slice(0, limits.forms);
    const out = { forms: formNodes.map((form, formIndex) => ({ formIndex, action: form.getAttribute("action") || "", method: form.getAttribute("method") || "get", fields: [] as any[], buttons: [] as string[] })), inputs: [] as any[], buttons: [] as string[], buttonTargets: [] as any[], links: [] as string[], labels: [] as string[], roles: [] as string[], frameworkHints: [] as string[], hydration: false, truncated: doc.forms.length > limits.forms }; const seen = new Set<Element>(); let visited = 0;
    const text = (node: Element) => (node.textContent || "").replace(/\s+/g, " ").trim().slice(0, 180);
    const visible = (node: Element) => {
      if (!(node instanceof HTMLElement) || node.hidden || node.getAttribute("aria-hidden") === "true") return false;
      const style = node.ownerDocument.defaultView?.getComputedStyle(node); const rect = node.getBoundingClientRect();
      return Boolean(style && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
        && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0);
    };
    const ownerIndex = (node: Element) => {
      const owned = "form" in node && (node as HTMLInputElement).form instanceof HTMLFormElement ? (node as HTMLInputElement).form : node.closest("form");
      return formNodes.indexOf(owned as HTMLFormElement);
    };
    const controlLabel = (node: Element & { labels?: NodeListOf<HTMLLabelElement> | null }) => [node.getAttribute("aria-label") || "", node.getAttribute("data-placeholder") || "", ...Array.from(node.labels ?? []).map((label) => text(label))].filter(Boolean).join(" ").slice(0, 180);
    const visit = (node: Element) => { if (seen.has(node) || visited >= limits.domNodes) { if (!seen.has(node)) out.truncated = true; return; } seen.add(node); visited += 1; const tag = node.tagName.toLowerCase();
      if (tag === "input") {
        const input = node as HTMLInputElement; const type = input.getAttribute("type") || "text"; const owner = ownerIndex(input);
        if (type.toLowerCase() === "hidden" || !visible(input)) return;
        const field = { tag: "input", type, name: input.getAttribute("name") || "", id: input.id || "", placeholder: input.getAttribute("placeholder") || "", label: controlLabel(input), autocomplete: input.getAttribute("autocomplete") || "", required: input.required, cssHint: input.getAttribute("name") ? `[name="${input.getAttribute("name")}"]` : input.id ? `#${input.id}` : "", formIndex: owner >= 0 ? owner : null };
        if (["submit", "button", "image"].includes(type.toLowerCase())) { const label = input.getAttribute("aria-label") || input.getAttribute("value") || ""; if (label && out.buttons.length < limits.controls) out.buttons.push(label); if (owner >= 0 && label) out.forms[owner]!.buttons.push(label); if (label && out.buttonTargets.length < limits.controls) out.buttonTargets.push({ kind: "button", targetType: "button", tag: "input", type: type.toLowerCase(), formIndex: owner >= 0 ? owner : null, visibleText: label, runtimeActivation: ["submit", "image"].includes(type.toLowerCase()) ? "NATIVE_SUBMIT" : input.hasAttribute("onclick") || typeof input.onclick === "function" ? "DOM_HANDLER" : "UNPROVEN" }); }
        else { if (out.inputs.length < limits.controls) out.inputs.push(field); if (owner >= 0 && out.forms[owner]!.fields.length < limits.controls) out.forms[owner]!.fields.push(field); }
      }
      else if (tag === "textarea" || tag === "select" || node instanceof HTMLElement && node.isContentEditable && (node.hasAttribute("contenteditable") || node.hasAttribute("data-placeholder") || node.hasAttribute("data-label"))) {
        if (!visible(node)) return;
        const control = node as Element & { labels?: NodeListOf<HTMLLabelElement> | null; name?: string; required?: boolean };
        const owner = ownerIndex(node); const type = node instanceof HTMLElement && node.isContentEditable ? "contenteditable" : tag;
        const name = node.getAttribute("name") || control.name || ""; const id = node.id || "";
        const field = { tag: type === "contenteditable" ? "div" : tag, type, name, id, placeholder: node.getAttribute("placeholder") || node.getAttribute("data-placeholder") || "", label: controlLabel(control), autocomplete: node.getAttribute("autocomplete") || "", required: Boolean(control.required), cssHint: name ? `[name="${name}"]` : id ? `#${id}` : "", formIndex: owner >= 0 ? owner : null };
        if (out.inputs.length < limits.controls) out.inputs.push(field); if (owner >= 0 && out.forms[owner]!.fields.length < limits.controls) out.forms[owner]!.fields.push(field);
      }
      else if ((tag === "button" || node.getAttribute("role") === "button") && visible(node)) { const label = text(node); if (out.buttons.length < limits.controls) out.buttons.push(label); const owner = ownerIndex(node); if (owner >= 0 && label) out.forms[owner]!.buttons.push(label); if (label && out.buttonTargets.length < limits.controls) { const type = tag === "button" ? ((node as HTMLButtonElement).type || "submit").toLowerCase() : "button"; out.buttonTargets.push({ kind: "button", targetType: "button", tag, type, formIndex: owner >= 0 ? owner : null, visibleText: label, runtimeActivation: tag === "button" && type === "submit" ? "NATIVE_SUBMIT" : node.hasAttribute("onclick") || typeof (node as HTMLElement).onclick === "function" ? "DOM_HANDLER" : "UNPROVEN" }); } }
      else if (tag === "a" && visible(node) && out.links.length < limits.links) out.links.push((node as HTMLAnchorElement).href || "");
      else if (tag === "label" && visible(node) && out.labels.length < limits.accessibilityNodes) out.labels.push(text(node));
      if (node.hasAttribute("role") && visible(node) && out.roles.length < limits.accessibilityNodes) out.roles.push(node.getAttribute("role") || "");
      if (tag === "meta" && node.getAttribute("name") === "generator") out.frameworkHints.push(node.getAttribute("content") || "");
      if (node.matches("[data-reactroot],#__next,[data-v-app]")) out.hydration = true;
    };
    for (const form of formNodes) for (const control of Array.from(form.elements).slice(0, limits.controls)) if (control instanceof Element) visit(control);
    for (const input of Array.from(doc.getElementsByTagName("input")).slice(0, limits.controls)) visit(input);
    for (const control of Array.from(doc.querySelectorAll("textarea,select,[contenteditable],[data-placeholder],[data-label]")).slice(0, limits.controls)) visit(control);
    for (const button of Array.from(doc.getElementsByTagName("button")).slice(0, limits.controls)) visit(button);
    for (const link of Array.from(doc.links).slice(0, limits.links)) visit(link);
    for (const label of Array.from(doc.getElementsByTagName("label")).slice(0, limits.accessibilityNodes)) visit(label);
    const generator = doc.querySelector("meta[name=generator]"); if (generator) visit(generator);
    out.hydration ||= Boolean(doc.getElementById("__next") || doc.documentElement.hasAttribute("data-reactroot") || doc.documentElement.hasAttribute("data-v-app"));
    return out;
  }, L1_EXTRACTION_LIMITS);
  const formIndex = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 ? Number(value) : null;
  const field = (item: StructuralField): StructuralField => ({ tag: safeTag(item.tag), type: safeInputType(item.type), name: sanitize(item.name), id: sanitize(item.id), placeholder: sanitize(item.placeholder), label: sanitize(item.label), autocomplete: sanitize(item.autocomplete), required: Boolean(item.required), cssHint: safeCssHint(item.cssHint), formIndex: formIndex(item.formIndex) });
  const buttonTarget = (item: StructuralButtonTarget): StructuralButtonTarget => ({ kind: "button", targetType: "button", tag: safeButtonTag(item.tag), type: safeButtonType(item.type), formIndex: formIndex(item.formIndex), visibleText: sanitize(item.visibleText), runtimeActivation: ["NATIVE_SUBMIT", "DOM_HANDLER"].includes(item.runtimeActivation) ? item.runtimeActivation : "UNPROVEN" });
  return { forms: raw.forms.map((item, index) => ({ formIndex: formIndex(item.formIndex) ?? index, action: sanitize(item.action), method: sanitize(item.method) || "get", fields: (item.fields ?? []).map(field), buttons: (item.buttons ?? []).map(sanitize).filter(Boolean) })), inputs: raw.inputs.map(field), buttons: raw.buttons.map(sanitize), buttonTargets: (raw.buttonTargets ?? []).map(buttonTarget).filter((item) => item.visibleText), links: raw.links.map(sanitizedUrl).filter(Boolean), labels: raw.labels.map(sanitize), roles: raw.roles.map(sanitize), frameworkHints: raw.frameworkHints.map(sanitize), hydration: raw.hydration, truncated: raw.truncated };
}
/**
 * Visible body copy of the rendered page, as text blocks, for the e-mail verification notice reader. One static,
 * reviewed in-page walk (no selector or script from a site or a model): text nodes under body in document order,
 * skipping the subtrees of form-control wording (label, button, select, datalist, option, optgroup, textarea, input,
 * and any element whose role is an ARIA form-control role, EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES), script, style,
 * noscript, template, svg, math, iframe, object, canvas, editable regions and aria-hidden content (head and title are
 * outside body; frame documents are never entered).
 *
 * "Visible" is exactly this, per text node's parent element: checkVisibility with visibility and opacity (so
 * display:none, the hidden attribute, closed details and dialogs, content-visibility:hidden, visibility:hidden or
 * collapse, and opacity 0, each on the element or an ancestor, hide it) and a non-empty box that is not entirely above
 * or left of the page (so font-size 0, empty boxes and off-screen positioning to the top or left hide it; text below
 * the fold or to the right still counts). Not detected, so still read as visible (P9R0-F4): text clipped by an
 * ancestor (an sr-only clip or clip-path, a zero-height overflow:hidden container), text moved out of its own box
 * (text-indent), transparent or background-coloured text, text covered by another element, and near-zero opacity.
 *
 * Blocks follow the static reader's rules (platform-email-verification-notice.ts), so both research paths read plain
 * markup alike: the text nodes of one block are joined by a space, as an inline tag is a space there, so words of
 * inline elements never fuse (P9R0-F2); a new block starts whenever the nearest block-level ancestor changes, and at
 * every <br>, block-level element, comment and skipped subtree, so words of two blocks never join. Bounded in nodes,
 * characters and blocks.
 *
 * The blocks stay in the page: this returns a handle, never their text (P9R0-F3).
 */
function visibleBodyTextBlocks(page: Page): Promise<JSHandle<string[]>> {
  return page.evaluateHandle((limits) => {
    const body = document.body; const doc = document; const view = doc.defaultView;
    if (!body || !view) return [] as string[];
    const excluded = ["label,button,select,datalist,option,optgroup,textarea,input,script,style,noscript,template,svg,math,iframe,object,canvas,[contenteditable]:not([contenteditable=false]),[aria-hidden=true]", ...limits.controlRoles.map((role) => `[role~="${role}" i]`)].join(",");
    const rendered = new Map<Element, boolean>(); const displays = new Map<Element, string>(); const blockOf = new Map<Element, Element>();
    const isRendered = (element: Element) => {
      const known = rendered.get(element); if (known !== undefined) return known;
      const check = (element as Element & { checkVisibility?: (options: Record<string, boolean>) => boolean }).checkVisibility;
      let value: boolean;
      if (typeof check === "function") value = check.call(element, { visibilityProperty: true, opacityProperty: true });
      else { const style = view.getComputedStyle(element); value = style.display !== "none" && style.visibility === "visible" && Number(style.opacity || "1") > 0; }
      if (value) { const rect = element.getBoundingClientRect(); value = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0; }
      rendered.set(element, value); return value;
    };
    const display = (element: Element) => { let value = displays.get(element); if (value === undefined) { value = view.getComputedStyle(element).display; displays.set(element, value); } return value; };
    const blockLevel = (element: Element) => { const value = display(element); return Boolean(value) && !value.startsWith("inline") && value !== "contents"; };
    const nearestBlock = (element: Element): Element => {
      const known = blockOf.get(element); if (known) return known;
      let current: Element | null = element; let found: Element = body;
      while (current && current !== body) { if (blockLevel(current)) { found = current; break; } current = current.parentElement; }
      blockOf.set(element, found); return found;
    };
    const blocks: string[] = []; let current = ""; let currentBlock: Element | null = null; let visited = 0; let characters = 0;
    const flush = () => { const value = current.replace(/\s+/g, " ").trim(); if (value && blocks.length < limits.blocks) blocks.push(value); current = ""; };
    // A skipped subtree is a block boundary, as the static reader replaces an excluded element by one.
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT, { acceptNode: (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE || !(node as Element).matches(excluded)) return NodeFilter.FILTER_ACCEPT;
      flush(); return NodeFilter.FILTER_REJECT;
    } });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > limits.nodes || characters > limits.characters || blocks.length >= limits.blocks) break;
      if (node.nodeType === Node.COMMENT_NODE) { flush(); continue; }
      if (node.nodeType === Node.ELEMENT_NODE) { const element = node as Element; if (element.tagName === "BR" || (blockLevel(element) && display(element) !== "none")) flush(); continue; }
      const parent = node.parentElement; const text = node.nodeValue ?? "";
      if (!parent || !text.trim() || !isRendered(parent)) continue;
      const block = nearestBlock(parent);
      if (block !== currentBlock) { flush(); currentBlock = block; }
      current += ` ${text}`; characters += text.length;
    }
    flush();
    return blocks;
  }, { ...L1_EMAIL_VERIFICATION_NOTICE_LIMITS, controlRoles: [...EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES] });
}

/** The visible body copy blocks as values, for tests of the walk only; observe() never brings them to Node. */
export async function extractVisibleBodyTextBlocks(page: Page): Promise<string[]> {
  const blocks = await visibleBodyTextBlocks(page);
  try { const raw: unknown = await blocks.jsonValue(); return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : []; }
  finally { await blocks.dispose().catch(() => undefined); }
}

/** The closed notice shapes the rendered page's visible body copy announces. The shared classifier itself
 * (emailVerificationNoticeShapesByRules, with its rules as data) runs inside the page on the blocks' handle, so only
 * the shapes cross to Node, and so into the observer's Playwright trace, never the page text (P9R0-F3). Never throws,
 * never closes the page: a failure or an exhausted budget yields no notice, which can only withhold a declaration. */
export async function observeEmailVerificationNoticeShapes(page: Page, timeoutMs: number): Promise<VNextEmailVerificationShape[]> {
  try { return closedEmailVerificationNoticeShapes(await bounded("email_verification_notice", Math.max(1, timeoutMs), () => visibleBodyNoticeShapes(page), page, undefined, false)); }
  catch { return []; }
}
async function visibleBodyNoticeShapes(page: Page): Promise<unknown> {
  const blocks = await visibleBodyTextBlocks(page);
  try { return await blocks.evaluate(emailVerificationNoticeShapesByRules, EMAIL_VERIFICATION_NOTICE_RULES); }
  finally { await blocks.dispose().catch(() => undefined); }
}
function inputTargets(inputs: ObservationPage["inputs"], buttons: StructuralButtonTarget[]) { return [...inputs.filter((input) => input.name || input.id || input.placeholder || input.label || ["url", "textarea", "select", "contenteditable"].includes(input.type)).map((input) => ({ kind: "input", targetType: "field", ...input })), ...buttons].slice(0, L1_EXTRACTION_LIMITS.evidence); }
function checkpoint(stage: ExtractionStage, status: ExtractionCheckpoint["status"], started: number, durationMs: number, extractedCount: number, truncated: boolean, timeout: boolean, sanitizedFailure?: string): ExtractionCheckpoint { const completedAt = new Date(); return { stage, status, startedAt: new Date(started), completedAt, durationMs, extractedCount, truncated, timeout, sanitizedFailure, evidenceHash: stableHash({ stage, status, extractedCount, truncated }) }; }
function finishPartial(value: ObservationPage) { value.partialEvidenceAvailable = value.forms.length > 0 || value.inputs.length > 0 || value.buttons.length > 0 || value.links.length > 0 || Boolean(value.title); if (value.extractionDisposition === "completed" && value.timedOutStage) value.extractionDisposition = "partial_timeout"; return value; }
function truncateVisibleText(values: string[], maxBytes: number) { const kept: string[] = []; let used = 0; let truncated = false; for (const value of values) { const bytes = Buffer.byteLength(value, "utf8"); if (used + bytes > maxBytes) { truncated = true; break; } kept.push(value); used += bytes; } return { values: kept, truncated }; }
function aggregatePages(pages: ObservationPage[]) { const all = <T>(get: (page: ObservationPage) => T[]) => unique(pages.flatMap(get)); const entrypoints: Record<string, string[]> = {}; for (const page of pages) { const pageUrl = sanitizedUrl(page.finalUrl || page.sourceUrl); const source = `${pageUrl} ${page.buttons.join(" ")} ${page.links.join(" ")}`; if (/login|sign in/i.test(source)) entrypoints.login = [...new Set([...(entrypoints.login ?? []), pageUrl])]; if (/register|sign up/i.test(source)) entrypoints.register = [...new Set([...(entrypoints.register ?? []), pageUrl])]; if (/profile|account/i.test(source)) entrypoints.profile = [...new Set([...(entrypoints.profile ?? []), pageUrl])]; if (/submit|publish|create|add listing/i.test(source)) entrypoints.placement = [...new Set([...(entrypoints.placement ?? []), pageUrl])]; if (/public|member|directory|listing/i.test(source)) entrypoints.public = [...new Set([...(entrypoints.public ?? []), pageUrl])]; }
  return { entrypoints, forms: pages.flatMap((page) => page.forms).slice(0, 20), inputs: pages.flatMap((page) => page.inputs).slice(0, 50), buttons: all((page) => page.buttons), labels: all((page) => page.labels), roles: all((page) => page.roles), placeholders: all((page) => page.placeholders), targets: pages.flatMap((page) => page.targets).slice(0, 50), captcha: all((page) => page.captcha), botWalls: all((page) => page.botWalls), assertions: all((page) => page.assertions), frameworkHints: all((page) => page.frameworkHints), hydration: pages.some((page) => page.hydration) };
}
function typedEvidence(aggregate: ReturnType<typeof aggregatePages>, domain: string, pageUrl = "") { const evidence: Array<{ type: string; value: string; evidenceHash: string }> = []; const add = (type: string, value: string, ordinal: number) => { if (evidence.length < L1_EXTRACTION_LIMITS.evidence) evidence.push({ type, value, evidenceHash: stableHash({ domain, pageUrl, type, ordinal, value }) }); }; Object.values(aggregate.entrypoints).flat().forEach((value, ordinal) => add("ENTRYPOINT", value, ordinal)); aggregate.targets.forEach((target, ordinal) => add(target.kind === "button" ? "ACTION_TARGET" : target.formIndex === null ? "CONTROL_TARGET" : "FORM_TARGET", JSON.stringify({ ...target, evidencePageUrl: pageUrl, evidenceOrdinal: ordinal }), ordinal)); aggregate.labels.forEach((value, ordinal) => add("LABEL", value, ordinal)); aggregate.assertions.forEach((value, ordinal) => add("ASSERTION_CANDIDATE", value, ordinal)); aggregate.captcha.forEach((value, ordinal) => add("CAPTCHA_MARKER", value, ordinal)); aggregate.botWalls.forEach((value, ordinal) => add("HUMAN_GATE", value, ordinal)); aggregate.frameworkHints.forEach((value, ordinal) => add("FRAMEWORK_HINT", value, ordinal)); return evidence; }
/** The page's typed evidence: the structural items exactly as before, then one EMAIL_VERIFICATION_NOTICE item per
 * announced shape (value = the shape) within the same evidence cap. A page without a notice gets byte-identical
 * evidence, hence the same evidenceHash, the same observation contentHash and the same package. */
function pageTypedEvidence(page: ObservationPage, domain: string) {
  const pageUrl = sanitizedUrl(page.finalUrl || page.sourceUrl);
  const evidence = typedEvidence(aggregatePages([page]), domain, pageUrl);
  for (const [ordinal, shape] of (page.emailVerificationNotices ?? []).entries()) {
    if (evidence.length < L1_EXTRACTION_LIMITS.evidence) evidence.push({ type: EMAIL_VERIFICATION_NOTICE_FACT_KIND, value: shape, evidenceHash: stableHash({ domain, pageUrl, type: EMAIL_VERIFICATION_NOTICE_FACT_KIND, ordinal, value: shape }) });
  }
  return evidence;
}
/** AI eligibility keeps counting structural evidence only, so a notice never changes it. */
function structuralEvidence(evidence: Array<{ type: string }>) { return evidence.filter((item) => item.type !== EMAIL_VERIFICATION_NOTICE_FACT_KIND); }
function usefulObservation(aggregate: ReturnType<typeof aggregatePages>) { return Boolean(Object.keys(aggregate.entrypoints).length && aggregate.forms.length || aggregate.targets.length >= 3 || aggregate.assertions.length || aggregate.frameworkHints.length); }
function aiEligibleObservation(aggregate: ReturnType<typeof aggregatePages>, evidence: Array<{ type: string }>, blocked?: string) { return !blocked && !aggregate.captcha.length && !aggregate.botWalls.length && Object.keys(aggregate.entrypoints).length > 0 && aggregate.forms.length > 0 && aggregate.targets.length > 0 && evidence.length >= 3; }
export function zeroCounters(): AnonymousBrowserCounters { return { browserContextsCreated: 0, initialCookieCount: 0, finalCookieCount: 0, finalCookieReadFailures: 0, getRequests: 0, fillCalls: 0, typeCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0, blockedStateChangingRequests: 0, nonReadRequests: 0, blockedNonReadRequests: 0, externalRequests: 0, blockedRequests: 0, secretStoreReads: 0, accountReads: 0, mailboxCalls: 0, proxyCalls: 0, captchaCalls: 0 }; }
async function captureFinalCookies(context: BrowserContext, counters: AnonymousBrowserCounters, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const cookies = await Promise.race([context.cookies(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("browser_cookie_snapshot_timeout")), Math.max(1, timeoutMs)); })]);
    if (!Array.isArray(cookies)) throw new Error("browser_cookie_snapshot_invalid"); counters.finalCookieCount = cookies.length; return true;
  } catch { counters.finalCookieReadFailures += 1; return false; }
  finally { if (timer) clearTimeout(timer); }
}
async function blockNonReadRoute(route: Route, method: string, counters: AnonymousBrowserCounters) {
  const stateChanging = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
  if (stateChanging) counters.stateChangingRequests += 1; else counters.nonReadRequests += 1;
  await route.abort("blockedbyclient");
  if (stateChanging) counters.blockedStateChangingRequests += 1; else counters.blockedNonReadRequests += 1;
  counters.blockedRequests += 1;
}
function canonicalOrigin(raw: string, domain: string) { try { const url = new URL(raw); const protocol = url.protocol === "http:" ? "http:" : "https:"; return canonicalResearchHost(url.hostname) === canonicalResearchHost(domain) && isStandardResearchPort(url) ? `${protocol}//${url.host}` : `${protocol}//${domain}`; } catch { return `https://${domain}`; } }
function browserExecutionOrigin(raw: string, domain: string, sourceUrls: unknown[] = []) { const fallback = canonicalOrigin(raw, domain); const fallbackProtocol = new URL(fallback).protocol; for (const candidate of sourceUrls) { if (typeof candidate !== "string") continue; try { const url = new URL(candidate); if (["http:", "https:"].includes(url.protocol) && researchProtocolAllowed(fallbackProtocol, url.protocol) && !url.username && !url.password && isStandardResearchPort(url) && canonicalResearchHost(url.hostname) === canonicalResearchHost(domain)) return url.origin; } catch { continue; } } return fallback; }
function canonicalResearchHost(value: string) { return value.toLowerCase().replace(/^www\./u, ""); }
function isStandardResearchPort(url: URL) { return !url.port || url.protocol === "http:" && url.port === "80" || url.protocol === "https:" && url.port === "443"; }
function researchProtocolAllowed(sourceProtocol: string, targetProtocol: string) { return targetProtocol === sourceProtocol || sourceProtocol === "http:" && targetProtocol === "https:"; }
function sameOrigin(raw: string, origin: string) { try { const url = new URL(raw); return !url.username && !url.password && ["http:", "https:"].includes(url.protocol) && url.origin === origin; } catch { return false; } }
function sameResearchOwnerUrl(raw: string, base: string) { try { const url = new URL(raw, base); const origin = new URL(base); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && sameSiteOwnerHost(url.hostname, origin.hostname); } catch { return false; } }
async function boundedLookup<T>(work: () => Promise<T>, timeoutMs: number) { let timer: NodeJS.Timeout | undefined; try { return await Promise.race([work(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("dns_lookup_timeout")), timeoutMs); })]); } finally { if (timer) clearTimeout(timer); } }
function selectPinnedBrowserAddress(addresses: Array<{ address: string; family: number }>) {
  const selected = addresses.find((entry) => entry.family === 4 && isPublicDiscoveryIpAddress(entry.address))
    ?? addresses.find((entry) => entry.family === 6 && isPublicDiscoveryIpAddress(entry.address));
  if (!selected) throw new BrowserSecurityError("browser_dns_not_public");
  return selected.family === 6 ? `[${selected.address}]` : selected.address;
}
function browserHostResolverRule(host: string, address: string) {
  if (!/^[a-z0-9.-]+$/u.test(host) || !/^\[?[a-f0-9:.]+\]?$/iu.test(address)) throw new BrowserSecurityError("browser_dns_pin_invalid");
  return `--host-resolver-rules=MAP ${host} ${address},EXCLUDE localhost`;
}
function researchSourceAllowed(originRaw: string, targetRaw: string) { try { return sameOrigin(new URL(targetRaw, originRaw).toString(), new URL(originRaw).origin); } catch { return false; } }
export function classifyResearchRedirect(sourceRaw: string, targetRaw: string, hop: number): ResearchRedirectClassification {
  try {
    const source = new URL(sourceRaw); const target = new URL(targetRaw, source);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return "UNRELATED_EXTERNAL";
    if (sameSiteOwnerHost(source.hostname, target.hostname)) return "SAME_SITE";
    if (providerHost(target.hostname, PAYMENT_HOSTS)) return "PAYMENT_PROVIDER";
    if (providerHost(target.hostname, THIRD_PARTY_AUTH_HOSTS)) return "THIRD_PARTY_AUTH";
    if (hop <= 2 && target.protocol === "https:" && !target.port && relatedBrandHost(source.hostname, target.hostname)) return "RELATED_FIRST_PARTY_CANDIDATE";
    return "UNRELATED_EXTERNAL";
  } catch { return "UNRELATED_EXTERNAL"; }
}
const THIRD_PARTY_AUTH_HOSTS = ["accounts.google.com", "appleid.apple.com", "facebook.com", "linkedin.com", "login.microsoftonline.com", "okta.com", "auth0.com"];
const PAYMENT_HOSTS = ["stripe.com", "paypal.com", "braintreepayments.com", "adyen.com", "checkout.com"];
function providerHost(host: string, providers: string[]) { const normalized = host.toLowerCase().replace(/^www\./u, ""); return providers.some((provider) => normalized === provider || normalized.endsWith(`.${provider}`)); }
function relatedBrandHost(left: string, right: string) { const leftBrand = brandToken(left); const rightBrand = brandToken(right); return leftBrand.length >= 4 && leftBrand === rightBrand; }
function brandToken(host: string) { return host.toLowerCase().replace(/^www\./u, "").split(".").slice(0, -1).join("").replace(/(?:auth|account|accounts|login|signin|secure|app)/gu, "").replace(/[^a-z0-9]/gu, ""); }
function sanitizedUrl(raw: string | null | undefined) { try { const url = new URL(raw ?? ""); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return ""; url.search = ""; url.hash = ""; return url.toString().slice(0, 512); } catch { return ""; } }
function safeInputType(raw: string | null | undefined) { const value = String(raw ?? "").toLowerCase(); return ["text", "email", "password", "tel", "url", "checkbox", "radio", "textarea", "select", "contenteditable"].includes(value) ? value : "text"; }
function safeTag(raw: string | null | undefined) { const value = String(raw ?? "").toLowerCase(); return ["input", "textarea", "select", "div"].includes(value) ? value : "input"; }
function safeButtonTag(raw: string | null | undefined) { const value = String(raw ?? "").toLowerCase(); return ["button", "input"].includes(value) ? value : "button"; }
function safeButtonType(raw: string | null | undefined) { const value = String(raw ?? "").toLowerCase(); return ["submit", "button", "image"].includes(value) ? value : "button"; }
function safeCssHint(raw: string | null | undefined) { const value = String(raw ?? ""); return /^(?:#[A-Za-z0-9_.:[\]-]{1,120}|\[name="[A-Za-z0-9_.:[\]-]{1,120}"\])$/u.test(value) ? value : ""; }
function sameResearchEndpoint(left: string, right: string) { try { const actual = new URL(left); const expected = new URL(right); return actual.origin === expected.origin && actual.pathname === expected.pathname; } catch { return false; } }
function emptyRegistrationRevalidation(entrypoint: string | null): RegistrationRevalidationTelemetry { return { attempted: false, entrypoint, observations: 0, semanticFormCandidates: [], fieldSetEvolution: [], selectedOwningForm: null, completionReason: "NOT_REQUESTED", failureReason: null, subreason: null, snapshotFailureClass: "NONE", staleReplacedClipAount: 0, snapshots: [] }; }
function structuralFieldRole(field: StructuralField): string {
  const type = field.type.toLowerCase(); const autocomplete = field.autocomplete.toLowerCase();
  const semantic = [field.name, field.id, field.placeholder, field.label, field.autocomplete].join(" ").toLowerCase().replace(/[^a-z0-9]+/gu, " ");
  if (type === "email" || /(?:^|\s)email(?:\s|$)/u.test(autocomplete) || /(?:^|\s)e?mail(?:\s|$)/u.test(semantic)) return "EMAIL";
  if (/(?:^|\s)(?:username|user name|handle)(?:\s|$)/u.test(`${autocomplete} ${semantic}`)) return "USERNAME";
  if (type === "password" && /(?:confirm|confirmation|repeat|again)/u.test(semantic)) return "PASSWORD_CONFIRMATION";
  if (type === "password") return "PASSWORD";
  if (type === "tel" || /(?:^|\s)(?:phone|mobile|telephone|tel)(?:\s|$)/u.test(semantic)) return "PHONE";
  if (type === "text" && /(?:^|\s)(?:search|query)(?:\s|$)/u.test(semantic)) return "SEARCH";
  return "UNKNOWN";
}
function structuralFormRoles(form: StructuralForm) {
  const roles = form.fields.map(structuralFieldRole);
  const passwords = roles.flatMap((role, index) => role === "PASSWORD" ? [index] : []);
  if (passwords.length === 2 && !roles.includes("PASSWORD_CONFIRMATION")) roles[passwords[1]!] = "PASSWORD_CONFIRMATION";
  return roles;
}
function browserRegistrationFormScore(page: ObservationPage, form: StructuralForm) {
  const roles = new Set(structuralFormRoles(form)); const action = `${page.finalUrl} ${form.action}`.toLowerCase();
  if (roles.has("SEARCH") || form.method.toUpperCase() === "GET" && !roles.has("PASSWORD")) return 0;
  let score = form.method.toUpperCase() === "POST" ? 4 : 0;
  if (form.buttons.length) score += 4;
  if (roles.has("EMAIL")) score += 3;
  if (roles.has("USERNAME")) score += 2;
  if (roles.has("PASSWORD")) score += 3;
  if (roles.has("PASSWORD_CONFIRMATION")) score += 4;
  if (/register|sign.?up|create.?account|join/iu.test(action)) score += 2;
  if (/login|sign.?in/iu.test(form.action) && !roles.has("PASSWORD_CONFIRMATION")) score -= 6;
  return Math.max(0, score);
}
function selectedBrowserRegistrationForm(page: ObservationPage) {
  const ranked = (page.forms as StructuralForm[]).map((form, index) => ({ form, index, score: browserRegistrationFormScore(page, form), roles: [...new Set(structuralFormRoles(form))].filter((role) => role !== "UNKNOWN").sort() }))
    .filter((item) => item.score > 0).sort((left, right) => right.score - left.score || stableHash(left.form).localeCompare(stableHash(right.form)) || left.index - right.index);
  const ownershipAmbiguous = Boolean(ranked[0] && ranked[1]?.score === ranked[0].score);
  return { selected: !ranked[0] || ownershipAmbiguous ? null : ranked[0], candidates: ranked, ownershipAmbiguous };
}
function browserFormSemanticType(page: ObservationPage, form: StructuralForm) {
  const roles = new Set(structuralFormRoles(form)); const action = `${page.finalUrl} ${form.action}`;
  if (roles.has("SEARCH") || form.method.toUpperCase() === "GET" && !roles.has("PASSWORD")) return "UNKNOWN";
  if (/login|sign.?in/iu.test(form.action) && roles.has("PASSWORD") && !roles.has("PASSWORD_CONFIRMATION")) return "LOGIN";
  if (/register|sign.?up|create.?account|join/iu.test(form.action) && roles.has("PASSWORD")) return "REGISTER";
  if (roles.has("PASSWORD_CONFIRMATION") || /register|sign.?up|create.?account|join/iu.test(action) && roles.has("PASSWORD")) return "REGISTER";
  if (/login|sign.?in/iu.test(page.finalUrl) && roles.has("PASSWORD")) return "LOGIN";
  return "UNKNOWN";
}
function registrationSnapshot(page: ObservationPage, revalidation: NonNullable<BrowserObservationInput["registrationRevalidation"]>) {
  const ranked = selectedBrowserRegistrationForm(page); const candidates = ranked.candidates;
  const formEvidence = (item: typeof candidates[number]): RegistrationSettlementFormEvidence => ({
    fingerprint: currentRegistrationSurface(page, item, revalidation.entrypoint, revalidation.qualifiedSurface?.observationMethod ?? "COMPOSITE_READONLY").fingerprint,
    methodClass: item.form.method.toUpperCase() === "POST" ? "POST" : item.form.method.toUpperCase() === "GET" ? "GET" : "OTHER",
    actionClass: registrationActionClass(page, item.form),
    roles: item.roles.slice(0, 8),
    rolePresence: rolePresence(item.roles),
    ownedSubmitPresent: item.form.buttons.length > 0
  });
  const evidence = candidates.map((item) => ({ item, evidence: formEvidence(item) }));
  const matches = revalidation.qualifiedSurface ? evidence.filter(({ evidence: value }) => value.fingerprint === revalidation.qualifiedSurface!.fingerprint) : [];
  const ownershipAmbiguous = revalidation.qualifiedSurface ? matches.length > 1 : ranked.ownershipAmbiguous;
  const selected = revalidation.qualifiedSurface ? !ownershipAmbiguous ? matches[0]?.item ?? null : null : ranked.selected;
  const roles = selected?.roles ?? [];
  const required = [...new Set(revalidation.requiredSemanticFields.filter((field) => /^[A-Z][A-Z0-9_]{1,63}$/u.test(field)))];
  const missing = required.filter((field) => !roles.includes(field));
  const complete = Boolean(selected && selected.form.method.toUpperCase() === "POST" && selected.form.buttons.length && missing.length === 0);
  const candidateForms = evidence.slice(0, 4).map((item) => item.evidence); const selectedForm = selected ? formEvidence(selected) : null;
  const currentChallengeState = page.captcha.length ? "CAPTCHA" as const : page.botWalls.length ? "BOT_WALL" as const : "NONE" as const;
  const registrationContextConfidence = selectedForm?.methodClass === "POST" && selectedForm.actionClass === "REGISTRATION" ? "HIGH" as const : selectedForm && selectedForm.roles.includes("PASSWORD_CONFIRMATION") ? "MEDIUM" as const : "LOW" as const;
  return { selected, candidates: candidates.length, roles, missing, complete, qualifiedSurfaceChanged: Boolean(revalidation.qualifiedSurface && !matches.length), signature: stableHash({ forms: page.forms, url: page.finalUrl }), selectedIdentity: selectedForm?.fingerprint ?? candidateForms[0]?.fingerprint ?? null, telemetry: { candidateForms, selectedForm, ownershipAmbiguous, currentChallengeState, registrationContextConfidence } satisfies RegistrationSettlementSnapshot };
}
function currentRegistrationSurface(page: ObservationPage, item: ReturnType<typeof selectedBrowserRegistrationForm>["candidates"][number], entrypoint: string, observationMethod: RegistrationSurfaceLineage["observationMethod"]) { const actionClass = registrationActionClass(page, item.form); const contextConfidence = item.form.method.toUpperCase() === "POST" && actionClass === "REGISTRATION" ? "HIGH" as const : item.roles.includes("PASSWORD_CONFIRMATION") ? "MEDIUM" as const : "LOW" as const; try { return buildRegistrationSurfaceLineage({ domain: new URL(entrypoint).hostname, entrypoint, flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: item.form.method.toUpperCase() === "POST" ? "POST" : item.form.method.toUpperCase() === "GET" ? "GET" : "OTHER", actionClass, actionUrl: item.form.action || page.finalUrl || entrypoint, semanticFields: item.roles, ownedSubmitPresent: item.form.buttons.length > 0, contextConfidence, observationMethod }); } catch { return { fingerprint: stableHash({ methodClass: item.form.method.toUpperCase(), actionClass, actionPath: item.form.action, semanticFields: item.roles, ownedSubmitPresent: item.form.buttons.length > 0 }).slice(0, 24) }; } }
function rolePresence(roles: string[]) { const values = new Set(roles); return { EMAIL: values.has("EMAIL"), USERNAME: values.has("USERNAME"), PASSWORD: values.has("PASSWORD"), PASSWORD_CONFIRMATION: values.has("PASSWORD_CONFIRMATION") }; }
function registrationActionClass(page: ObservationPage, form: StructuralForm): RegistrationSettlementFormEvidence["actionClass"] { const action = form.action.toLowerCase(); const context = `${page.finalUrl} ${form.action}`.toLowerCase(); if (/register|sign.?up|create.?account|join/u.test(context)) return "REGISTRATION"; if (/login|sign.?in/u.test(action)) return "LOGIN"; return !action || action === page.finalUrl.toLowerCase() ? "CURRENT_PAGE" : "OTHER"; }
function registrationSettlementSubreason(snapshot: ReturnType<typeof registrationSnapshot>, completionReason: RegistrationRevalidationTelemetry["completionReason"], replaced: number): RegistrationSettlementSubreason {
  if (snapshot.telemetry.currentChallengeState !== "NONE") return "CURRENT_CHALLENGE";
  if (snapshot.qualifiedSurfaceChanged) return "QUALIFIED_REGISTRATION_SURFACE_CHANGED";
  if (!snapshot.candidates) return "NO_REGISTRATION_FORM";
  if (snapshot.telemetry.ownershipAmbiguous) return "REGISTRATION_FORM_OWNERSHIP_AMBIGUOUS";
  if (!snapshot.telemetry.selectedForm) return "NO_REGISTRATION_FORM";
  const missing = snapshot.missing[0]; if (missing === "EMAIL" || missing === "USERNAME" || missing === "PASSWORD" || missing === "PASSWORD_CONFIRMATION") return `MISSING_${missing}`;
  if (!snapshot.telemetry.selectedForm.ownedSubmitPresent) return "MISSING_OWNED_SUBMIT";
  if (snapshot.telemetry.selectedForm.methodClass !== "POST") return "REGISTRATION_FORM_NOT_POST";
  if (replaced > 0) return "FORM_REPLACED_DURING_SETTLEMENT";
  return completionReason === "SETTLEMENT_BUDGET_EXPIRED" ? "SETTLEMENT_BUDGET_EXPIRED" : "NO_REGISTRATION_FORM";
}
async function waitForCurrentRegistrationSemantics(page: Page, deadline: number) {
  const timeout = Math.min(400, Math.max(1, deadline - Date.now()));
  const semantic = page.locator("form input[type=email],form input[autocomplete=email],form input[name*=mail i],form input[id*=mail i]").first() as any;
  await bounded("registration_semantic_settlement", timeout, async () => {
    const waits: Promise<unknown>[] = [page.waitForLoadState("networkidle", { timeout }).catch(() => undefined)];
    if (typeof semantic.waitFor === "function") waits.push(semantic.waitFor({ state: "attached", timeout }).catch(() => undefined));
    await Promise.all(waits);
  }, page, undefined, false).catch(() => undefined);
}
async function inspectCurrentRegistrationSemantics(page: Page, sourceUrl: string, status: number | null, deadline: number) {
  const timeout = Math.min(L1_PAGE_BUDGETS.extractionMs, Math.max(1, deadline - Date.now()));
  const snapshot = await bounded("registration_form_snapshot", timeout, () => extractVisibleStructuralSnapshot(page), page, undefined, false);
  const observed = emptyPage(sourceUrl, page.url(), status); observed.forms = snapshot.forms; observed.inputs = snapshot.inputs; observed.buttons = snapshot.buttons; observed.labels = snapshot.labels; observed.roles = snapshot.roles; observed.placeholders = unique(snapshot.inputs.map((field) => field.placeholder).filter(Boolean)); observed.targets = inputTargets(observed.inputs, observed.buttons); observed.frameworkHints = snapshot.frameworkHints; observed.hydration = snapshot.hydration; observed.truncated = snapshot.truncated; observed.completedStages = ["FORMS", "INPUTS", "BUTTONS", "ACCESSIBILITY_LABELS"];
  const visible = unique([...observed.buttons, ...observed.labels]); observed.captcha = visible.filter((value) => CAPTCHA.test(value)); observed.botWalls = visible.filter((value) => BOT_WALL.test(value)); observed.partialEvidenceAvailable = Boolean(observed.forms.length || observed.inputs.length || observed.buttons.length); return observed;
}
async function settleRegistrationSemantics(page: Page, initial: ObservationPage, sourceUrl: string, status: number | null, deadline: number, revalidation: NonNullable<BrowserObservationInput["registrationRevalidation"]>) {
  let observed = initial; let previousSignature = ""; let previousSelectedIdentity: string | null = null;
  const telemetry = emptyRegistrationRevalidation(sanitizedUrl(initial.finalUrl || sourceUrl)); telemetry.attempted = true;
  for (let index = 0; index < 3; index += 1) {
    if (index > 0 || !observed.forms.length) try { observed = await inspectCurrentRegistrationSemantics(page, sourceUrl, status, deadline); } catch (error) { telemetry.completionReason = "SETTLEMENT_BUDGET_EXPIRED"; telemetry.subreason = "SETTLEMENT_BUDGET_EXPIRED"; telemetry.failureReason = telemetry.subreason; telemetry.snapshotFailureClass = classifyBrowserError(error) === "page_timeout" ? "TIMEOUT" : "RUNTIME_ERROR"; return { observed, telemetry }; }
    const snapshot = registrationSnapshot(observed, revalidation);
    telemetry.observations += 1; telemetry.semanticFormCandidates.push(snapshot.candidates); telemetry.fieldSetEvolution.push(snapshot.roles);
    telemetry.snapshots.push(snapshot.telemetry); telemetry.selectedOwningForm = snapshot.selectedIdentity;
    if (previousSelectedIdentity && snapshot.selectedIdentity && previousSelectedIdentity !== snapshot.selectedIdentity) telemetry.staleReplacedClipAount += 1; previousSelectedIdentity = snapshot.selectedIdentity;
    if (snapshot.telemetry.currentChallengeState !== "NONE") { telemetry.completionReason = "CURRENT_CHALLENGE"; telemetry.subreason = "CURRENT_CHALLENGE"; telemetry.failureReason = telemetry.subreason; return { observed, telemetry }; }
    if (snapshot.complete) { telemetry.completionReason = "COMPLETE_CURRENT_FORM"; return { observed, telemetry }; }
    if (previousSignature && previousSignature === snapshot.signature) { telemetry.completionReason = "STABLE_INCOMPLETE"; telemetry.subreason = registrationSettlementSubreason(snapshot, telemetry.completionReason, telemetry.staleReplacedClipAount); telemetry.failureReason = telemetry.subreason; return { observed, telemetry }; }
    previousSignature = snapshot.signature;
    if (index === 2 || Date.now() + L1_PAGE_BUDGETS.extractionMs >= deadline) break;
    await waitForCurrentRegistrationSemantics(page, deadline);
  }
  const final = registrationSnapshot(observed, revalidation);
  telemetry.completionReason = "SETTLEMENT_BUDGET_EXPIRED"; telemetry.subreason = registrationSettlementSubreason(final, telemetry.completionReason, telemetry.staleReplacedClipAount); telemetry.failureReason = telemetry.subreason;
  return { observed, telemetry };
}
function browserResearchResult(origin: string, pages: ObservationPage[], redirectChain: BrowserResearchResult["redirectChain"], blockedReason: string | null, failedStage: string | null, counters: AnonymousBrowserCounters, durationMs: number, registrationRevalidation = emptyRegistrationRevalidation(null)): BrowserResearchResult {
  const aggregate = aggregatePages(pages);
  const observedEntrypoints = renderedResearchEntrypoints(pages);
  const forms = pages.flatMap((page) => page.forms.map((form) => ({
    semanticType: browserFormSemanticType(page, form),
    pageUrl: sanitizedUrl(page.finalUrl || page.sourceUrl),
    action: sanitizedUrl(form.action ? new URL(form.action, page.finalUrl || page.sourceUrl).toString() : page.finalUrl || page.sourceUrl),
    method: String(form.method ?? "get").toUpperCase(),
    fields: form.fields,
    buttons: form.buttons
  }))).slice(0, L1_EXTRACTION_LIMITS.forms);
  const placementSurfaces = unique(pages.flatMap((page) => page.links).filter((link) => /profile|settings|account|member|directory|listing|publish|submit|create/i.test(link))).map((href) => ({ href })).slice(0, L1_EXTRACTION_LIMITS.links);
  return {
    httpStatus: pages.find((page) => page.status !== null)?.status ?? null,
    pagesSucceeded: pages.length,
    blockedReason,
    partialEvidence: pages.some((page) => page.partialEvidenceAvailable),
    partialEvidencePages: pages.filter((page) => page.partialEvidenceAvailable).length,
    failedStage,
    policyUncertain: redirectChain.some((item) => item.classification === "RELATED_FIRST_PARTY_CANDIDATE"),
    observedEntrypoints,
    pageSummaries: pages.map((page) => ({ pageUrl: sanitizedUrl(page.finalUrl || page.sourceUrl), title: page.title, labels: page.labels, buttons: page.buttons, forms: forms.filter((form) => form.pageUrl === sanitizedUrl(page.finalUrl || page.sourceUrl)) })).slice(0, MAX_PAGES),
    forms,
    labels: aggregate.labels,
    buttons: aggregate.buttons,
    captchaMarkers: aggregate.captcha,
    placementSurfaces,
    sourceUrl: origin,
    finalUrl: pages.at(-1) ? sanitizedUrl(pages.at(-1)!.finalUrl) : null,
    visitedUrls: pages.map((page) => sanitizedUrl(page.finalUrl || page.sourceUrl)).filter(Boolean),
    durationMs,
    redirectChain,
    registrationRevalidation,
    counters
  };
}
function renderedResearchEntrypoints(pages: ObservationPage[]) {
  const result: Record<string, string[]> = {}; const add = (kind: string, value: string) => { const url = sanitizedUrl(value); if (url) result[kind] = [...new Set([...(result[kind] ?? []), url])]; };
  for (const page of pages) {
    const pageUrl = sanitizedUrl(page.finalUrl || page.sourceUrl); const rendered = `${page.title} ${page.buttons.join(" ")} ${page.labels.join(" ")}`;
    if (page.forms.length && /register|sign.?up|create account|join/i.test(`${pageUrl} ${rendered}`)) add("register", pageUrl);
    if (page.forms.length && /login|log in|sign.?in/i.test(`${pageUrl} ${rendered}`)) add("login", pageUrl);
    for (const link of page.links) {
      if (/register|sign.?up|create.?account|join/i.test(link)) add("register", link);
      if (/login|log.?in|sign.?in/i.test(link)) add("login", link);
      if (/profile|settings|account/i.test(link)) add("profile", link);
      if (/publish|submit|create|add.?listing/i.test(link)) add("placement", link);
      if (/public|member|directory|listing/i.test(link)) add("public", link);
    }
  }
  return result;
}
function researchUsefulObservation(pages: ObservationPage[], aggregate: ReturnType<typeof aggregatePages>) { return Boolean(Object.keys(renderedResearchEntrypoints(pages)).length || aggregate.forms.length || aggregate.targets.length || aggregate.assertions.length || aggregate.frameworkHints.length); }
function sanitize(value: string | null | undefined) { if (!value || SENSITIVE_STRUCTURE.test(value)) return ""; return value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[EMAIL_ADDRESS]").replace(/\s+/g, " ").trim().slice(0, 180); }
function unique<T>(items: T[]) { return [...new Set(items.filter(Boolean))]; }
function stableHash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function browserCost(config: ConfigService, seconds: number) { return Number(config.get<string>("ADAPTER_FACTORY_BROWSER_SECOND_COST_USD", "0.0001")) * seconds; }
class BrowserSecurityError extends Error {}
class BrowserBudgetError extends Error {}
class BrowserPreflightError extends Error {}
function classifyBrowserError(error: unknown) { if (error instanceof BrowserSecurityError) return "blocked_security"; if (error instanceof PageTimeoutError) return "page_timeout"; if (error instanceof BrowserBudgetError) return "time_budget_exceeded"; if (error instanceof Error && /timeout/i.test(error.message)) return "page_timeout"; return "runtime_error"; }
class PageTimeoutError extends Error { constructor(readonly stage: string) { super(`page_timeout:${stage}`); } }
async function bounded<T>(stage: string, ms: number, work: () => Promise<T>, page: Page, signal?: AbortSignal, closeOnTimeout = true): Promise<T> {
  if (ms <= 0 || signal?.aborted) throw new PageTimeoutError(stage);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const fail = () => { if (closeOnTimeout) void page.close().catch(() => undefined); reject(new PageTimeoutError(stage)); };
    timer = setTimeout(fail, ms); onAbort = fail; signal?.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([work(), timeout]); }
  finally { if (timer) clearTimeout(timer); if (onAbort) signal?.removeEventListener("abort", onAbort); }
}
function emptyPage(sourceUrl: string, finalUrl: string, status: number | null): ObservationPage { return { sourceUrl, finalUrl, status, title: "", forms: [], inputs: [], buttons: [], links: [], labels: [], roles: [], placeholders: [], targets: [], captcha: [], botWalls: [], assertions: [], frameworkHints: [], hydration: false, truncated: false, completedStages: [], partialEvidenceAvailable: false, extractionDisposition: "completed" }; }
function sanitizedFailure(error: unknown) { return error instanceof Error ? error.message.replace(/(?:token|cookie|password|email|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 180) : "runtime_error"; }
async function saveFailureScreenshot(page: Page, config: ConfigService, timeoutMs: number, signal?: AbortSignal) { return (await savePageScreenshot(page, "failure", 0, config, timeoutMs, signal))?.path; }
async function savePageScreenshot(page: Page, siteId: string, sequence: number, config: ConfigService, timeoutMs: number, signal?: AbortSignal): Promise<ArtifactInfo | undefined> { const dir = config.get<string>("PLATFORM_ARTIFACTS_DIR"); if (!dir) return undefined; const path = join(dir, `browser-observation-${siteId}-${sequence}-${Date.now()}.png`); const temp = `${path}.tmp`; try { await bounded("screenshot", timeoutMs, () => page.screenshot({ path: temp, type: "png", fullPage: true }), page, signal); await rename(temp, path); const info = await stat(path); if (!info.size) throw new Error("artifact_empty"); const handle = await open(path, "r"); try { await handle.sync(); } finally { await handle.close(); } return { path, size: info.size, checksum: createHash("sha256").update(await (await import("node:fs/promises")).readFile(path)).digest("hex") }; } catch { await unlink(temp).catch(() => undefined); return undefined; } }
async function saveTrace(context: BrowserContext, siteId: string, config: ConfigService, timeoutMs: number): Promise<{ status: "saved" | "flush_timeout" | "flush_failed"; path?: string }> { const dir = config.get<string>("PLATFORM_ARTIFACTS_DIR"); if (!dir) return { status: "flush_failed" }; const path = `${dir}/browser-observation-${siteId}-${Date.now()}.zip`; let timer: NodeJS.Timeout | undefined; try { await Promise.race([context.tracing.stop({ path }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("trace_flush_timeout")), timeoutMs); })]); return { status: "saved", path }; } catch (error) { return { status: error instanceof Error && error.message === "trace_flush_timeout" ? "flush_timeout" : "flush_failed" }; } finally { if (timer) clearTimeout(timer); } }
