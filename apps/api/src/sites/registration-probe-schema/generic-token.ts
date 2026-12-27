import { selectCaptchaProviderRoute } from "@veriflow/shared";
import type { GenericExactTokenCaptchaRegistrationContract, GenericTokenCaptchaKind } from "../generic-registration-contract-backfill";
import { nonRetryableStagesFrom } from "./forum-shared";
import { isRecentIsoTimestamp, sameExactRegistrationPage } from "./hcaptcha";
import { record, array, stringValue, exactSelector, exactTokenSubmitControlSelector, type Step } from "./primitives";

/**
 * Compiles only the fresh, typed generic v2 contract emitted by the GET-only
 * observer. There is deliberately no selector inference, required-field
 * guessing or post-submit retry in this lane: one widget solve is followed
 * immediately by one exact submit click.
 */
export function buildGenericExactTokenCaptchaRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  contract: GenericExactTokenCaptchaRegistrationContract
): Record<string, unknown> | null {
  if (!analysis || !registrationMap || record(analysis.registrationProbe)) return null;
  const fields = record(registrationMap.fields);
  const capabilities = record(analysis.capabilities);
  const submit = record(registrationMap.submit);
  const registrationUrl = stringValue(registrationMap.registrationUrl);
  const formSelector = exactGenericFormSelector(contract.formSelector);
  const emailSelector = exactGenericInputSelector(contract.emailSelector);
  const passwordSelector = exactGenericInputSelector(contract.passwordSelector);
  const confirmationSelector = contract.passwordConfirmationSelector === null
    ? null
    : exactGenericInputSelector(contract.passwordConfirmationSelector);
  const usernameSelector = contract.usernameSelector === null
    ? null
    : exactGenericInputSelector(contract.usernameSelector);
  const requiredCheckboxSelectors = exactGenericCheckboxSelectors(contract.requiredCheckboxSelectors);
  const submitSelector = exactTokenSubmitControlSelector(contract.submitSelector);
  const captcha = exactGenericTokenCaptchaContract(contract, formSelector);
  if (
    !registrationUrl ||
    !formSelector ||
    !emailSelector ||
    !passwordSelector ||
    !submitSelector ||
    !captcha ||
    requiredCheckboxSelectors === null ||
    !sameExactRegistrationPage(registrationUrl, contract.registrationUrl) ||
    !sameExactRegistrationPage(contract.observedUrl, contract.registrationUrl) ||
    !isSameOriginNonAuthenticationUrl(contract.formAction, contract.registrationUrl) ||
    !isSameOriginNonAuthenticationUrl(contract.publicSurfaceExampleUrl, contract.registrationUrl) ||
    exactSelector(fields?.email) !== emailSelector ||
    exactSelector(fields?.password) !== passwordSelector ||
    exactOptionalSelector(fields?.passwordConfirmation) !== confirmationSelector ||
    exactOptionalSelector(fields?.username) !== usernameSelector ||
    submit?.selector !== submitSelector ||
    capabilities?.registrationFormDetected !== true ||
    capabilities?.captchaDetected !== true ||
    capabilities?.botChallengeDetected === true ||
    capabilities?.unsupportedRequiredFieldDetected === true ||
    !hasOnlyCaptchaManualReviewBlocker(registrationMap.blockers)
  ) return null;

  const captchaExecution = tokenCaptchaExecutionMetadata(captcha.kind);
  if (!captchaExecution) return null;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: formSelector, timeoutMs: 15_000 },
    {
      action: "manualReviewIfSelector",
      selector: unsupportedGenericTokenCaptchaOrBotSelector(captcha.kind),
      message: "Registration form changed or contains an unsupported CAPTCHA or bot wall",
      timeoutMs: 1_500,
      errorType: "captcha"
    }
  ];
  if (usernameSelector) steps.push({ action: "fill", selector: `${formSelector} ${usernameSelector}`, value: "{{uniqueUsername}}" });
  steps.push(
    { action: "fill", selector: `${formSelector} ${emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${formSelector} ${passwordSelector}`, value: "{{sitePassword}}" }
  );
  if (confirmationSelector) steps.push({ action: "fill", selector: `${formSelector} ${confirmationSelector}`, value: "{{sitePassword}}" });
  for (const selector of requiredCheckboxSelectors) {
    steps.push({ action: "check", selector: `${formSelector} ${selector}`, checked: true });
  }
  steps.push(tokenCaptchaSolveStep(captcha, captchaExecution.primaryProvider));
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: `${formSelector} ${submitSelector}` },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    { action: "registrationCheckpoint", registrationUrl: contract.registrationUrl, timeoutMs: 60_000, allowLoginAfterRegistration: true, allowRegistrationRepair: false },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 30_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-generic-token-captcha" }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_exact_token_captcha_registration_v3",
    registrationMapVersion: registrationMap.version,
    captchaExecution,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

function exactGenericTokenCaptchaContract(
  contract: GenericExactTokenCaptchaRegistrationContract,
  formSelector: string | null
) {
  const token = contract.tokenCaptcha;
  if (
    !formSelector ||
    token.version !== 1 ||
    !isGenericTokenCaptchaKind(token.kind) ||
    token.observedAt !== contract.observedAt ||
    !isRecentIsoTimestamp(contract.observedAt, 5 * 60_000)
  ) return null;
  const expected = genericTokenCaptchaSelectors(formSelector, token.kind);
  if (
    expected.length === 0 ||
    !/^[A-Za-z0-9_-]{6,256}$/.test(token.siteKey) ||
    !expected.some((selectors) =>
      token.siteKeySelector === selectors.siteKeySelector &&
      token.responseSelector === selectors.responseSelector
    ) ||
    !/^[a-f0-9]{16}$/i.test(token.formHash)
  ) return null;
  if (token.kind === "recaptcha_v3") {
    if (!token.action || !/^[A-Za-z0-9_.:-]{1,100}$/.test(token.action)) return null;
  } else if (token.action !== undefined) return null;
  if (token.kind === "recaptcha_v2_enterprise") {
    if (token.enterprise !== true) return null;
  } else if (token.kind !== "recaptcha_v3" && token.enterprise !== undefined) return null;
  return token;
}

function genericTokenCaptchaSelectors(formSelector: string, kind: GenericTokenCaptchaKind) {
  if (kind === "turnstile") return [{
    siteKeySelector: `${formSelector} .cf-turnstile[data-sitekey]`,
    responseSelector: `${formSelector} input[name='cf-turnstile-response']`
  }, {
    siteKeySelector: `${formSelector} iframe[src*='turnstile'][src*='sitekey=']`,
    responseSelector: `${formSelector} input[name='cf-turnstile-response']`
  }];
  if (kind === "hcaptcha") return [{
    siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
    responseSelector: `${formSelector} textarea[name='h-captcha-response']`
  }, {
    siteKeySelector: `${formSelector} iframe[src*='hcaptcha.com'][src*='sitekey=']`,
    responseSelector: `${formSelector} textarea[name='h-captcha-response']`
  }];
  if (kind === "recaptcha_v3") return [{
    siteKeySelector: "script[src*='recaptcha'][src*='render=']",
    responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
  }];
  return [{
    siteKeySelector: `${formSelector} .g-recaptcha[data-sitekey]`,
    responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
  }, {
    siteKeySelector: `${formSelector} iframe[src*='recaptcha'][src*='anchor'][src*='k=']`,
    responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
  }];
}

function tokenCaptchaExecutionMetadata(kind: GenericTokenCaptchaKind) {
  const route = selectCaptchaProviderRoute(kind);
  if (!route.primary) return null;
  return {
    kind,
    primaryProvider: route.primary,
    ...(route.fallback ? { fallbackProvider: route.fallback } : {})
  };
}

function tokenCaptchaSolveStep(
  token: GenericExactTokenCaptchaRegistrationContract["tokenCaptcha"],
  provider: string
): Step {
  if (token.kind === "turnstile") {
    return {
      action: "solveTurnstile",
      siteKey: token.siteKey,
      siteKeySelector: token.siteKeySelector,
      responseSelector: token.responseSelector,
      provider,
      timeoutMs: 120_000,
      pollIntervalMs: 1_000
    };
  }
  return {
    action: "solveCaptcha",
    kind: token.kind,
    siteKey: token.siteKey,
    siteKeySelector: token.siteKeySelector,
    responseSelector: token.responseSelector,
    provider,
    timeoutMs: 120_000,
    pollIntervalMs: 1_000
  };
}

function unsupportedGenericTokenCaptchaOrBotSelector(kind: GenericTokenCaptchaKind) {
  const unsupportedTokenSelectors = kind === "turnstile"
    ? [".g-recaptcha", "textarea[name='g-recaptcha-response']", ".h-captcha", "textarea[name='h-captcha-response']"]
    : kind === "hcaptcha"
      ? [".g-recaptcha", "textarea[name='g-recaptcha-response']", ".cf-turnstile", "input[name='cf-turnstile-response']"]
      : kind === "recaptcha_v3"
        ? [".g-recaptcha", ".h-captcha", "textarea[name='h-captcha-response']", ".cf-turnstile", "input[name='cf-turnstile-response']"]
        : [".h-captcha", "textarea[name='h-captcha-response']", ".cf-turnstile", "input[name='cf-turnstile-response']"];
  return [
    ...unsupportedTokenSelectors,
    "[class*='bot-challenge' i]",
    "[id*='bot-challenge' i]",
    "*:text-is('Performing security verification')",
    "*:text-is('Verify you are human')",
    "*:text-is('Checking your browser')",
    "*:text-is('Just a moment')"
  ].join(", ");
}

function exactGenericFormSelector(input: unknown) {
  const selector = stringValue(input);
  return selector && /^form(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[name="[A-Za-z][A-Za-z0-9_-]{0,80}"\])$/.test(selector) ? selector : null;
}

function exactGenericInputSelector(input: unknown) {
  const selector = stringValue(input);
  return selector && isExactGenericInputSelector(selector) ? selector : null;
}

function exactOptionalSelector(input: unknown) {
  return input === undefined || input === null ? null : exactSelector(input);
}

function exactGenericCheckboxSelectors(input: unknown): string[] | null {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null;
  const selectors = input.map((selector) => typeof selector === "string" ? selector.trim() : "");
  return selectors.every((selector) => isExactGenericInputNameSelector(selector)) ? selectors : null;
}

function isExactGenericInputSelector(selector: string) {
  return /^input#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(selector) || isExactGenericInputNameSelector(selector);
}

function isExactGenericInputNameSelector(selector: string) {
  return /^input\[name='[A-Za-z][A-Za-z0-9_-]{0,80}'\]$/.test(selector);
}

function isGenericTokenCaptchaKind(input: unknown): input is GenericTokenCaptchaKind {
  return ["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"].includes(String(input));
}

function hasOnlyCaptchaManualReviewBlocker(input: unknown) {
  const blockers = array(input).map(record);
  const manualReview = blockers.filter((blocker) => blocker?.severity === "manual_review");
  return manualReview.length > 0 &&
    manualReview.every((blocker) => blocker?.type === "captcha");
}

function isSameOriginNonAuthenticationUrl(input: unknown, registrationUrl: string) {
  const value = stringValue(input);
  try {
    const url = value ? new URL(value) : null;
    const registration = new URL(registrationUrl);
    return Boolean(
      url &&
      url.origin === registration.origin &&
      !url.hash &&
      !/(?:^|\/)(?:login|log-in|signin|sign-in|oauth|authorize|password|reset)(?:\/|$)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}
