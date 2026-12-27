import type { RegistrationOutcomeEvidence, RegistrationOutcomeCookieSignals } from "../registration-outcome-analyzer";
import type { PostRegistrationAuthEvidence } from "../post-registration-auth-analyzer";
import type { TokenCaptchaKind } from "../../captcha-client";
import type { Locator, Page } from "playwright";

export const AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR = [
  "iframe[src*='captcha']",
  "iframe[src*='challenges.cloudflare.com']",
  ".captcha",
  ".cf-turnstile",
  "[class*='captcha' i]",
  "[id*='captcha' i]",
  "input[name='cf-turnstile-response']",
  "body:has-text('Performing security verification')",
  "body:has-text('Verify you are human')",
  "body:has-text('Checking your browser')",
  "body:has-text('Just a moment')"
].join(", ");


/**
 * An immutable login-form observation captured by the API's anonymous
 * GET-only lane.  It is intentionally not a general selector recipe: the
 * worker validates every field again against the current document before it
 * types a credential or presses the one recorded submit control.
 */
export type ExactObservedAuthenticatedLoginContract = {
  version: 1;
  kind: "authenticated_login_observed_v1";
  loginEntryUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  formAction: string;
  identifierSelector: string;
  identifierKind: "email" | "username" | "username_or_email";
  passwordSelector: string;
  submitSelector: string;
};


export interface PlacementRecipe {
  version?: 2;
  placementType?: string;
  fingerprint?: string;
  source?: string;
  confidence?: number;
  registrationUrls?: string[];
  loginUrls?: string[];
  editUrls?: string[];
  contentSubmitUrls?: string[];
  submitUrls?: string[];
  submitPaths?: string[];
  publicUrlExamples?: string[];
  avoidUrls?: string[];
  avoidPaths?: string[];
  titleSelectors?: string[];
  descriptionSelectors?: string[];
  linkSelectors?: string[];
  submitSelectors?: string[];
  publicPathHints?: string[];
  publicUrlPattern?: string;
  domainAliases?: string[];
  requiresEmail?: boolean;
  captchaKinds?: string[];
  avoidSelectors?: string[];
  fieldSelectors?: {
    title?: string[];
    bio?: string[];
    website?: string[];
    content?: string[];
  };
}


export interface RegistrationProbeEvidence {
  registrationOutcome?: RegistrationOutcomeEvidence;
  postRegistrationAuth?: PostRegistrationAuthEvidence;
  url: string;
  title: string;
  fields: Array<{
    selector: string;
    tag: string;
    type: string;
    name: string;
    label: string;
    placeholder: string;
    required?: boolean;
    accept?: string;
    options?: Array<{ value: string; label: string; disabled: boolean; selected: boolean }>;
  }>;
  navigation: Array<{ selector: string; text: string; href?: string }>;
  captchaChallenges?: Array<{
    kind: TokenCaptchaKind;
    siteKeySelector: string;
    responseSelector: string;
  }>;
  contracts?: {
    woWonderFeed?: {
      formSelector: "#publisher-box-focus";
      textareaSelector: "textarea[name='postText']";
      submitSelector: "button#publisher-button";
      submitLabel: "Share" | "Post";
      submitType: "button";
    };
  };
}


export interface PlaywrightStepLimits {
  remainingMs?: number;
}


export const SAME_SITE_PREWRITE_ACTIONS = new Set<string>([
  "fill",
  "fillIfVisible",
  "fillIfEmpty",
  "fillRequiredTextFields",
  "fillOssnRegistrationBirthdate",
  "completeMybbRegistrationAgreement",
  "answerMybbSimpleSecurityQuestion",
  "setContent",
  "setHtml",
  "selectOption",
  "selectOptionIfVisible",
  "authenticateWithAssignedCredentials",
  "solveTurnstile",
  "solveCaptcha",
  "solveImageCaptcha",
  "solveExtendedCaptcha",
  "fillEmailVerificationCode",
  "completeWoWonderEmailActivation",
  "completeWoWonderPasswordRecovery",
  "submitWoWonderFeedPost",
  "fillTinyMceEditor",
  "fillMappedReadBlogTags",
  "discoverAndFillProfilePlacement",
  "followPlacementInstructions"
]);


export const NAVIGATION_CAPABLE_ACTIONS = new Set<string>([
  "goto",
  "gotoIfSelectorMissing",
  "click",
  "clickIfVisible",
  "submitForm",
  "press",
  "selectOption",
  "selectOptionIfVisible",
  "waitForURL",
  "registrationCheckpoint",
  "verifyFreshAuthenticatedSession",
  "authenticateWithAssignedCredentials",
  "openAuthenticatedNavigation",
  "discoverAuthenticatedProfileEditor",
  "openCareerPortalAOwnedCompany",
  "openDleProfileEdit",
  "submitDleRegistration",
  "submitDleProfile",
  "openPhpBb2PublicProfileByUsername",
  "submitWoWonderFeedPost",
  "waitForEmailLink",
  "openEmailLinkIfAvailable",
  "completeWoWonderEmailActivation",
  "completeWoWonderPasswordRecovery",
  "discoverAndFillProfilePlacement",
  "followPlacementInstructions"
]);


/** Only one explicit integer expression is accepted; no guessing or LLM. */
export function solveMybbSimpleSecurityArithmeticQuestion(input: string): string | null {
  const text = input.replace(/\s+/g, " ").trim().toLowerCase();
  const matches = [...text.matchAll(/(?:what\s+(?:is|does)|calculate|solve)\s+(\d{1,3})\s*(\+|-|\*|x|×|\/|÷|plus|minus|times|multiplied by|divided by)\s*(\d{1,3})(?:\s*(?:equal|equals|=))?\s*\??/g)];
  if (matches.length !== 1) return null;
  const [, leftRaw, operatorRaw, rightRaw] = matches[0]!;
  const left = Number(leftRaw);
  const right = Number(rightRaw);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  const operator = operatorRaw!.replace(/\s+/g, " ");
  let result: number;
  if (["+", "plus"].includes(operator)) result = left + right;
  else if (["-", "minus"].includes(operator)) result = left - right;
  else if (["*", "x", "×", "times", "multiplied by"].includes(operator)) result = left * right;
  else if (["/", "÷", "divided by"].includes(operator) && right !== 0 && left % right === 0) result = left / right;
  else return null;
  return Number.isSafeInteger(result) && result >= 0 && result <= 1_000_000 ? String(result) : null;
}


export async function constrainRegistrationFillValue(locator: Locator, valueTemplate: string, value: string) {
  if (!valueTemplate.includes("{{uniqueUsername}}") || value.length < 2) return value;
  const evaluate = (locator as { evaluate?: Locator["evaluate"] }).evaluate;
  if (!evaluate) return value;
  const rawConstraints = await evaluate
      .call(locator, (element) => {
        if (!(element instanceof HTMLInputElement)) return null;
        const isNodeBbRegistration =
          document.body.classList.contains("page-register") &&
          Boolean(document.querySelector('script[src*="/assets/src/client/register.js"]'));
        let maxLength = element.maxLength > 0 ? element.maxLength : 0;
        const patternLimit = element.pattern.match(/\{\d+,\s*(\d+)\}/)?.[1];
        if (!maxLength && patternLimit) maxLength = Number(patternLimit);
        if (!maxLength && isNodeBbRegistration) maxLength = 16;
        if (!maxLength) maxLength = 15;
        return {
          maxLength,
          minLength: element.minLength > 0 ? element.minLength : 0,
          pattern: element.pattern || ""
        };
      })
      .catch(() => null) as { maxLength?: number; minLength?: number; pattern?: string } | number | null;
  const constraints = typeof rawConstraints === "number" ? { maxLength: rawConstraints } : rawConstraints;
  const maxLength = Number(constraints?.maxLength ?? 0);
  if (!Number.isInteger(maxLength) || maxLength < 2) return value;
  const suffixLength = Math.min(8, Math.max(1, maxLength - 1));
  const shortened = value.length > maxLength
    ? `${value.slice(0, maxLength - suffixLength)}${value.slice(-suffixLength)}`
    : value;
  const pattern = constraints?.pattern?.trim();
  if (!pattern) return shortened;

  const digitLetters = "abcdefghij";
  const mapped = shortened.replace(/\d/g, (digit) => digitLetters[Number(digit)] ?? "a");
  const alpha = mapped.replace(/[^a-z]/gi, "");
  const suffix = (alpha.slice(-8) || "account").toLowerCase();
  const candidates = [
    shortened,
    mapped.replace(/[_-]+/g, ""),
    alpha,
    alpha.toLowerCase(),
    `Alex${suffix}`,
    `Alex ${suffix}`,
    `alex${suffix}`
  ].map((candidate) => candidate.slice(0, maxLength));
  const minLength = Number(constraints?.minLength ?? 0);
  try {
    const matcher = new RegExp(`^(?:${pattern})$`);
    return candidates.find((candidate) => candidate.length >= minLength && matcher.test(candidate)) ?? shortened;
  } catch {
    return shortened;
  }
}


export async function serializeCaptchaCookies(page: Page): Promise<string | undefined> {
  try {
    const cookies = await page.context().cookies(page.url());
    const serialized = cookies
      .filter((cookie) => cookie.name && !/[;\r\n]/.test(cookie.name) && !/[\r\n]/.test(cookie.value))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    return serialized || undefined;
  } catch {
    // CAPTCHA solving must still work for browser adapters that do not expose
    // a cookie-capable Playwright context.
    return undefined;
  }
}


export function addResolvedRecipeUrl(candidates: Set<string>, baseUrl: URL, rawUrl: string) {
  try {
    candidates.add(new URL(rawUrl, baseUrl.origin).toString());
  } catch {
    // Ignore invalid instruction URLs.
  }
}


export function safeUrl(rawUrl: string | undefined) {
  try {
    return rawUrl ? new URL(rawUrl) : null;
  } catch {
    return null;
  }
}


export async function injectCaptchaToken(
  page: Page,
  kind: TokenCaptchaKind,
  responseSelector: string | undefined,
  token: string
) {
  await page.evaluate(
    ({ selector, value, captchaKind }) => {
      const selectorByKind: Record<string, string[]> = {
        turnstile: ['input[name="cf-turnstile-response"]', 'textarea[name="cf-turnstile-response"]'],
        recaptcha_v2: ['textarea[name="g-recaptcha-response"]', 'input[name="g-recaptcha-response"]'],
        recaptcha_v2_enterprise: ['textarea[name="g-recaptcha-response"]', 'input[name="g-recaptcha-response"]'],
        recaptcha_v3: [
          'textarea[name="g-recaptcha-response"]',
          'input[name="g-recaptcha-response"]',
          'input[type="hidden"][name*="recaptcha" i]',
          'input[type="hidden"][id*="recaptcha" i]'
        ],
        hcaptcha: ['textarea[name="h-captcha-response"]', 'input[name="h-captcha-response"]', 'textarea[name="g-recaptcha-response"]', 'input[name="g-recaptcha-response"]']
      };
      const selectors = selector ? [selector] : selectorByKind[captchaKind] ?? [];
      const responseFields = new Set<HTMLInputElement | HTMLTextAreaElement>();
      for (const candidateSelector of selectors) {
        let matches: Element[];
        try {
          matches = Array.from(document.querySelectorAll(candidateSelector));
        } catch {
          throw new Error("CAPTCHA response selector is invalid");
        }
        for (const candidate of matches) {
          if (!(candidate instanceof HTMLInputElement) && !(candidate instanceof HTMLTextAreaElement)) {
            throw new Error("CAPTCHA response selector does not identify an input field");
          }
          responseFields.add(candidate);
        }
      }
      if (responseFields.size > 1) throw new Error("CAPTCHA response selector is ambiguous");
      let [responseField] = responseFields;

      if (captchaKind === "recaptcha_v3") {
        type RecaptchaApi = {
          execute?: (...args: unknown[]) => Promise<string> | string;
          enterprise?: RecaptchaApi;
        };
        const browserWindow = window as typeof window & { grecaptcha?: RecaptchaApi };
        let executePatched = false;
        for (const api of [browserWindow.grecaptcha, browserWindow.grecaptcha?.enterprise]) {
          if (!api || typeof api.execute !== "function") continue;
          api.execute = async () => value;
          executePatched = true;
        }
        if (!responseField && executePatched) {
          const generated = document.createElement("textarea");
          generated.name = "g-recaptcha-response";
          generated.hidden = true;
          (document.querySelector("form") ?? document.body).append(generated);
          responseField = generated;
        }
      }

      if (!responseField && ["recaptcha_v2", "recaptcha_v2_enterprise"].includes(captchaKind)) {
        const forms = Array.from(document.querySelectorAll("form"));
        if (forms.length === 1) {
          const generated = document.createElement("textarea");
          generated.name = "g-recaptcha-response";
          generated.hidden = true;
          forms[0]!.append(generated);
          responseField = generated;
        }
      }

      if (!responseField) throw new Error("CAPTCHA response field was not found");
      setValue(responseField, value);

      if (captchaKind === "turnstile") {
        const browserWindow = window as typeof window & {
          turnstile?: { getResponse?: (...args: unknown[]) => string | undefined };
        };
        const turnstile = browserWindow.turnstile;
        if (turnstile && typeof turnstile.getResponse === "function") {
          const getResponse = turnstile.getResponse.bind(turnstile);
          turnstile.getResponse = (...args: unknown[]) => getResponse(...args) || value;
        }
      }

      if (["recaptcha_v2", "recaptcha_v2_enterprise"].includes(captchaKind)) {
        type RecaptchaApi = { getResponse?: (...args: unknown[]) => string | undefined; enterprise?: RecaptchaApi };
        const browserWindow = window as typeof window & { grecaptcha?: RecaptchaApi };
        for (const api of [browserWindow.grecaptcha, browserWindow.grecaptcha?.enterprise]) {
          if (!api || typeof api.getResponse !== "function") continue;
          const getResponse = api.getResponse.bind(api);
          api.getResponse = (...args: unknown[]) => getResponse(...args) || value;
        }
      }

      if (captchaKind === "hcaptcha") {
        type HcaptchaApi = { getResponse?: (...args: unknown[]) => string | undefined };
        const browserWindow = window as typeof window & { hcaptcha?: HcaptchaApi };
        if (browserWindow.hcaptcha && typeof browserWindow.hcaptcha.getResponse === "function") {
          const getResponse = browserWindow.hcaptcha.getResponse.bind(browserWindow.hcaptcha);
          browserWindow.hcaptcha.getResponse = (...args: unknown[]) => getResponse(...args) || value;
        }
      }

      function setValue(element: HTMLInputElement | HTMLTextAreaElement, nextValue: string) {
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (nativeSetter) nativeSetter.call(element, nextValue);
        else element.value = nextValue;
      }
    },
    { selector: responseSelector, value: token, captchaKind: kind }
  );
}


export async function pageContainsValue(page: Page, expected: string) {
  if (!expected) return true;
  const evaluate = (page as {
    evaluate?: (callback: (needle: string) => boolean, expected: string) => Promise<boolean>;
  }).evaluate;
  if (!evaluate) return false;
  return evaluate
    .call(page, (needle) => {
      const includesNeedle = (value: unknown) => typeof value === "string" && value.includes(needle);
      const sameHttpDestination = (value: unknown) => {
        if (typeof value !== "string") return false;
        try {
          const expectedUrl = new URL(needle);
          const actualUrl = new URL(value, document.baseURI);
          if (
            ![expectedUrl.protocol, actualUrl.protocol].every((protocol) => protocol === "http:" || protocol === "https:") ||
            expectedUrl.username ||
            expectedUrl.password ||
            actualUrl.username ||
            actualUrl.password
          ) return false;
          return (
            actualUrl.hostname.toLowerCase() === expectedUrl.hostname.toLowerCase() &&
            actualUrl.port === expectedUrl.port &&
            (actualUrl.pathname.replace(/\/$/, "") || "/") === (expectedUrl.pathname.replace(/\/$/, "") || "/") &&
            actualUrl.search === expectedUrl.search
          );
        } catch {
          return false;
        }
      };
      const documentText = [document.body?.innerText, document.body?.textContent, document.documentElement?.textContent];
      if (documentText.some(includesNeedle)) return true;
      if (includesNeedle(document.documentElement?.outerHTML)) return true;

      const attributeNames = ["href", "src", "value", "content", "title", "aria-label", "data-url", "data-href"];
      const elements = Array.from(
        document.querySelectorAll(
          "input, textarea, select, option, a, [href], [src], [contenteditable='true'], [data-url], [data-href], [title], [aria-label]"
        )
      );

      for (const element of elements) {
        if (
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) &&
          includesNeedle(element.value)
        ) {
          return true;
        }
        if (element instanceof HTMLOptionElement && includesNeedle(element.value)) return true;
        if (element instanceof HTMLAnchorElement && (includesNeedle(element.href) || sameHttpDestination(element.href))) return true;
        if (element instanceof HTMLImageElement && includesNeedle(element.src)) return true;
        if (element instanceof HTMLElement && element.isContentEditable && (includesNeedle(element.innerText) || includesNeedle(element.innerHTML))) {
          return true;
        }
        for (const attributeName of attributeNames) {
          if (includesNeedle(element.getAttribute(attributeName))) return true;
        }
      }
      return false;
    }, expected)
    .catch(() => false);
}


export function valueContainsEquivalent(actual: string, expected: string) {
  if (!expected) return true;
  if (actual.includes(expected)) return true;
  const normalizedActual = actual.replace(/\s+/g, " ").trim();
  const normalizedExpected = expected.replace(/\s+/g, " ").trim();
  if (normalizedActual.includes(normalizedExpected)) return true;
  try {
    const expectedUrl = new URL(normalizedExpected);
    const actualUrl = new URL(normalizedActual);
    return expectedUrl.protocol === actualUrl.protocol &&
      expectedUrl.hostname.toLowerCase() === actualUrl.hostname.toLowerCase() &&
      expectedUrl.port === actualUrl.port &&
      (expectedUrl.pathname.replace(/\/$/, "") || "/") === (actualUrl.pathname.replace(/\/$/, "") || "/") &&
      expectedUrl.search === actualUrl.search;
  } catch {
    return false;
  }
}


export function isSearchResultUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.toLowerCase();
    const search = parsed.search.toLowerCase();
    return /(?:^|\/)(?:search|search-results?|results?)(?:\/|$)/.test(pathname) || /[?&](?:q|s|search|searchtext|srchtext|query)=/.test(search);
  } catch {
    return false;
  }
}


export function isLikelyPrivatePlacementUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl);
    const haystack = `${parsed.pathname}${parsed.search}`.toLowerCase();
    return /(?:^|\/)(?:admin|wp-admin|dashboard|settings|preferences|account|accounts|control|usercp|ucp\.php|spacecp|submit|new|create|edit|contact|contact-us|contactus|login|signin|sign-in|signup|sign-up|register|search|write|compose)(?:\/|$|\?)|(?:^|\/)(?:add|create-blog|create-post|create-article|new-blog|new-post|new-article|guest-post|submit-blog|submit-post|submit-article|add-blog|add-post|add-article)(?:\/|$|\?)|(?:^|\/)(?:edit-profile|profile\/edit)(?:\/|$|\?)|[?&](?:mode|action|do|area|sa|i)=(?:edit|editsig|editprofile|profile_info|signature|account|preferences|settings|register|login|logging|ucp_profile)|[?&](?:q|s|search)=/.test(
      haystack
    );
  } catch {
    return true;
  }
}


export function profileFieldProbeTimeout(deadlineAt: number) {
  return Math.min(150, Math.max(50, deadlineAt - Date.now()));
}


export type ProfileDiscoveryBlocker = {
  manualReviewCode: "profile_auth_captcha" | "profile_auth_required" | "registration_closed";
  manualReviewReason: string;
  url: string;
  htmlFragment?: string;
};


export function hasRegistrationClosedSignal(htmlFragment: string) {
  const text = htmlFragment
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return /new user registration is temporarily disabled|user registration is temporarily disabled|registration is temporarily disabled|registration is currently disabled|registration is currently closed|new registrations are disabled|new registrations are closed|signups are temporarily disabled|signups are currently disabled|signup is temporarily disabled|signup is currently disabled|account registration is disabled|account creation is disabled|public posting.*disabled|submissions are currently closed/.test(
    text
  );
}


export type RegistrationCheckpointSnapshot = {
  captchaSelector?: string;
  registrationForm?: string;
  loginForm?: string;
  loginSelectors?: string[];
  authenticatedSignal?: string;
  accountCreatedSignal?: string;
  authenticationFailureSignal?: string;
  serverErrorSignal?: string;
  successMessages: string[];
  accountNavigation: string[];
  disabledOrReadonlyRegistrationForm: boolean;
  emailConfirmationRequired: boolean;
  registrationClosed: boolean;
  validationMessages: string[];
  invalidFields: Array<{
    name: string;
    id: string;
    type: string;
    pattern: string;
    minLength: number;
    maxLength: number;
    required: boolean;
    message: string;
  }>;
};


export type RegistrationRepairResult = {
  attempted: boolean;
  changed: boolean;
  submitted: boolean;
  filledFields: string[];
  selectedFields: string[];
  checkedFields: string[];
  blockedFields: string[];
};


export async function readRegistrationCookieSignals(page: Page): Promise<RegistrationOutcomeCookieSignals> {
  const contextGetter = (page as unknown as {
    context?: () => { cookies?: (urls?: string | string[]) => Promise<Array<{ name?: string }>> };
  }).context;
  if (typeof contextGetter !== "function") return { totalCookieCount: 0, sessionLikeCookieCount: 0 };
  const context = contextGetter.call(page);
  if (!context || typeof context.cookies !== "function") return { totalCookieCount: 0, sessionLikeCookieCount: 0 };
  const cookies = await context.cookies(page.url()).catch(() => []);
  return {
    totalCookieCount: cookies.length,
    sessionLikeCookieCount: cookies.filter((cookie) => /(?:^|[_-])(?:sid|session|sess|auth|login|user|member|account|jwt)(?:$|[_-])/i.test(cookie.name ?? "")).length
  };
}


export async function hasVisibleAssignedUsername(page: Page, username: string) {
  const expected = username.trim().toLowerCase();
  if (!expected) return false;
  return Promise.resolve(page.evaluate((needle) => {
      const isVisible = (element: Element) => {
        const html = element as HTMLElement;
        const style = window.getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      return Array.from(document.querySelectorAll("a, button, [role='button'], [data-user], [data-username], nav, header"))
        .filter(isVisible)
        .some((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase().includes(needle));
    }, expected))
    .then(Boolean)
    .catch(() => false);
}


export const REGISTRATION_EMAIL_CONFIRMATION_PATTERN =
  /check (?:your )?e-?mail|verify (?:your )?e-?mail|confirmation (?:link|email)|activation (?:link|email)|email (?:verification|activation)/i;


export function isLikelyEmailConfirmationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return /(?:^|\/)(?:user-)?activation(?:\/|$)|(?:^|\/)(?:verify|confirm)(?:-?email)?(?:\/|$)|(?:^|\/)email-(?:verification|confirmation)(?:\/|$)/i.test(
      url.pathname
    );
  } catch {
    return false;
  }
}


export function sanitizeRegistrationDiagnostic(message: unknown) {
  if (typeof message !== "string") return "";
  return message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b(token|code|key|password)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}


/**
 * Some legacy signup flows end with optional avatar upload and contact-import
 * screens. Skipping them is registration-only, avoids uploading local files,
 * and avoids contacting third parties from the assigned mailbox.
 */
export async function attemptSafeOptionalRegistrationSkip(page: Page, deadlineAt: number) {
  if (deadlineAt - Date.now() <= 500) return false;
  const skipped = await page
    .evaluate(() => {
      const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const isVisible = (element: Element) => {
        const html = element as HTMLElement;
        const style = window.getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      const pageText = normalize(document.body?.innerText);
      const optionalMediaStep =
        Boolean(document.querySelector("form input[type='file']")) &&
        /add (?:your )?(?:photo|avatar|profile picture)|choose (?:new )?(?:photo|avatar)|save (?:photo|avatar)/.test(pageText);
      const optionalContactStep =
        /invite (?:your )?friends|find people you email|upload contact file|search your webmail|import (?:your )?contacts/.test(pageText);
      if (!optionalMediaStep && !optionalContactStep) return false;

      const candidates = Array.from(document.querySelectorAll("a, button, input[type='button'], input[type='submit']"));
      const skip = candidates.find((element) => {
        if (!isVisible(element)) return false;
        const text = normalize(`${element.textContent ?? ""} ${element.getAttribute("value") ?? ""} ${element.getAttribute("aria-label") ?? ""}`);
        if (!/^(?:or )?skip$|^skip (?:for now|this step)$|^skip this step$|^not now$|^later$/.test(text)) return false;
        if (element instanceof HTMLAnchorElement) {
          const rawHref = element.getAttribute("href")?.trim() ?? "";
          if (/^javascript:\s*void\s*\(\s*0\s*\)\s*;?$/i.test(rawHref)) return true;
          try {
            return new URL(element.href, window.location.href).origin === window.location.origin;
          } catch {
            return false;
          }
        }
        return true;
      }) as HTMLElement | undefined;
      if (!skip) return false;
      skip.click();
      return true;
    })
    .catch(() => false);
  if (skipped) {
    await page.waitForTimeout(Math.min(2_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  }
  return skipped;
}


export function isLikelyLoginUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return /(?:^|\/)(?:login|log-in|signin|sign-in|auth)(?:\/|$)/i.test(url.pathname) || /[?&](?:action|mode|do)=(?:login|signin|logging)(?:&|$)/i.test(url.search);
  } catch {
    return false;
  }
}


export function crc32(input: Buffer) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}


export async function waitForProfileCandidatePage(page: Page, deadlineAt: number) {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 250) return;

  await page
    .locator("body")
    .waitFor({ state: "attached", timeout: Math.min(remainingMs, 1_000) })
    .catch(() => undefined);

  const waitForLoadState = (page as { waitForLoadState?: Page["waitForLoadState"] }).waitForLoadState;
  if (waitForLoadState && deadlineAt - Date.now() > 500) {
    await waitForLoadState.call(page, "networkidle", { timeout: Math.min(deadlineAt - Date.now(), 1_500) }).catch(() => undefined);
  }

  if (deadlineAt - Date.now() > 250) {
    await page.waitForTimeout(Math.min(300, Math.max(50, deadlineAt - Date.now())));
  }
}


export function enqueueCandidateUrls(queue: string[], seenUrls: Set<string>, urls: string[], mode: "front" | "back" = "back") {
  const freshUrls = urls.filter((url) => {
    if (seenUrls.has(url)) return false;
    seenUrls.add(url);
    return true;
  });
  if (mode === "front") {
    queue.unshift(...freshUrls);
    return;
  }
  queue.push(...freshUrls);
}


export async function captureHtmlFragment(page: Page) {
  const content = (page as { content?: Page["content"] }).content;
  const html = content ? await content.call(page).catch(() => "") : "";
  if (!html) return undefined;
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "<script>...</script>")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "<style>...</style>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 12_000);
}


export function isEmailNavigationPhase(phase: string) {
  return /email|activation|password_reset|password_recovery/i.test(phase);
}


export function isRuntimePlaywrightLocator(locator: Locator) {
  const candidate = locator as unknown as Record<string, unknown>;
  // Real Playwright locators expose these methods; deliberately small unit
  // test doubles do not. Runtime inspection remains fail-closed while focused
  // helper tests can omit browser internals unrelated to their assertion.
  return typeof candidate.elementHandle === "function" && typeof candidate.all === "function";
}


export function isRuntimePlaywrightPage(page: Page) {
  const candidate = page as unknown as Record<string, unknown>;
  return typeof candidate.context === "function" && typeof candidate.on === "function" && typeof candidate.evaluate === "function";
}


export function isBrowserNetworkErrorUrl(rawUrl: string) {
  return /^(?:chrome-error:|about:neterror)/i.test(rawUrl);
}


export function normalizeHost(input: string) {
  return input.toLowerCase().replace(/^www\./, "");
}


export const PROFILE_TEXT_INPUT_FILTER =
  ":not([type='checkbox']):not([type='radio']):not([type='hidden']):not([type='submit']):not([type='button']):not([readonly]):not([disabled])";
