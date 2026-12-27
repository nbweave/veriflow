import { selectCaptchaProviderRoute } from "@veriflow/shared";
import { record, array, stringValue, type Step } from "./primitives";

interface ExactHcaptchaRegistrationContract {
  siteKey: string;
  siteKeySelector: string;
  responseSelector: string;
}

/**
 * hCaptcha is deliberately opt-in. A generic "captcha" signal, a page text
 * match, or a loose `.h-captcha` selector must never spend provider balance
 * or submit a registration. The contract is written only after browser
 * preflight recorded one current hCaptcha widget for the exact form.
 *
 * `browserProxyMode` is retained as observer evidence, but it never grants
 * execution by itself. The centralized compatibility policy must also expose
 * a compatible token provider; otherwise compilation returns null and the
 * candidate remains manual/provider-blocked without a paid HTTP request.
 */
export function exactHcaptchaRegistrationContract(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  formSelector: string
): ExactHcaptchaRegistrationContract | null {
  const contract = record(registrationMap?.hcaptcha);
  const capabilities = record(analysis?.capabilities);
  const preflight = record(analysis?.learningPreflight);
  if (
    !contract ||
    contract.kind !== "hcaptcha" ||
    contract.contractVersion !== "exact_registration_v1" ||
    contract.browserProxyMode !== "proxyless_required" ||
    capabilities?.captchaDetected !== true ||
    capabilities?.botChallengeDetected === true ||
    !isFreshCaptchaDeferredPreflight(preflight)
  ) return null;

  const observedUrl = stringValue(contract.observedUrl);
  const observedAt = stringValue(contract.observedAt);
  const siteKey = stringValue(contract.siteKey);
  const siteKeySelector = stringValue(contract.siteKeySelector);
  const responseSelector = stringValue(contract.responseSelector);
  if (
    !observedUrl ||
    !observedAt ||
    !siteKey ||
    !siteKeySelector ||
    !responseSelector ||
    contract.formSelector !== formSelector ||
    !sameExactRegistrationPage(observedUrl, registrationUrl) ||
    !isFreshHcaptchaObservation(observedAt) ||
    !/^[A-Za-z0-9_-]{6,256}$/.test(siteKey) ||
    siteKeySelector !== `${formSelector} .h-captcha[data-sitekey]` ||
    responseSelector !== `${formSelector} textarea[name='h-captcha-response']`
  ) return null;

  const blockers = array(registrationMap?.blockers).map(record);
  if (
    !blockers.some((blocker) => blocker?.type === "captcha") ||
    blockers.some((blocker) => blocker?.severity === "manual_review" && blocker.type !== "captcha")
  ) return null;

  return { siteKey, siteKeySelector, responseSelector };
}

export function hasExactHcaptchaRegistrationContract(registrationMap: Record<string, unknown> | null) {
  const contract = record(registrationMap?.hcaptcha);
  return contract?.kind === "hcaptcha" && contract.contractVersion === "exact_registration_v1";
}

function isFreshCaptchaDeferredPreflight(preflight: Record<string, unknown> | null) {
  if (
    preflight?.version !== 1 ||
    preflight.strategyVersion !== 2 ||
    preflight.status !== "terminal_blocked" ||
    preflight.reason !== "CAPTCHA deferred by deterministic non-CAPTCHA policy" ||
    !array(preflight.signals).includes("captcha")
  ) return false;
  return isRecentIsoTimestamp(stringValue(preflight.checkedAt), 24 * 60 * 60_000);
}

function isFreshHcaptchaObservation(value: string) {
  return isRecentIsoTimestamp(value, 24 * 60 * 60_000);
}

export function isRecentIsoTimestamp(value: string | null, maxAgeMs: number) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const age = Date.now() - date.getTime();
  return age >= 0 && age <= maxAgeMs;
}

export function sameExactRegistrationPage(leftInput: string, rightInput: string) {
  try {
    const left = new URL(leftInput);
    const right = new URL(rightInput);
    return (
      left.protocol === right.protocol &&
      left.host === right.host &&
      left.pathname === right.pathname &&
      left.search === right.search &&
      !left.hash &&
      !right.hash
    );
  } catch {
    return false;
  }
}

export function hcaptchaSolveStep(contract: ExactHcaptchaRegistrationContract, primaryProvider: string): Step {
  return {
    action: "solveCaptcha",
    kind: "hcaptcha",
    siteKey: contract.siteKey,
    siteKeySelector: contract.siteKeySelector,
    responseSelector: contract.responseSelector,
    // Provider eligibility and order are resolved centrally before this step
    // is compiled. Unsupported hCaptcha never reaches this constructor.
    provider: primaryProvider,
    timeoutMs: 120_000,
    pollIntervalMs: 1_000
  };
}

export function hcaptchaExecutionMetadata() {
  const route = selectCaptchaProviderRoute("hcaptcha");
  if (!route.primary) return null;
  return {
    kind: "hcaptcha",
    primaryProvider: route.primary,
    ...(route.fallback ? { fallbackProvider: route.fallback } : {}),
    browserProxyMode: "proxyless_required"
  };
}
