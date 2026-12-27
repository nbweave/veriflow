import type {
  Sprint500RegistrationMap,
  Sprint500SupportedCaptchaKind
} from "./sprint500-registration-executor";

export interface Sprint500RegistrationMapBackfillCandidateRecord {
  id: string;
  siteId?: string | null;
  domain: string;
  url: string;
  registrationUrl: string;
  analysis?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface Sprint500ScanNetworkObservation {
  path: "direct" | "proxy_fallback";
  directAttemptedRoutes: number;
  proxyAttemptedRoutes: number;
  proxyFallbackReason?: string;
  proxyFallbackSkippedReason?: "budget" | "unavailable";
}

export type Sprint500RegistrationMapBackfillCandidateResult = (
  | {
      status: "detected";
      registrationMap: Sprint500RegistrationMap;
      admissionStatus: "ready_no_captcha" | "ready_with_captcha";
      currentUrl: string | null;
      durationMs: number;
      blockers: [];
      observation: Sprint500RegistrationReadOnlyObservation;
      attemptedUrls?: string[];
      batchId?: string;
    }
  | {
      status: "deferred";
      reason: string;
      currentUrl: string | null;
      durationMs: number;
      blockers: Array<{ type: string; message?: string }>;
      observation: Sprint500RegistrationReadOnlyObservation | null;
      failureKind?: "site";
      retryable?: false;
      attemptedUrls?: string[];
      batchId?: string;
    }
  | {
      status: "failed";
      reason: string;
      currentUrl: string | null;
      durationMs: number;
      blockers: [];
      observation: null;
      failureKind?: Sprint500TechnicalFailureKind;
      retryable?: boolean;
      attemptedUrls?: string[];
      batchId?: string;
    }
) & {
  scanNetwork?: Sprint500ScanNetworkObservation;
  routeDiagnostics?: Sprint500RegistrationRouteDiagnostic[];
};

export type Sprint500TechnicalFailureKind =
  | "network"
  | "proxy"
  | "dns"
  | "timeout"
  | "tls"
  | "browser"
  | "access_blocked"
  | "site_unavailable";

export interface Sprint500UnsupportedRequiredControl {
  tag: string;
  type: string | null;
  name: string | null;
  id: string | null;
  label: string | null;
  selector: string | null;
}

export interface Sprint500DetectedAdditionalField {
  selector: string;
  name: string;
  kind: string;
  inputMode: "fill" | "select" | "check";
  value?: string;
  valueSource?: "literal" | "session_email" | "session_username" | "session_password";
}

export interface Sprint500RegistrationRouteDiagnostic {
  requestedUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  outcome: "observed" | "redirect_rejected" | "access_blocked" | "site_error" | "transport_error" | "policy_blocked";
  failureKind?: Sprint500TechnicalFailureKind | "site";
  reason?: string;
  retryAfter?: string;
  server?: string;
  protection?: "cloudflare" | "akamai" | "imperva" | "fastly" | "other";
}

export interface Sprint500RegistrationReadOnlyObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  emailSelector: string | null;
  passwordSelector: string | null;
  passwordConfirmationSelector: string | null;
  usernameSelector: string | null;
  submitSelector: string | null;
  requiredCheckboxSelectors: string[];
  additionalFields?: Sprint500DetectedAdditionalField[];
  unsupportedRequiredClipAount: number;
  unsupportedRequiredControls?: Sprint500UnsupportedRequiredControl[];
  captcha: Sprint500ReadOnlyCaptchaObservation;
  blocker: string | null;
  blockerEvidence?: { type: string; phrase: string | null; scope: "page" | "form" };
}

export type Sprint500ReadOnlyCaptchaObservation =
  | { kind: "none" }
  | { kind: "bot_wall" }
  | {
      kind: "unsupported";
      reason: string;
      providerHint?: string;
      widgetCount?: number;
      siteKeyPresent?: boolean;
      evidenceSelectors?: string[];
      iframeHosts?: string[];
    }
  | {
      kind: Sprint500SupportedCaptchaKind;
      siteKey: string;
      siteKeySelector: string;
      responseSelector: string;
    };

export function isInterruptedBySiteNavigation(reason: string) {
  return /navigation (?:to ".+" )?is interrupted by another navigation/i.test(reason);
}

function classifyPolicyFailure(reason: string): Sprint500TechnicalFailureKind | "site" {
  if (/dns_unresolved|policy_failed/i.test(reason)) return /dns/i.test(reason) ? "dns" : "network";
  return "site";
}

export function isReadOnlyScanNoise(url: string, resourceType: string) {
  if (["image", "font", "media", "manifest", "ping", "eventsource", "websocket"].includes(resourceType)) return true;
  if (/\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3)(?:$|\?)/i.test(url)) return true;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return [
      "google-analytics.com",
      "googletagmanager.com",
      "doubleclick.net",
      "hotjar.com",
      "hotjar.io",
      "clarity.ms",
      "connect.facebook.net",
      "analytics.tiktok.com",
      "segment.io",
      "segment.com",
      "newrelic.com"
    ].some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function proxyDispositionForBackfillResult(result: Sprint500RegistrationMapBackfillCandidateResult) {
  if (result.scanNetwork?.path !== "proxy_fallback") return "release" as const;
  if (result.status === "failed" && ["network", "proxy", "dns", "timeout"].includes(result.failureKind ?? "")) return "increment_failure" as const;
  return "release" as const;
}

export function proxyFallbackReason(result: Sprint500RegistrationMapBackfillCandidateResult) {
  if (
    result.status === "failed" &&
    ["access_blocked", "network", "dns", "timeout", "tls"].includes(result.failureKind ?? "")
  ) {
    return result.failureKind ?? result.reason;
  }
  if (
    result.status === "deferred" &&
    ["bot_wall", "blocked_by_spam_filter"].includes(result.reason)
  ) {
    return result.reason;
  }
  return null;
}

export function buildRegistrationScanCandidateUrls(candidate: Pick<Sprint500RegistrationMapBackfillCandidateRecord, "url" | "registrationUrl">) {
  const urls = [candidate.registrationUrl, candidate.url];
  for (const input of [candidate.registrationUrl, candidate.url]) {
    try {
      const parsed = new URL(input);
      const origins = [parsed.origin];
      if (parsed.protocol === "http:" && !parsed.port) {
        const secure = new URL(parsed.toString());
        secure.protocol = "https:";
        urls.push(secure.toString());
        origins.unshift(secure.origin);
      }
      for (const origin of origins) {
        urls.push(
          `${origin}/register`,
          `${origin}/signup`,
          `${origin}/sign-up`,
          `${origin}/users/sign_up`,
          `${origin}/user/register`,
          `${origin}/wp-login.php?action=register`,
          `${origin}/member.php?action=register`,
          `${origin}/join`,
          `${origin}/create-account`,
          `${origin}/account/register`,
          `${origin}/register.php`,
          `${origin}/register/`,
          `${origin}/signup/`,
          `${origin}/users/sign-up`,
          `${origin}/user/signup`,
          `${origin}/account/signup`,
          `${origin}/community/register`,
          `${origin}/forum/register`,
          `${origin}/registration`
        );
      }
    } catch {
      // Invalid candidate URLs are rejected by normalizeReadOnlyRouteUrl below.
    }
  }
  return [...new Set(urls.map(normalizeReadOnlyRouteUrl).filter((value): value is string => Boolean(value)))];
}

export function classifyTechnicalScanFailure(reason: string): Sprint500TechnicalFailureKind {
  if (/proxy|tunnel|err_proxy|http_status_407/i.test(reason)) return "proxy";
  if (/http_status_(?:403|429)|forbidden|too many requests|rate.?limit|access denied/i.test(reason)) return "access_blocked";
  if (/enotfound|name_not_resolved|dns/i.test(reason)) return "dns";
  if (/certificate|cert_|ssl|tls/i.test(reason)) return "tls";
  if (/timed?out|timeout/i.test(reason)) return "timeout";
  if (/http_status_5\d\d/i.test(reason)) return "site_unavailable";
  if (/net::|econn|connection|socket|network/i.test(reason)) return "network";
  return "browser";
}

export function httpFallbackForHttpsTransportFailure(input: string, failureKind: Sprint500TechnicalFailureKind) {
  if (failureKind !== "tls" && failureKind !== "network") return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.protocol = "http:";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeReadOnlyRouteUrl(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function isCandidateSiteUrl(
  input: string,
  candidate: Pick<Sprint500RegistrationMapBackfillCandidateRecord, "domain" | "url" | "registrationUrl">
) {
  try {
    const observedHostname = normalizedHostname(new URL(input).hostname);
    const trustedHostnames = [candidate.domain, candidate.url, candidate.registrationUrl]
      .map((value) => {
        try {
          return normalizedHostname(value.includes("://") ? new URL(value).hostname : value);
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    return trustedHostnames.some((trustedHostname) =>
      observedHostname === trustedHostname ||
      observedHostname.endsWith(`.${trustedHostname}`) ||
      trustedHostname.endsWith(`.${observedHostname}`)
    );
  } catch {
    return false;
  }
}

function normalizedHostname(input: string) {
  return input.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

export {
  classifyPolicyFailure,
  proxyDispositionForBackfillResult,
  normalizeReadOnlyRouteUrl,
  isCandidateSiteUrl
};
