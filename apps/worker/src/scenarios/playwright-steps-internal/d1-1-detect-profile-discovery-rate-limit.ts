import type { Page } from "playwright";
import { type RegistrationOutcomeEvidence, registrationOutcomeFailureMessage, registrationOutcomeErrorType, registrationOutcomeManualReviewCode } from "../registration-outcome-analyzer";
import type { WorkerJobPayload } from "../../api-client";
import { captureHtmlFragment, sanitizeRegistrationDiagnostic, REGISTRATION_EMAIL_CONFIRMATION_PATTERN, isLikelyEmailConfirmationUrl, isLikelyLoginUrl, normalizeHost, crc32, PROFILE_TEXT_INPUT_FILTER } from "./d0-0-authenticated-mapping-captcha-selector";
import type { RegistrationCheckpointSnapshot } from "./d0-0-authenticated-mapping-captcha-selector";
import { PlaywrightStepError } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { isHighIntentProfileEditUrl, isDirectorySubmissionCandidateUrl, isQueryBasedContentSubmissionUrl, uniqueStrings, stringArray, isPublicContentExampleSegment, hasContentPublicQuery, addPathCandidate, isStaticProfileSegment, stripWww, normalizePathname, inferProfileBasePath, appBasePrefixes, shouldPrefixAppPath, joinUrlPath } from "./d0-1-placement-instruction-description-selectors";

export async function detectProfileDiscoveryRateLimit(page: Page) {
  const htmlFragment = await captureHtmlFragment(page);
  if (!htmlFragment) return null;
  const text = htmlFragment
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!/(?:\b429\b|too many requests|rate limit|rate-limited|temporarily limited)/i.test(text)) return null;
  return {
    url: page.url(),
    htmlFragment
  };
}


export function throwRegistrationOutcomeFailure(
  registrationUrl: string,
  currentUrl: string,
  snapshot: RegistrationCheckpointSnapshot,
  outcome: RegistrationOutcomeEvidence,
  extraContext: Record<string, unknown> = {}
): never {
  throw new PlaywrightStepError(registrationOutcomeFailureMessage(outcome.outcome), registrationOutcomeErrorType(outcome.outcome), false, {
    manualReviewCode: registrationOutcomeManualReviewCode(outcome.outcome),
    manualReviewReason: outcome.reason,
    registrationUrl,
    currentUrl,
    registrationOutcome: outcome,
    registrationForm: snapshot.registrationForm,
    loginForm: snapshot.loginForm,
    validationMessages: outcome.validationMessages,
    invalidFields: outcome.invalidFields,
    ...(snapshot.captchaSelector ? { captchaSelector: snapshot.captchaSelector } : {}),
    ...extraContext
  });
}


export async function readPostRegistrationCookieNames(page: Page): Promise<string[]> {
  const contextGetter = (page as unknown as {
    context?: () => { cookies?: (urls?: string | string[]) => Promise<Array<{ name?: string }>> };
  }).context;
  if (typeof contextGetter !== "function") return [];
  const context = contextGetter.call(page);
  if (!context || typeof context.cookies !== "function") return [];
  const cookies = await context.cookies(page.url()).catch(() => []);
  return [...new Set(cookies.map((cookie) => sanitizeRegistrationDiagnostic(cookie.name).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 120)).filter(Boolean))]
    .slice(0, 24);
}


export function hasRequiredRegistrationEmailConfirmationText(pageText: string, authenticated = false) {
  return !authenticated && REGISTRATION_EMAIL_CONFIRMATION_PATTERN.test(pageText.replace(/\s+/g, " ").trim());
}


export async function inspectRegistrationCheckpointOnce(page: Page): Promise<RegistrationCheckpointSnapshot> {
  const snapshot = await page.evaluate(({ emailConfirmationPattern }) => {
    const isVisible = (element: Element) => {
      const htmlElement = element as HTMLElement;
      const style = window.getComputedStyle(htmlElement);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const rect = htmlElement.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const identity = (form: HTMLFormElement) =>
      normalize(`${form.getAttribute("action") ?? ""} ${form.id} ${form.getAttribute("name") ?? ""} ${form.className}`);
    const fingerprint = (form: HTMLFormElement) => normalize(`${form.getAttribute("action") ?? ""}#${form.id || "-"}.${String(form.className || "-")}`).slice(0, 500);

    const captchaSelectors = [
      "iframe[src*='captcha']",
      "iframe[src*='recaptcha']",
      "iframe[src*='hcaptcha']",
      "iframe[src*='challenges.cloudflare.com']",
      ".g-recaptcha",
      ".h-captcha",
      ".cf-turnstile",
      "[class*='captcha' i]",
      "[id*='captcha' i]",
      "input[name='cf-turnstile-response']"
    ];
    const captchaSelector = captchaSelectors.find((selector) => Array.from(document.querySelectorAll(selector)).some(isVisible));

    const forms = Array.from(document.querySelectorAll("form")).filter(isVisible) as HTMLFormElement[];
    const scored = forms.map((form) => {
      const formIdentity = identity(form).toLowerCase();
      const buttons = normalize(
        Array.from(form.querySelectorAll("button, input[type='submit']"))
          .map((control) => `${control.textContent ?? ""} ${control.getAttribute("value") ?? ""} ${control.getAttribute("name") ?? ""}`)
          .join(" ")
      ).toLowerCase();
      const passwordCount = form.querySelectorAll("input[type='password']").length;
      const hasIdentifier = Boolean(
        form.querySelector("input[type='email'], input[autocomplete='email'], input[autocomplete='username'], input[name*='email' i], input[name*='login' i], input[name*='user' i]")
      );
      const registrationWords = /sign.?up|register|registration|join|create.?account|create.?user|new.?account/;
      const loginWords = /log.?in|sign.?in|member\.php\?mod=logging|authenticate/;
      const hasRegistrationSignal = registrationWords.test(formIdentity) || registrationWords.test(buttons);
      const hasLoginSignal = loginWords.test(formIdentity) || loginWords.test(buttons);
      const registrationScore =
        (registrationWords.test(formIdentity) ? 8 : 0) +
        (registrationWords.test(buttons) ? 8 : 0) +
        (passwordCount >= 2 ? 6 : 0) +
        (passwordCount > 0 && hasIdentifier ? 2 : 0) -
        (hasLoginSignal && !hasRegistrationSignal ? 10 : 0);
      const loginScore =
        (loginWords.test(formIdentity) ? 8 : 0) +
        (loginWords.test(buttons) ? 8 : 0) +
        (passwordCount > 0 && hasIdentifier ? 4 : 0) -
        (hasRegistrationSignal ? 8 : 0);
      return { form, registrationScore, loginScore };
    });

      const registration = scored.sort((left, right) => right.registrationScore - left.registrationScore)[0];
      const registrationForm = registration && registration.registrationScore >= 8 ? registration.form : undefined;
      const login = scored.sort((left, right) => right.loginScore - left.loginScore)[0];
      const loginForm = !registrationForm && login && login.loginScore >= 8 ? login.form : undefined;
      const controlDescriptor = (element: Element) => {
        const tag = element.tagName.toLowerCase();
        const id = normalize((element as HTMLElement).id);
        const name = normalize(element.getAttribute("name"));
        const type = element instanceof HTMLInputElement ? normalize(element.type) : "";
        const autocomplete = element instanceof HTMLInputElement ? normalize(element.autocomplete) : "";
        return `${tag}${id ? `#${id}` : ""}${name ? `[name='${name}']` : ""}${type ? `[type='${type}']` : ""}${autocomplete ? `[autocomplete='${autocomplete}']` : ""}`;
      };
      const loginSelectors = loginForm
        ? [
            fingerprint(loginForm),
            ...Array.from(loginForm.querySelectorAll("input[type='email'], input[type='text'], input[type='password'], input[name*='email' i], input[name*='user' i], input[name*='login' i], button, input[type='submit']"))
              .filter(isVisible)
              .map(controlDescriptor)
          ].slice(0, 12)
        : [];

    const validationMessages = new Set<string>();
    const invalidFields: RegistrationCheckpointSnapshot["invalidFields"] = [];
    const validationRoots: ParentNode[] = registrationForm ? [registrationForm, document] : [document];
    const validationSelector =
      "[role='alert'], .error, .errors, .error-message, .invalid-feedback, .field-error, .notification, [class*='error' i], [class*='alert' i], [class*='validation' i], [class*='notice' i], [aria-invalid='true']";
    for (const validationRoot of validationRoots) {
      for (const element of Array.from(validationRoot.querySelectorAll(validationSelector))) {
        if (!isVisible(element)) continue;
        const message = normalize(element.textContent);
        if (message && message.length <= 500) validationMessages.add(message);
      }
    }
    const bodyTextRaw = document.body?.innerText ?? "";
    for (const rawLine of bodyTextRaw.split(/\r?\n/)) {
      const line = normalize(rawLine);
      if (!line || line.length > 300 || /captcha/i.test(line)) continue;
      if (
        /\b(?:field|first name|last name|email|e-mail|password|birthdate|birthday|username)\b.*\b(?:required|invalid|banned|must|confirm|match|mismatch)\b/i.test(line) ||
        /please (?:confirm|enter|provide|fill in)\b/i.test(line) ||
        /e-?mail.*(?:muss|übereinstimm|bestätig)/i.test(line) ||
        /(?:code|kod).*(?:mismatch|does not match|uyuşmuyor)/i.test(line)
      ) validationMessages.add(line);
    }
      const invalidFieldRoot: ParentNode = registrationForm ?? document;
      for (const input of Array.from(invalidFieldRoot.querySelectorAll("input:invalid, textarea:invalid, select:invalid"))) {
        if (!isVisible(input)) continue;
        const control = input as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        const message = normalize(control.validationMessage);
        if (message) validationMessages.add(message);
        invalidFields.push({
          name: normalize(control.getAttribute("name")).slice(0, 120),
          id: normalize(control.id).slice(0, 120),
          type: control instanceof HTMLInputElement ? control.type.slice(0, 40) : control.tagName.toLowerCase(),
          pattern: control instanceof HTMLInputElement ? control.pattern.slice(0, 300) : "",
          minLength: "minLength" in control && control.minLength > 0 ? control.minLength : 0,
          maxLength: "maxLength" in control && control.maxLength > 0 ? control.maxLength : 0,
          required: control.required,
          message: message.slice(0, 300)
        });
      }

      const pageText = normalize(bodyTextRaw).toLowerCase();
      const successMessages = new Set<string>();
      const statusSelector =
        "[role='status'], [aria-live], .success, .alert-success, .message, .notice, .notification, [class*='success' i], [class*='complete' i], [class*='welcome' i]";
      for (const element of Array.from(document.querySelectorAll(statusSelector))) {
        if (!isVisible(element)) continue;
        const message = normalize(element.textContent);
        if (
          message &&
          message.length <= 500 &&
          /\b(?:account (?:created|has been created|is ready|validated)|registration (?:successful|complete|completed)|successfully registered|thanks? for registering|thank you for registering|welcome)\b/i.test(message)
        ) {
          successMessages.add(message);
        }
      }
      const accountNavigation = Array.from(document.querySelectorAll("a, button, [role='button'], nav, header"))
        .filter(isVisible)
        .map((element) => normalize(`${element.textContent ?? ""} ${element.getAttribute("href") ?? ""}`).toLowerCase())
        .filter((value) => /\b(?:log.?out|sign.?out|my account|account settings|profile|my profile|dashboard|settings|notifications|messages)\b|\/(?:logout|signout|profile|account|dashboard|settings|user|users|member|members|home)(?:\/|$)/i.test(value))
        .slice(0, 8);
      const authenticatedSignal = accountNavigation.find((value) => /log.?out|sign.?out|\/logout|\/signout/.test(value));
      const accountCreatedSignal = [
        "account created",
        "account has been created",
        "registration successful",
        "registration complete",
        "successfully registered",
        "your account is ready",
        "account has been validated",
        "account validated",
        "su cuenta ha sido creada",
        "gracias por registrarse"
      ].find((value) => pageText.includes(value));
      const authenticationFailureSignal = [
        "incorrect or inactive username",
        "invalid username or password",
        "incorrect username or password",
        "invalid login or password",
        "invalid credentials",
        "login failed",
        "account is inactive",
        "account has not been activated",
        "account is not activated",
        "nombre de usuario incorrecto o deshabilitado",
        "contraseña no válida"
      ].find((value) => pageText.includes(value));
      const serverErrorSignal = [
        "fatal error:",
        "uncaught mysqli_sql_exception",
        "uncaught pdoexception",
        "sqlstate[",
        "internal server error",
        "database error"
      ].find((value) => pageText.includes(value));
      // A successful account creation and mandatory e-mail activation are not
      // mutually exclusive. WoWonder commonly reports both in one message.
      // The explicit activation requirement must therefore outrank the generic
      // "registration successful" signal until an authenticated session exists.
      const emailConfirmationRequired = new RegExp(emailConfirmationPattern, "i").test(pageText) && !authenticatedSignal;
      const registrationClosed = /new user registration is temporarily disabled|user registration is temporarily disabled|registration is temporarily disabled|registration is currently disabled|registration is currently closed|new registrations are disabled|new registrations are closed|signups are temporarily disabled|signups are currently disabled|account registration is disabled|account creation is disabled/.test(
        pageText
      );
      const registrationControls = registrationForm
        ? Array.from(registrationForm.querySelectorAll("input, textarea, select, button"))
            .filter((control) => {
              if (!isVisible(control)) return false;
              if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "image"].includes(control.type.toLowerCase())) return false;
              return true;
            }) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>
        : [];
      const disabledOrReadonlyRegistrationForm = registrationControls.length > 0 &&
        registrationControls.every((control) =>
          control.disabled ||
          control.getAttribute("aria-disabled") === "true" ||
          ("readOnly" in control && Boolean(control.readOnly))
        );

      return {
        captchaSelector,
        registrationForm: registrationForm ? fingerprint(registrationForm) : undefined,
        loginForm: loginForm ? fingerprint(loginForm) : undefined,
        loginSelectors,
        authenticatedSignal,
        accountCreatedSignal,
        authenticationFailureSignal,
        serverErrorSignal,
        successMessages: Array.from(successMessages).slice(0, 8),
        accountNavigation,
        disabledOrReadonlyRegistrationForm,
        emailConfirmationRequired,
        registrationClosed,
        validationMessages: Array.from(validationMessages).slice(0, 8),
      invalidFields: invalidFields.slice(0, 8)
    };
  }, { emailConfirmationPattern: REGISTRATION_EMAIL_CONFIRMATION_PATTERN.source });

  return {
    ...snapshot,
    emailConfirmationRequired:
        snapshot.emailConfirmationRequired ||
        (isLikelyEmailConfirmationUrl(page.url()) && !snapshot.authenticatedSignal && !snapshot.accountCreatedSignal),
      successMessages: (snapshot.successMessages ?? []).map(sanitizeRegistrationDiagnostic).filter(Boolean),
      accountNavigation: (snapshot.accountNavigation ?? []).map(sanitizeRegistrationDiagnostic).filter(Boolean),
      loginSelectors: (snapshot.loginSelectors ?? []).map(sanitizeRegistrationDiagnostic).filter(Boolean),
      disabledOrReadonlyRegistrationForm: Boolean(snapshot.disabledOrReadonlyRegistrationForm),
      validationMessages: (snapshot.validationMessages ?? []).map(sanitizeRegistrationDiagnostic).filter(Boolean),
    invalidFields: (snapshot.invalidFields ?? []).map((field) => ({
      ...field,
      message: sanitizeRegistrationDiagnostic(field.message)
    }))
  };
}


export function preferLoginCheckpointForLoginUrl(snapshot: RegistrationCheckpointSnapshot, currentUrl: string): RegistrationCheckpointSnapshot {
  if (!snapshot.registrationForm || snapshot.loginForm || !isLikelyLoginUrl(currentUrl)) return snapshot;
  return {
    ...snapshot,
    registrationForm: undefined,
    loginForm: snapshot.registrationForm
  };
}


/**
 * Flarum and a few similar platforms show an authenticated "abort
 * registration" form on /register/complete?registered=true. Its action still
 * contains the word register, so the generic form scorer used to mistake the
 * success page for the original signup form. Fresh-session verification still
 * runs immediately afterwards; this only lets the checkpoint reach it.
 */
export function normalizeCompletedRegistrationSnapshot(snapshot: RegistrationCheckpointSnapshot, currentUrl: string): RegistrationCheckpointSnapshot {
  if (!snapshot.registrationForm || !/\/register\/(?:abort|cancel)\b/i.test(snapshot.registrationForm)) return snapshot;
  try {
    const url = new URL(currentUrl);
    const explicitCompletion = url.searchParams.get("registered") === "true" || /\/register\/(?:complete|completed|success)\/?$/i.test(url.pathname);
    if (!explicitCompletion) return snapshot;
    return {
      ...snapshot,
      registrationForm: undefined,
      accountCreatedSignal: snapshot.accountCreatedSignal ?? "registration completion URL"
    };
  } catch {
    return snapshot;
  }
}


export function isExactWoWonderStartUpUrl(rawUrl: string, siteDomain: string) {
  try {
    const url = new URL(rawUrl);
    return normalizeHost(url.hostname) === normalizeHost(siteDomain) && url.pathname.replace(/\/+$/, "") === "/start-up";
  } catch {
    return false;
  }
}


export function isExactWoWonderPasswordResetUrl(rawUrl: string, siteDomain: string) {
  try {
    const url = new URL(rawUrl);
    if (normalizeHost(url.hostname) !== normalizeHost(siteDomain)) return false;
    const route = `${url.pathname}${url.search}`.toLowerCase();
    return /(?:reset|recover|forgot)[-_\/]*(?:password|pass)|(?:password|pass)[-_\/]*(?:reset|recover)/.test(route) ||
      /(?:^|[?&])link1=(?:reset|recover|forgot)[-_]?password(?:&|$)/.test(url.search.toLowerCase());
  } catch {
    return false;
  }
}


export function pngChunk(type: "IHDR" | "IDAT" | "IEND", data: Buffer) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, checksum]);
}


export function isExactSiteActivationUrl(rawUrl: string, siteDomain: string, activationPath: string) {
  try {
    const url = new URL(rawUrl);
    const expectedPath = `/${activationPath.split("/").filter(Boolean).join("/")}`;
    const actualPath = `/${url.pathname.split("/").filter(Boolean).join("/")}`;
    return normalizeHost(url.hostname) === normalizeHost(siteDomain) && actualPath === expectedPath;
  } catch {
    return false;
  }
}


export function isAuthRedirectUrl(currentUrl: string, siteDomain: string) {
  try {
    const url = new URL(currentUrl);
    const host = normalizeHost(url.hostname);
    const expected = normalizeHost(siteDomain);
    if (host && expected && host !== expected && !host.endsWith(`.${expected}`)) return true;
    return /oauth|authorize|signin|login|sso|\/id\//i.test(url.href);
  } catch {
    return false;
  }
}


export function isSiteScopedNavigationUrl(rawUrl: string, siteDomain: string, expectedSiteUrl?: string) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const host = normalizeHost(url.hostname);
    const expected = normalizeHost(siteDomain);
    if (!host || !expected || host !== expected) return false;
    if (!expectedSiteUrl) return true;
    const configured = new URL(expectedSiteUrl);
    return !configured.port && normalizeHost(configured.hostname) === expected && normalizeHost(configured.hostname) === host;
  } catch {
    return false;
  }
}


export function exactJobSiteOrigin(job: WorkerJobPayload) {
  try {
    const url = new URL(job.site.url);
    if (url.protocol !== "https:" || url.username || url.password || url.port || normalizeHost(url.hostname) !== normalizeHost(job.site.domain)) {
      throw new Error("unsafe site URL");
    }
    return url.origin;
  } catch {
    throw new PlaywrightStepError("Extended CAPTCHA site origin is unsafe", "manual_review", false, {
      manualReviewCode: "extended_captcha_origin_invalid",
      expectedSiteDomain: job.site.domain
    });
  }
}


export function isSameSiteEmailNavigationUrl(rawUrl: string, siteDomain: string, expectedSiteUrl?: string) {
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return false;
    const host = normalizeHost(url.hostname);
    const expected = normalizeHost(siteDomain);
    if (!host || !expected || host !== expected) return false;
    if (!expectedSiteUrl) return true;
    const configured = new URL(expectedSiteUrl);
    return !configured.port && normalizeHost(configured.hostname) === expected;
  } catch {
    return false;
  }
}


export function throwFormActionInspectionError(phase: string): never {
  throw new PlaywrightStepError("Could not verify the owning form action before protected input or submission", "manual_review", false, {
    manualReviewCode: "form_action_inspection_failed",
    manualReviewReason: "The form action guard failed closed before protected data or a submit-capable action could run.",
    phase
  });
}


export const PROFILE_DESCRIPTION_SELECTORS = [
  "textarea[name*='bio' i]",
  "textarea[name*='about' i]",
  "textarea[name*='description' i]",
  "textarea[name*='summary' i]",
  "textarea[name*='intro' i]",
  "textarea[name*='signature' i]",
  "textarea[name*='occupation' i]",
  "textarea[name*='interests' i]",
  "textarea[name*='about_me' i]",
  "textarea[name*='biography' i]",
  "textarea[name*='user_sig' i]",
  "textarea[name*='custom_fields' i]",
  "textarea[name*='field_' i]",
  "textarea[name*='profile' i]",
  "textarea[name*='headline' i]",
  "textarea[name*='interest' i]",
  "textarea[id*='bio' i]",
  "textarea[id*='about' i]",
  "textarea[id*='description' i]",
  "textarea[id*='summary' i]",
  "textarea[id*='intro' i]",
  "textarea[id*='signature' i]",
  "textarea[id*='occupation' i]",
  "textarea[id*='interests' i]",
  "textarea[id*='about_me' i]",
  "textarea[id*='biography' i]",
  "textarea[id*='user_sig' i]",
  "textarea[id*='custom_fields' i]",
  "textarea[id*='field_' i]",
  "textarea[id*='profile' i]",
  "textarea[id*='headline' i]",
  "textarea[id*='interest' i]",
  "textarea[placeholder*='bio' i]",
  "textarea[placeholder*='about' i]",
  "textarea[placeholder*='description' i]",
  "textarea[placeholder*='summary' i]",
  "textarea[placeholder*='profile' i]",
  "textarea[placeholder*='introduction' i]",
  "textarea[placeholder*='occupation' i]",
  "textarea[placeholder*='interests' i]",
  "textarea[placeholder*='signature' i]",
  "textarea[aria-label*='bio' i]",
  "textarea[aria-label*='about' i]",
  "textarea[aria-label*='profile' i]",
  "textarea[aria-label*='signature' i]",
  `input[name*='bio' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='about' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='description' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='summary' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='intro' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='signature' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='occupation' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='interests' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='about_me' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='biography' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='user_sig' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='custom_fields' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='field_' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='profile' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='headline' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='interest' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='bio' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='about' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='description' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='summary' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='intro' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='signature' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='occupation' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='interests' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='about_me' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='biography' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='user_sig' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='custom_fields' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='field_' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='profile' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='headline' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='interest' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='bio' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='about' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='description' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='summary' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='profile' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='introduction' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='occupation' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='interests' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='signature' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='bio' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='about' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='profile' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='signature' i]${PROFILE_TEXT_INPUT_FILTER}`,
  "[contenteditable='true']"
].join(", ");


export const PROFILE_LINK_SELECTORS = [
  `input[type='url']${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='website' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='homepage' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='link' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='site' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='web' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='uri' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='blog' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='homepage_url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='custom_fields' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='website' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='homepage' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='link' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='site' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='web' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='uri' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='blog' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='homepage_url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='custom_fields' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='website' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='homepage' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='http' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='web' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='site' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='blog' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='website' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='homepage' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='url' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='site' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='link' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='blog' i]${PROFILE_TEXT_INPUT_FILTER}`
].join(", ");


export const DIRECTORY_TITLE_SELECTORS = [
  `input[name*='title' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='name' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='product' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='tool' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='startup' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='project' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='listing' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[name*='resource' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='title' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='name' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='product' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='tool' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='startup' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='project' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='listing' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[id*='resource' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='title' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='name' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='product' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='tool' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='startup' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='project' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='listing' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='title' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='name' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='product' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='tool' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='startup' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='project' i]${PROFILE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='listing' i]${PROFILE_TEXT_INPUT_FILTER}`
].join(", ");


export function partitionProfileCandidateUrls(urls: string[]) {
  const highIntent: string[] = [];
  const lowIntent: string[] = [];

  for (const url of urls) {
    if (isHighIntentProfileEditUrl(url) || isDirectorySubmissionCandidateUrl(url)) highIntent.push(url);
    else lowIntent.push(url);
  }

  return { highIntent, lowIntent };
}


export function isWorkbookContentSubmissionCandidateUrl(url: string) {
  try {
    const parsed = new URL(url);
    const haystack = `${parsed.pathname}${parsed.search}`.toLowerCase();
    if (/property|listing|listings|real-estate|rent|buyer|seller/.test(haystack)) return false;
    return (
      isQueryBasedContentSubmissionUrl(parsed) ||
      /guest[/-]?post|submit[/-]?(blog|post|article)|add[/-]?(blog|post|article)|create[/-]?(blog|post|article)|new[/-]?(blog|post|article)|(?:blog|blogs|post|posts|article|articles)\/(?:create|add|new)|(?:^|\/)(?:write|compose)(?:\/|$|\?)/.test(
        haystack
      )
    );
  } catch {
    return false;
  }
}


export function resolveWorkbookExampleUrlsFromJob(job: WorkerJobPayload) {
  const schema = job.site.scenarios?.[0]?.schema;
  const schemaRecord = schema && typeof schema === "object" ? (schema as Record<string, unknown>) : {};
  return uniqueStrings([...stringArray(schemaRecord.noLegacyTemplateWorkbookExampleUrls), ...stringArray(schemaRecord.workbookExampleUrls)]);
}


export function isPublicContentExampleUrl(parsed: URL) {
  return parsed.pathname.split("/").filter(Boolean).some(isPublicContentExampleSegment) || hasContentPublicQuery(parsed);
}


export function buildQueryBasedContentSubmissionFallbackUrls(exampleUrl: URL) {
  if (!hasContentPublicQuery(exampleUrl)) return [];

  const paths = new Set<string>();
  const path = exampleUrl.pathname || "/";
  const searchParams = exampleUrl.searchParams;
  const forumId = searchParams.get("forum_id") ?? searchParams.get("fid") ?? searchParams.get("f");
  const boardId = searchParams.get("board") ?? searchParams.get("board_id");
  const categoryId = searchParams.get("category_id") ?? searchParams.get("cat_id");
  const p = searchParams.get("p") ?? searchParams.get("page") ?? searchParams.get("view") ?? searchParams.get("mode") ?? searchParams.get("action");

  const addQuery = (entries: Array<[string, string | null | undefined]>) => {
    const query = new URLSearchParams();
    for (const [key, value] of entries) {
      if (value) query.set(key, value);
    }
    const serialized = query.toString();
    paths.add(serialized ? `${path}?${serialized}` : path);
  };

  if (p) {
    addQuery([["p", p], ["forum_id", forumId], ["board", boardId], ["category_id", categoryId]]);
  }
  if (forumId) {
    for (const action of ["forum_post", "forum_topic", "new_topic", "post", "topic"]) {
      addQuery([["p", action], ["forum_id", forumId]]);
    }
  }
  if (boardId) {
    for (const action of ["post", "new", "newtopic", "topic"]) {
      addQuery([["action", action], ["board", boardId]]);
    }
  }

  return [...paths];
}


export function addSegmentPathVariants(candidates: Set<string>, baseUrl: URL, segments: string[]) {
  const basePath = `/${segments.map(encodeURIComponent).join("/")}`;
  for (const suffix of ["", "/", "/edit", "/edit/", "/profile", "/profile/", "/profile/edit", "/profile/edit/", "/settings", "/settings/"]) {
    addPathCandidate(candidates, baseUrl, `${basePath}${suffix}`);
  }
}


export function isRootSlugOwnerSegment(segment: string | undefined) {
  const normalized = decodeURIComponent(segment ?? "").trim().toLowerCase();
  if (!normalized || normalized.includes(".") || /^\d+$/.test(normalized)) return false;
  if (isStaticProfileSegment(normalized) || isPublicContentExampleSegment(normalized)) return false;
  return !/^(about|admin|blog|contact|create|dashboard|explore|help|login|pricing|register|search|settings|signup|submit)$/.test(normalized);
}


export function isLikelyContentSlugSegment(segment: string | undefined) {
  const normalized = decodeURIComponent(segment ?? "").trim().toLowerCase();
  if (!normalized || normalized.includes(".") || /^\d+$/.test(normalized)) return false;
  if (isStaticProfileSegment(normalized) || isPublicContentExampleSegment(normalized)) return false;
  return /[a-z]/.test(normalized) && (normalized.includes("-") || normalized.length >= 12);
}


export function isRelatedProfileCandidateUrl(currentUrl: string, candidateUrl: string) {
  try {
    const current = new URL(currentUrl);
    const candidate = new URL(candidateUrl);
    if (!candidate.protocol.startsWith("http")) return false;
    const currentHost = stripWww(current.hostname);
    const candidateHost = stripWww(candidate.hostname);
    return currentHost === candidateHost || currentHost.endsWith(`.${candidateHost}`) || candidateHost.endsWith(`.${currentHost}`);
  } catch {
    return false;
  }
}


export function buildContextualProfileFallbackUrls(currentUrl: string) {
  try {
    const parsed = new URL(currentUrl);
    const candidates = new Set<string>();
    const path = normalizePathname(parsed.pathname);
    const profileBase = inferProfileBasePath(path);

    if (profileBase) {
      addPathCandidate(candidates, parsed, `${profileBase}/edit/`);
      addPathCandidate(candidates, parsed, `${profileBase}/edit`);
      addPathCandidate(candidates, parsed, `${profileBase}/settings/`);
      addPathCandidate(candidates, parsed, `${profileBase}/settings`);
    }

    return [...candidates];
  } catch {
    return [];
  }
}


export function addAppPathCandidates(candidates: Set<string>, baseUrl: URL, paths: string[]) {
  const prefixes = appBasePrefixes(baseUrl.pathname);
  for (const path of paths) {
    for (const prefix of prefixes) {
      if (!shouldPrefixAppPath(prefix, path)) continue;
      addPathCandidate(candidates, baseUrl, joinUrlPath(prefix, path));
    }
    addPathCandidate(candidates, baseUrl, path);
  }
}
