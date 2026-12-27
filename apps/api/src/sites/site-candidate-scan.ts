import type { SiteIntakeAnalysisResult } from "./site-intake-analysis";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { normalizeDomain } from "@veriflow/shared";

export type SiteCandidateScanClass = "promising" | "review" | "reject" | "error";
export type SiteCandidateStrictSignal = "captcha" | "bot_challenge" | "noindex" | "public_posting_unavailable" | "auth_wall" | "unsupported_required_field";
export type SiteCandidateRoute = "test_ready" | "needs_browser_check" | "manual_retry" | "captcha_review" | "blocked_policy" | "active_candidate";

export interface SiteCandidateRouting {
  route: SiteCandidateRoute;
  reasons: string[];
  nextAction: string;
}

export interface SiteCandidateScanRow {
  domain: string;
  url: string;
  source?: string;
  fetchedUrl?: string;
  confidence?: string;
  class: SiteCandidateScanClass;
  registrationUrl?: string;
  entryLinks: string[];
  blockers: string[];
  detectedFields: number;
  fieldSources: Record<string, string | null>;
  smokeReady: boolean;
  productionSmokeReady: boolean;
  productionBlocked: boolean;
  strictSignals: SiteCandidateStrictSignal[];
  route: SiteCandidateRoute;
  routeReasons: string[];
  nextAction: string;
  durationMs: number;
  error?: string;
}

export interface SiteCandidateScanSummary {
  scanned: number;
  summary: Record<SiteCandidateScanClass, number>;
  diagnostics: SiteCandidateScanDiagnostics;
  selected: SiteCandidateScanRow[];
}

export interface SiteCandidateScanDiagnostics {
  smokeReady: number;
  productionSmokeReady: number;
  productionBlocked: number;
  routes: Partial<Record<SiteCandidateRoute, number>>;
  blockers: Record<string, number>;
  strictSignals: Partial<Record<SiteCandidateStrictSignal, number>>;
  byClass: Partial<
    Record<
      SiteCandidateScanClass,
      {
        total: number;
        smokeReady: number;
        productionSmokeReady: number;
        productionBlocked: number;
        routes: Partial<Record<SiteCandidateRoute, number>>;
        blockers: Record<string, number>;
        strictSignals: Partial<Record<SiteCandidateStrictSignal, number>>;
        registrationLinkButNoForm: number;
      }
    >
  >;
  registrationLinkButNoForm: number;
}

export function createSiteCandidateScanRow(input: {
  domain: string;
  url: string;
  result: SiteIntakeAnalysisResult;
  durationMs: number;
}): SiteCandidateScanRow {
  const map = input.result.analysis.registrationMap;
  const blockers = (map.blockers ?? []).map((blocker) => blocker.type);
  const fieldSources = Object.fromEntries(Object.entries(map.fields ?? {}).map(([key, value]) => [key, value?.source ?? null]));
  const detectedFields = Object.values(map.fields ?? {}).filter((field) => field?.source === "detected").length;
  const scanClass = classifySiteCandidateAnalysis(input.result);
  const strictSignals = deriveSiteCandidateStrictSignals(input.result);
  const mutationBlockingSignals = getMutationBlockingSignals(strictSignals);
  const gate = getSiteCandidateRegistrationGate(input.result.analysis);
  const smokeReady = gate.canQueue;
  const productionSmokeReady = isProductionSmokeReady(input.result, smokeReady, mutationBlockingSignals);
  const routing = deriveSiteCandidateRoute(input.result.analysis);

  return {
    domain: input.domain,
    url: input.url,
    source: input.result.analysis.source,
    fetchedUrl: input.result.analysis.fetchedUrl,
    confidence: input.result.analysis.confidence,
    class: scanClass,
    registrationUrl: map.registrationUrl,
    entryLinks: (map.discoveredEntryLinks ?? []).map((link) => link.url),
    blockers,
    detectedFields,
    fieldSources,
    smokeReady,
    productionSmokeReady,
    productionBlocked: mutationBlockingSignals.length > 0,
    strictSignals,
    route: routing.route,
    routeReasons: routing.reasons,
    nextAction: routing.nextAction,
    durationMs: input.durationMs
  };
}

function isProductionSmokeReady(result: SiteIntakeAnalysisResult, smokeReady: boolean, mutationBlockingSignals: SiteCandidateStrictSignal[]) {
  return smokeReady && mutationBlockingSignals.length === 0 && result.analysis.confidence === "high";
}

export function createSiteCandidateScanErrorRow(input: { domain: string; url: string; error: unknown; durationMs: number }): SiteCandidateScanRow {
  return {
    domain: input.domain,
    url: input.url,
    class: "error",
    entryLinks: [],
    blockers: [],
    detectedFields: 0,
    fieldSources: {},
    smokeReady: false,
    productionSmokeReady: false,
    productionBlocked: false,
    strictSignals: [],
    route: "manual_retry",
    routeReasons: ["scan_error"],
    nextAction: "Review scan error, network access and candidate URL before retrying analysis.",
    durationMs: input.durationMs,
    error: input.error instanceof Error ? input.error.message : String(input.error)
  };
}

export function deriveSiteCandidateRoute(analysis: unknown): SiteCandidateRouting {
  const analysisRecord = readRecord(analysis);
  const registrationMap = readRecord(analysisRecord?.registrationMap);
  if (!registrationMap) {
    return {
      route: "manual_retry",
      reasons: ["missing_registration_map"],
      nextAction: "Re-run intake analysis or create a site-specific scenario before smoke tests."
    };
  }

  const blockers = readBlockerTypes(registrationMap.blockers);
  const strictSignals = deriveSiteCandidateStrictSignalsFromAnalysis(analysis);
  const gate = getSiteCandidateRegistrationGate(analysis);
  const entryLinks = readEntryLinks(registrationMap.discoveredEntryLinks);
  const capabilities = readRecord(analysisRecord?.capabilities);
  const registrationFormDetected = capabilities?.registrationFormDetected === true;
  const policySignals = strictSignals.filter((signal) =>
    ["public_posting_unavailable", "unsupported_required_field"].includes(signal) ||
    (signal === "auth_wall" && !registrationFormDetected)
  );

  if (policySignals.length > 0) {
    return {
      route: "blocked_policy",
      reasons: policySignals.map((signal) => `strict_signal:${signal}`),
      nextAction: "Keep out of active pool unless an operator replaces the scenario and clears the policy blocker."
    };
  }

  if (strictSignals.includes("captcha") || strictSignals.includes("bot_challenge") || blockers.includes("captcha")) {
    return {
      route: "captcha_review",
      reasons: [
        ...strictSignals.filter((signal) => signal === "captcha" || signal === "bot_challenge").map((signal) => `strict_signal:${signal}`),
        ...(blockers.includes("captcha") ? ["registration_blocker:captcha"] : [])
      ],
      nextAction: "Send to human/allowlist review; do not queue automated smoke without explicit allowlist."
    };
  }

  if (gate.canQueue) {
    return {
      route: "test_ready",
      reasons: blockers.map((blocker) => `warning:${blocker}`),
      nextAction: "Queue controlled smoke in one-site waves after target content and resources are confirmed."
    };
  }

  if (blockers.includes("missing_registration_form") && entryLinks.length > 0) {
    return {
      route: "needs_browser_check",
      reasons: ["registration_link_but_no_form", ...gate.reasons],
      nextAction: "Re-run with browser entry-link fetching or inspect the registration URL manually."
    };
  }

  return {
    route: "manual_retry",
    reasons: gate.reasons.length ? gate.reasons : blockers.map((blocker) => `registration_blocker:${blocker}`),
    nextAction: "Keep in manual retry queue with blockers, artifacts and next analysis action."
  };
}

export function classifySiteCandidateAnalysis(result: SiteIntakeAnalysisResult): SiteCandidateScanClass {
  const map = result.analysis.registrationMap;
  const blockers = new Set((map.blockers ?? []).map((blocker) => blocker.type));
  const detectedFields = Object.values(map.fields ?? {}).filter((field) => field?.source === "detected").length;

  if (getMutationBlockingSignals(deriveSiteCandidateStrictSignals(result)).length > 0) return "reject";
  if (blockers.has("captcha")) return "reject";
  if (result.analysis.confidence !== "low") return "promising";
  if (detectedFields >= 2) return "review";
  if ((map.discoveredEntryLinks ?? []).length > 0) return "review";
  return "reject";
}

export function deriveSiteCandidateStrictSignals(result: SiteIntakeAnalysisResult): SiteCandidateStrictSignal[] {
  return deriveSiteCandidateStrictSignalsFromAnalysis(result.analysis);
}

export function deriveSiteCandidateStrictSignalsFromAnalysis(analysisInput: unknown): SiteCandidateStrictSignal[] {
  const signals = new Set<SiteCandidateStrictSignal>();
  const analysis = readRecord(analysisInput);
  const map = readRecord(analysis?.registrationMap);
  const blockers = new Set(readBlockerTypes(map?.blockers));
  const capabilities = readRecord(analysis?.capabilities);

  if (blockers.has("captcha") || capabilities?.captchaDetected === true) signals.add("captcha");
  if (capabilities?.botChallengeDetected === true || looksLikeBotChallenge(analysis)) signals.add("bot_challenge");
  if (capabilities?.indexingBlockedDetected === true) signals.add("noindex");
  if (capabilities?.publicPostingUnavailableDetected === true) signals.add("public_posting_unavailable");
  if (capabilities?.authWallDetected === true) signals.add("auth_wall");
  if (capabilities?.unsupportedRequiredFieldDetected === true) signals.add("unsupported_required_field");

  return [...signals];
}

function getMutationBlockingSignals(signals: SiteCandidateStrictSignal[]) {
  return signals.filter((signal) => signal !== "noindex");
}

export function summarizeSiteCandidateScan(rows: SiteCandidateScanRow[], selectedClasses: Set<SiteCandidateScanClass>): SiteCandidateScanSummary {
  return {
    scanned: rows.length,
    summary: rows.reduce(
      (summary, row) => ({
        ...summary,
        [row.class]: (summary[row.class] ?? 0) + 1
      }),
      {} as Record<SiteCandidateScanClass, number>
    ),
    diagnostics: buildSiteCandidateScanDiagnostics(rows),
    selected: rows.filter((row) => selectedClasses.has(row.class))
  };
}

export function resolveSiteCandidateScanUrl(site: { domain: string; url: string; notes?: string | null }): string {
  return repairGeneratedRegistrationUrl(site.url);
}

function repairGeneratedRegistrationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    if (isGeneratedRegistrationUrl(url.toString())) {
      return new URL("/", url.origin).toString();
    }
  } catch {
    // Keep the original value; the intake analyzer will report invalid URLs.
  }
  return rawUrl;
}

function isGeneratedRegistrationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return url.pathname.toLowerCase() === "/index.php" && url.searchParams.get("do")?.toLowerCase() === "register";
  } catch {
    return false;
  }
}

function buildSiteCandidateScanDiagnostics(rows: SiteCandidateScanRow[]): SiteCandidateScanDiagnostics {
  const diagnostics: SiteCandidateScanDiagnostics = {
    smokeReady: 0,
    productionSmokeReady: 0,
    productionBlocked: 0,
    routes: {},
    blockers: {},
    strictSignals: {},
    byClass: {},
    registrationLinkButNoForm: 0
  };

  for (const row of rows) {
    if (row.smokeReady) diagnostics.smokeReady += 1;
    if (row.productionSmokeReady) diagnostics.productionSmokeReady += 1;
    if (row.productionBlocked) diagnostics.productionBlocked += 1;
    diagnostics.routes[row.route] = (diagnostics.routes[row.route] ?? 0) + 1;
    const classDiagnostics = (diagnostics.byClass[row.class] ??= {
      total: 0,
      smokeReady: 0,
      productionSmokeReady: 0,
      productionBlocked: 0,
      routes: {},
      blockers: {},
      strictSignals: {},
      registrationLinkButNoForm: 0
    });
    classDiagnostics.total += 1;
    if (row.smokeReady) classDiagnostics.smokeReady += 1;
    if (row.productionSmokeReady) classDiagnostics.productionSmokeReady += 1;
    if (row.productionBlocked) classDiagnostics.productionBlocked += 1;
    classDiagnostics.routes[row.route] = (classDiagnostics.routes[row.route] ?? 0) + 1;

    const hasRegistrationLinkButNoForm = row.blockers.includes("missing_registration_form") && row.entryLinks.length > 0;
    if (hasRegistrationLinkButNoForm) {
      diagnostics.registrationLinkButNoForm += 1;
      classDiagnostics.registrationLinkButNoForm += 1;
    }

    for (const blocker of row.blockers) {
      diagnostics.blockers[blocker] = (diagnostics.blockers[blocker] ?? 0) + 1;
      classDiagnostics.blockers[blocker] = (classDiagnostics.blockers[blocker] ?? 0) + 1;
    }

    for (const strictSignal of row.strictSignals) {
      diagnostics.strictSignals[strictSignal] = (diagnostics.strictSignals[strictSignal] ?? 0) + 1;
      classDiagnostics.strictSignals[strictSignal] = (classDiagnostics.strictSignals[strictSignal] ?? 0) + 1;
    }
  }

  return diagnostics;
}

function deriveRegistrationUrlsFromKnownUrl(input: string): string[] {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return [];
  }

  const path = url.pathname.toLowerCase();
  const href = url.href.toLowerCase();
  const candidates: string[] = [];

  if (isLikelyRegistrationUrl(url.href)) candidates.push(url.href);
  if (/\/ucp\.php\b/.test(path) || /\/viewtopic\.php\b/.test(path) || /\/posting\.php\b/.test(path) || /\/memberlist\.php\b/.test(path)) {
    candidates.push(resolveUrl(url, "ucp.php?mode=register"));
  }
  if (/\/profile\.php\b/.test(path)) candidates.push(resolveUrl(url, "profile.php?mode=register"));
  if (/\/member\.php\b/.test(path)) candidates.push(resolveUrl(url, "register.php"));
  if (/\/home\.php\b/.test(path) && /mod=space/.test(url.search.toLowerCase())) candidates.push(resolveUrl(url, "member.php?mod=register"));
  if (/space-uid-\d+/.test(href)) candidates.push(resolveUrl(url, "member.php?mod=register"));
  if (/\/forum\//.test(path)) candidates.push(new URL("/forum/register.php", url.origin).toString());
  if (/\/forums\//.test(path)) candidates.push(new URL("/forums/register.php", url.origin).toString());

  return uniqueStrings(candidates);
}

function resolveUrl(base: URL, relative: string) {
  const directory = base.pathname.endsWith("/") ? base.pathname : base.pathname.replace(/[^/]*$/, "");
  return new URL(relative, `${base.origin}${directory}`).toString();
}

function extractUrls(input: string): string[] {
  const matches = input.match(/https?:\/\/[^\s,;\]\)"']+|(?:www\.)[^\s,;\]\)"']+/gi) ?? [];
  return uniqueStrings(matches.map((url) => url.trim().replace(/[.)]+$/g, "")).map((url) => (url.startsWith("http") ? url : `https://${url}`)));
}

function isRelatedDomain(url: string, domain: string): boolean {
  try {
    const urlDomain = stripWwwPrefix(normalizeDomain(url));
    const siteDomain = stripWwwPrefix(domain);
    return urlDomain === siteDomain || urlDomain.endsWith(`.${siteDomain}`) || siteDomain.endsWith(`.${urlDomain}`);
  } catch {
    return false;
  }
}

function stripWwwPrefix(domain: string) {
  return domain.toLowerCase().replace(/^www\./, "");
}

function isLikelySubmissionUrl(url: string): boolean {
  return /submit|add[-_/]?(listing|tool|resource|site|product)|get[-_/]?listed|list[-_/]?your|vendoradmin|profiles#form|submit[-_/]?(tool|site|startup|product|resource)/i.test(
    url
  );
}

function isLikelyRegistrationUrl(url: string): boolean {
  return /signup|sign-up|register|registration|join|create[-_/]?account|new[-_/]?account|ucp\.php\?mode=register|member\.php\?mod=register|profile\.php\?mode=register/i.test(
    url
  );
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}

function readBlockerTypes(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input.map((item) => readRecord(item)?.type).filter((type): type is string => typeof type === "string" && type.length > 0);
}

function readEntryLinks(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input.map((item) => readRecord(item)?.url).filter((url): url is string => typeof url === "string" && url.length > 0);
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function looksLikeBotChallenge(analysis: Record<string, unknown> | null): boolean {
  const pageTitle = typeof analysis?.pageTitle === "string" ? analysis.pageTitle : "";
  const reason = typeof analysis?.reason === "string" ? analysis.reason : "";
  const httpStatus = typeof analysis?.httpStatus === "number" ? analysis.httpStatus : undefined;
  const haystack = `${pageTitle} ${reason}`.toLowerCase();
  if (/just a moment|checking your browser|enable javascript and cookies|cloudflare|ddos-guard|browser verification/.test(haystack)) return true;
  return Boolean(httpStatus && [403, 429, 503, 526].includes(httpStatus) && /challenge|forbidden|cloudflare/.test(haystack));
}
