import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Route } from "playwright";
import {
  decideSprint500RegistrationFailure,
  type Sprint500RegistrationFailureDecision
} from "@veriflow/shared";
import type { CaptchaAttemptTelemetry } from "../captcha-client";
import {
  runSprint500ReadyNoCaptchaRegistration,
  type Sprint500EmailActivationBridge,
  type Sprint500EmailActivationMetadata,
  type Sprint500ReadyNoCaptchaCandidate,
  type Sprint500RegistrationExecutorOptions,
  type Sprint500RegistrationPageLease,
  type Sprint500RegistrationProxy,
  type Sprint500RegistrationResult,
  type Sprint500RegistrationSession
} from "./sprint500-registration-executor";
import { closeBrowserWithDeadline, closeContextWithDeadline } from "./sprint500-browser-close";

export interface Sprint500RegistrationOrchestratorInput {
  candidates: Sprint500ReadyNoCaptchaCandidate[];
  proxies?: Sprint500RegistrationProxy[];
  sessions: Array<Sprint500RegistrationSession | null>;
  sessionUnavailableReasons?: Array<
    | "site_leased"
    | "prior_credential_blocked"
    | "fresh_pool_exhausted"
    | "password_provision_failed"
    | null
  >;
  concurrency?: number;
  reuseSessions?: boolean;
  headless?: boolean;
  timeoutMs?: number;
  navigationTimeoutMs?: number;
  typingDelayMs?: number;
  successTimeoutMs?: number;
  captchaTimeoutMs?: number;
  emailActivationTimeoutMs?: number;
  emailActivationPollIntervalMs?: number;
  emailActivationBridge?: Sprint500EmailActivationBridge;
  emailActivationRequests?: Array<Sprint500EmailActivationMetadata | null>;
  errorArtifactsEnabled?: boolean;
  errorArtifactsDir?: string;
  errorArtifactTimeoutMs?: number;
  captchaConfig?: Sprint500RegistrationExecutorOptions["captchaConfig"];
  existingAccountRecoveryEnabled?: boolean;
  blockHeavyResources?: boolean;
  onProgress?: (progress: {
    processed: number;
    total: number;
    successful: number;
    failed: number;
  }) => void | Promise<void>;
  createBrowser?: () => Promise<Pick<Browser, "newContext" | "close">>;
}

export interface Sprint500RegistrationOrchestratorResult {
  results: Sprint500RegistrationTaskResult[];
  stats: Sprint500RegistrationStats;
}

export interface Sprint500RegistrationTaskResult extends Sprint500RegistrationResult {
  candidateIndex: number;
  domain: string | null;
  proxyIndex: number | null;
  networkPath: "direct" | "proxy" | "direct_then_proxy";
  sessionIndex: number | null;
  errorClass: Sprint500RegistrationErrorClass | null;
  captchaAttempts: CaptchaAttemptTelemetry[];
  failureDecision?: RegistrationFailureDecision | null;
}

export type RegistrationFailureDecision = Sprint500RegistrationFailureDecision;

export interface Sprint500RegistrationStats {
  total: number;
  attempted: number;
  successful: number;
  failed: number;
  timeoutFailures: number;
  selectorFailures: number;
  validationFailures: number;
  networkFailures: number;
  sessionUnavailable: number;
  otherFailures: number;
  totalDurationMs: number;
  concurrency: number;
}

export type Sprint500RegistrationErrorClass =
  | "timeout"
  | "selector"
  | "validation"
  | "network"
  | "session_unavailable"
  | "other";

const DEFAULT_CONCURRENCY = 10;
const MAX_CONCURRENCY = 15;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 25_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_SUCCESS_TIMEOUT_MS = 8_000;

const BLOCKED_RESOURCE_TYPES = new Set([
  "image",
  "font",
  "media",
  "manifest",
  "ping",
  "eventsource",
  "websocket"
]);
const BLOCKED_URL_EXTENSIONS = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3|m4a|mov)(?:[?#].*)?$/i;
const BLOCKED_TRACKER_HOSTS = [
  "google-analytics.com",
  "googletagmanager.com",
  "doubleclick.net",
  "googlesyndication.com",
  "hotjar.com",
  "hotjar.io",
  "clarity.ms",
  "connect.facebook.net",
  "analytics.tiktok.com",
  "segment.io",
  "segment.com",
  "newrelic.com"
] as const;

export async function runSprint500RegistrationOrchestrator(
  input: Sprint500RegistrationOrchestratorInput
): Promise<Sprint500RegistrationOrchestratorResult> {
  const startedAt = Date.now();
  const concurrency = normalizeConcurrency(input.concurrency, input.candidates.length);
  const createBrowser = input.createBrowser ?? (() => chromium.launch({ headless: input.headless ?? true }));
  const browser = await createBrowser();
  const results = new Array<Sprint500RegistrationTaskResult>(input.candidates.length);
  let nextIndex = 0;
  let processed = 0;
  let successful = 0;

  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (true) {
        const candidateIndex = nextIndex;
        nextIndex += 1;
        if (candidateIndex >= input.candidates.length) return;
        const result = await runCandidate(browser, input, candidateIndex);
        results[candidateIndex] = result;
        processed += 1;
        if (result.success) successful += 1;
        await input.onProgress?.({
          processed,
          total: input.candidates.length,
          successful,
          failed: processed - successful
        });
      }
    }));
  } finally {
    await closeBrowserWithDeadline(browser, { label: "sprint500 registration orchestrator browser" });
  }

  return {
    results,
    stats: buildStats(results, Date.now() - startedAt, concurrency)
  };
}

async function runCandidate(
  browser: Pick<Browser, "newContext">,
  input: Sprint500RegistrationOrchestratorInput,
  candidateIndex: number
): Promise<Sprint500RegistrationTaskResult> {
  const candidate = input.candidates[candidateIndex];
  const sessionIndex = input.reuseSessions === true
    ? candidateIndex % Math.max(1, input.sessions.length)
    : candidateIndex;
  const session = input.sessions[sessionIndex];
  const proxyIndex = input.proxies?.length ? candidateIndex % input.proxies.length : null;
  const fallbackProxy = proxyIndex === null ? null : input.proxies?.[proxyIndex] ?? null;
  const primaryProxy = candidate.requiresProxy === true ? fallbackProxy : null;
  const captchaAttempts: CaptchaAttemptTelemetry[] = [];

  if (!session) {
    const unavailableReason = input.sessionUnavailableReasons?.[candidateIndex] ?? null;
    return syntheticResult({
      candidate,
      candidateIndex,
      proxyIndex,
      sessionIndex: null,
      error: unavailableReason
        ? `Registration resource unavailable: ${unavailableReason}`
        : "No session available for candidate; provide more email sessions or set reuseSessions=true",
      errorClass: "session_unavailable",
      captchaAttempts
    });
  }
  if (candidate.requiresProxy === true && !fallbackProxy) {
    return syntheticResult({
      candidate,
      candidateIndex,
      proxyIndex: null,
      sessionIndex,
      error: "Required proxy is unavailable; direct registration was not attempted",
      errorClass: "network",
      captchaAttempts
    });
  }

  let result = await runSprint500ReadyNoCaptchaRegistration(
    candidate,
    { proxy: primaryProxy, session, emailActivation: input.emailActivationRequests?.[candidateIndex] ?? null },
    {
      ...executorOptions(input, captchaAttempts, { proxyMode: Boolean(primaryProxy) }),
      createPage: async () => createContextPageLease(browser, primaryProxy, input.blockHeavyResources !== false)
    }
  );
  let failureDecision = decideRegistrationFailure(result, captchaAttempts);
  let errorClass = result.success ? null : registrationErrorClass(result, failureDecision, captchaAttempts);
  let networkPath: Sprint500RegistrationTaskResult["networkPath"] = primaryProxy ? "proxy" : "direct";
  if (
    !result.success &&
    result.submitAttempted !== true &&
    fallbackProxy &&
    candidate.requiresProxy !== true &&
    shouldRetryRegistrationThroughProxy(result.error, errorClass)
  ) {
    const proxyRetry = await runSprint500ReadyNoCaptchaRegistration(
      candidate,
      {
        proxy: fallbackProxy,
        session,
        emailActivation: input.emailActivationRequests?.[candidateIndex] ?? null
      },
      {
        ...executorOptions(input, captchaAttempts, { proxyMode: true }),
        createPage: async () => createContextPageLease(browser, fallbackProxy, input.blockHeavyResources !== false)
      }
    );
    result = {
      ...proxyRetry,
      warnings: [
        ...proxyRetry.warnings,
        "Registration retried through the proxy after a confirmed pre-submit direct access/network failure."
      ]
    };
    failureDecision = decideRegistrationFailure(result, captchaAttempts);
    errorClass = result.success ? null : registrationErrorClass(result, failureDecision, captchaAttempts);
    networkPath = "direct_then_proxy";
  }
  return {
    ...result,
    candidateIndex,
    domain: candidate.domain ?? null,
    proxyIndex,
    networkPath,
    sessionIndex,
    errorClass,
    captchaAttempts,
    failureDecision
  };
}

async function createContextPageLease(
  browser: Pick<Browser, "newContext">,
  proxy: Sprint500RegistrationProxy | null,
  blockHeavyResources: boolean
): Promise<Sprint500RegistrationPageLease> {
  const context = await browser.newContext(contextOptions(proxy));
  const page = await context.newPage();
  if (blockHeavyResources) await installTrafficBlocker(page);
  return {
    page,
    close: async () => {
      await closeContextWithDeadline(context, { label: "sprint500 registration context", timeoutMs: 2_000 });
    }
  };
}

function contextOptions(proxy: Sprint500RegistrationProxy | null): BrowserContextOptions {
  if (!proxy) return { serviceWorkers: "block" };
  return {
    serviceWorkers: "block",
    proxy: {
      server: proxy.server,
      ...(proxy.username ? { username: proxy.username } : {}),
      ...(proxy.password ? { password: proxy.password } : {})
    }
  };
}

async function installTrafficBlocker(page: Page) {
  await page.route("**/*", async (route) => {
    if (shouldBlockRequest(route)) {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  });
}

function shouldBlockRequest(route: Route) {
  const request = route.request();
  const url = request.url();
  if (/captcha|recaptcha|hcaptcha|turnstile|challenge|security.?image|random.?image/i.test(url)) {
    return false;
  }
  if (BLOCKED_RESOURCE_TYPES.has(request.resourceType()) || BLOCKED_URL_EXTENSIONS.test(url)) return true;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return BLOCKED_TRACKER_HOSTS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function executorOptions(
  input: Sprint500RegistrationOrchestratorInput,
  captchaAttempts: CaptchaAttemptTelemetry[],
  runtime: { proxyMode: boolean }
): Sprint500RegistrationExecutorOptions {
  const captchaConfig = input.captchaConfig
    ? {
        ...input.captchaConfig,
        onAttempt: (attempt: CaptchaAttemptTelemetry) => {
          captchaAttempts.push({ ...attempt });
          input.captchaConfig?.onAttempt?.(attempt);
        }
      }
    : undefined;
  return {
    headless: input.headless,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    navigationTimeoutMs: input.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    typingDelayMs: input.typingDelayMs,
    successTimeoutMs: input.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS,
    captchaTimeoutMs: input.captchaTimeoutMs,
    emailActivationTimeoutMs: input.emailActivationTimeoutMs,
    emailActivationPollIntervalMs: input.emailActivationPollIntervalMs,
    emailActivationBridge: input.emailActivationBridge,
    errorArtifactsEnabled: input.errorArtifactsEnabled,
    errorArtifactsDir: input.errorArtifactsDir,
    errorArtifactTimeoutMs: input.errorArtifactTimeoutMs,
    captchaConfig,
    existingAccountRecoveryEnabled: input.existingAccountRecoveryEnabled,
    existingAccountRecoveryDiscoveryEnabled: !runtime.proxyMode
  };
}

function shouldRetryRegistrationThroughProxy(
  error: string | null,
  errorClass: Sprint500RegistrationErrorClass | null
) {
  if (errorClass !== "network") return false;
  const text = (error ?? "").toLowerCase();
  if (/captcha|capmonster|capguru|email_activation|selector|locator|registration_form_invalid/.test(text)) return false;
  if (/certificate|cert_|ssl|tls|interrupted by another navigation/.test(text)) return false;
  return /registration_access_blocked|http[_ ]?(?:403|429|451)|geo.?block|region.?block|access denied|forbidden|net::|econn|enotfound|dns|socket|connection|chrome-error|navigation failed/.test(
    text
  );
}

function normalizeConcurrency(input: number | undefined, candidateCount: number) {
  if (candidateCount <= 0) return 0;
  const requested = input ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(requested) || requested < 1) throw new Error("concurrency must be a positive integer");
  return Math.min(requested, MAX_CONCURRENCY, candidateCount);
}

function buildStats(
  results: Sprint500RegistrationTaskResult[],
  totalDurationMs: number,
  concurrency: number
): Sprint500RegistrationStats {
  const failed = results.filter((result) => !result.success);
  return {
    total: results.length,
    attempted: results.filter((result) => result.errorClass !== "session_unavailable").length,
    successful: results.filter((result) => result.success).length,
    failed: failed.length,
    timeoutFailures: failed.filter((result) => result.errorClass === "timeout").length,
    selectorFailures: failed.filter((result) => result.errorClass === "selector").length,
    validationFailures: failed.filter((result) => result.errorClass === "validation").length,
    networkFailures: failed.filter((result) => result.errorClass === "network").length,
    sessionUnavailable: failed.filter((result) => result.errorClass === "session_unavailable").length,
    otherFailures: failed.filter((result) => result.errorClass === "other").length,
    totalDurationMs,
    concurrency
  };
}

export function classifyRegistrationError(error: string | null): Sprint500RegistrationErrorClass {
  const text = (error ?? "").toLowerCase();
  if (!text) return "other";
  if (/registration_success_unverified|registration submit (?:changed|completed)|email_activation_/.test(text)) return "other";
  if (
    /captcha|capmonster|capguru/.test(text) &&
    /timeout|timed out|deadline|error_service_not_available|error_proxy_read_timeout/.test(text) &&
    !/error_googlekey|sitekey.*(?:missing|invalid)|contract.*unavailable/.test(text)
  ) {
    return "timeout";
  }
  if (/registration_form_invalid|runtime_captcha_detected|registration_field_type_mismatch|captcha|capmonster|capguru|googlekey/.test(text)) {
    return "validation";
  }
  if (/selector|locator|field is disabled|submit control is disabled|waitfor|visible/.test(text)) return "selector";
  if (/admissionstatus|source must be detected|blockers|captchadetected|botchallengedetected|registrationmap|session\./.test(text)) return "validation";
  if (
    /registration_access_blocked|http[_ ]?(?:403|429|451)|geo.?block|region.?block|access denied|forbidden|net::|econn|enotfound|socket|proxy|tunnel|dns|ssl|certificate|connection|navigation failed|chrome-error|interrupted by another navigation/.test(
      text
    )
  ) {
    return "network";
  }
  if (/timeout|timed out|navigation timeout|deadline/.test(text)) return "timeout";
  return "other";
}

export function decideRegistrationFailure(
  result: Sprint500RegistrationResult,
  captchaAttempts: CaptchaAttemptTelemetry[] = []
): RegistrationFailureDecision | null {
  return decideSprint500RegistrationFailure({ result, captchaAttempts });
}

function registrationErrorClass(
  result: Sprint500RegistrationResult,
  decision: RegistrationFailureDecision | null,
  captchaAttempts: CaptchaAttemptTelemetry[]
): Sprint500RegistrationErrorClass {
  if (decision?.failureClass === "resource") return "session_unavailable";
  if (decision?.failureClass === "form_contract") {
    return classifyRegistrationError(result.error) === "selector"
      ? "selector"
      : "validation";
  }
  if (decision?.failureClass === "transport") {
    const error = (result.error ?? "").toLowerCase();
    if (/net::|econn|enotfound|dns|socket|connection|http[_ ]?(?:403|429|451)|access denied|forbidden/.test(error)) {
      return "network";
    }
    return /timeout|timed out|deadline/.test(error) ? "timeout" : "network";
  }
  if (decision?.failureClass === "provider") {
    return captchaAttempts.some((attempt) =>
      attempt.status === "failed" && ["timeout", "network", "rate_limited"].includes(attempt.classification)
    )
      ? "timeout"
      : "validation";
  }
  return classifyRegistrationError(result.error);
}

function registrationDecisionReason(error: string, fallback: string) {
  const match = error.match(
    /(?:activation_poll_(?:timeout|failed):)?imap_(?:network_timeout|network_failed)|registration_(?:form|email|password|submit)_not_found|password_reset_surface_not_found|runtime_captcha_detected|session_unavailable|fresh_pool_exhausted|site_leased|prior_credential_blocked|password_provision_failed/
  );
  return match?.[0] ?? fallback;
}

function syntheticResult(input: {
  candidate: Sprint500ReadyNoCaptchaCandidate | undefined;
  candidateIndex: number;
  proxyIndex: number | null;
  sessionIndex: number | null;
  error: string;
  errorClass: Sprint500RegistrationErrorClass;
  captchaAttempts: CaptchaAttemptTelemetry[];
}): Sprint500RegistrationTaskResult {
  return {
    success: false,
    error: input.error,
    registrationUrl: input.candidate?.registrationMap?.registrationUrl ?? "",
    currentUrl: null,
    durationMs: 0,
    filledFields: [],
    checkedCheckboxes: [],
    successSignal: null,
    captcha: null,
    emailActivation: null,
    errorArtifact: null,
    submitAttempted: false,
    warnings: [],
    candidateIndex: input.candidateIndex,
    domain: input.candidate?.domain ?? null,
    proxyIndex: input.proxyIndex,
    networkPath: input.candidate?.requiresProxy === true ? "proxy" : "direct",
    sessionIndex: input.sessionIndex,
    errorClass: input.errorClass,
    captchaAttempts: input.captchaAttempts,
    failureDecision: {
      failureClass: input.errorClass === "session_unavailable" ? "resource" : "transport",
      retryable: true,
      nextAction: "technical_retry",
      submitSafety: "no_submit_observed",
      reason: registrationDecisionReason(input.error.toLowerCase(), input.errorClass)
    }
  };
}
