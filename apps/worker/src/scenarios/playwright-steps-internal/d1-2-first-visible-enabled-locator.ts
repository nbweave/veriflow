import type { Page, Locator } from "playwright";
import { type PlaywrightLocatorInput, resolvePlaywrightLocator, describePlaywrightLocator } from "../semantic-locator";
import { isDisabledControl, isFillableControl, firstVisibleLocator, FILLABLE_TEXT_INPUT_FILTER, SUBMIT_CLICK_FALLBACK_SELECTOR, SIGNUP_CLICK_FALLBACK_TEXTS, SUBMIT_CLICK_FALLBACK_TEXTS } from "./d0-1-placement-instruction-description-selectors";
import { normalizeHost } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, RegistrationProbeEvidence, ExactObservedAuthenticatedLoginContract } from "./d0-0-authenticated-mapping-captcha-selector";
import { resolveStepTimeout, PlaywrightStepError, exactObservedStableId, decodeBasicHtmlEntities } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import type { ExactObservedLoginDocumentStatus, SafeLoginNavigationCandidate } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";

export async function firstVisibleEnabledLocator(page: Page, selector: PlaywrightLocatorInput, timeoutMs: number) {
  if (typeof selector !== "string") {
    const locator = resolvePlaywrightLocator(page, selector);
    const visible = await locator.waitFor({ state: "visible", timeout: timeoutMs }).then(() => true, () => false);
    if (!visible || await isDisabledControl(locator)) return null;
    return locator;
  }
  const deadlineAt = Date.now() + timeoutMs;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 25));
  let attempts = 0;
  while (Date.now() < deadlineAt && attempts < maxAttempts) {
    attempts += 1;
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 25); index += 1) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      if (await isDisabledControl(candidate)) continue;
      return candidate;
    }
    await page.waitForTimeout(Math.min(150, Math.max(25, deadlineAt - Date.now())));
  }
  return null;
}


export async function firstVisibleFillableLocator(page: Page, selector: PlaywrightLocatorInput, timeoutMs: number) {
  if (typeof selector !== "string") {
    const locator = resolvePlaywrightLocator(page, selector);
    const visible = await locator.waitFor({ state: "visible", timeout: timeoutMs }).then(() => true, () => false);
    if (!visible || !(await isFillableControl(locator))) return null;
    return locator;
  }
  const deadlineAt = Date.now() + timeoutMs;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 25));
  let attempts = 0;
  while (Date.now() < deadlineAt && attempts < maxAttempts) {
    attempts += 1;
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 25); index += 1) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      if (!(await isFillableControl(candidate))) continue;
      return candidate;
    }
    await page.waitForTimeout(Math.min(150, Math.max(25, deadlineAt - Date.now())));
  }
  return null;
}


export async function requireVisibleLocator(page: Page, selector: PlaywrightLocatorInput, limits: PlaywrightStepLimits, action: string) {
  const locator = await firstVisibleLocator(page, selector, resolveStepTimeout(limits.remainingMs, 30_000));
  if (locator) return locator;
  const description = describePlaywrightLocator(selector);
  throw new PlaywrightStepError(`Visible target not found for ${action}: ${description}`, "manual_review", false, {
    manualReviewCode: "bad_registration_selector",
    manualReviewReason: "Scenario selector did not resolve to a visible element",
    selector: description,
    action
  });
}


export async function firstVisibleFillableLocatorInRegistrationForm(page: Page, selector: string) {
  const forms = page.locator("form");
  const count = await forms.count().catch(() => 0);
  let best: { locator: Locator; score: number } | null = null;

  for (let formIndex = 0; formIndex < Math.min(count, 25); formIndex += 1) {
    const form = forms.nth(formIndex);
    const evaluate = (form as { evaluate?: Locator["evaluate"] }).evaluate;
    const nestedLocator = (form as { locator?: Locator["locator"] }).locator;
    if (!evaluate || !nestedLocator) continue;
    const score = Number(
      await evaluate
        .call(form, (element) => {
          if (!(element instanceof HTMLFormElement)) return 0;
          const identity = `${element.action} ${element.id} ${element.className} ${element.getAttribute("name") ?? ""}`.toLowerCase();
          const passwordInputs = Array.from(element.querySelectorAll("input[type='password']"));
          const confirmationField = passwordInputs.some((input) =>
            /confirm|confirmation|repeat|retype|again|password2|password[_-]?2|passconf/i.test(
              `${input.getAttribute("name") ?? ""} ${input.id} ${input.getAttribute("placeholder") ?? ""}`
            )
          );
          const registrationButton = Array.from(element.querySelectorAll("button, input[type='submit']")).some((control) =>
            /sign.?up|register|join|create account/i.test(
              `${control.textContent ?? ""} ${control.getAttribute("value") ?? ""} ${control.getAttribute("name") ?? ""}`
            )
          );

          return (
            (/sign.?up|register|registration|join|create.?account/.test(identity) ? 12 : 0) +
            (passwordInputs.length >= 2 ? 8 : 0) +
            (confirmationField ? 6 : 0) +
            (registrationButton ? 4 : 0)
          );
        })
        .catch(() => 0)
    );
    if (!score || score <= (best?.score ?? 0)) continue;

    const candidates = nestedLocator.call(form, selector);
    const candidateCount = await candidates.count().catch(() => 0);
    for (let candidateIndex = 0; candidateIndex < Math.min(candidateCount, 10); candidateIndex += 1) {
      const candidate = candidates.nth(candidateIndex);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      if (!(await isFillableControl(candidate))) continue;
      best = { locator: candidate, score };
      break;
    }
  }

  return best?.locator ?? null;
}

export const EMAIL_FILL_FALLBACK_SELECTOR = [
  "input[type='email']",
  `input[autocomplete='email']${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='email' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='mail' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[id*='email' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[id*='mail' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='email' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='mail' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='email' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[aria-label*='mail' i]${FILLABLE_TEXT_INPUT_FILTER}`
].join(", ");

export const PASSWORD_FILL_FALLBACK_SELECTOR = [
  "input[type='password']:not([name*='confirm' i]):not([id*='confirm' i]):not([name*='repeat' i]):not([id*='repeat' i]):not([disabled])",
  `input[autocomplete='new-password']${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[autocomplete='current-password']${FILLABLE_TEXT_INPUT_FILTER}`
].join(", ");

export const PASSWORD_CONFIRMATION_FILL_FALLBACK_SELECTOR = [
  "input[type='password'][name*='confirm' i]:not([disabled])",
  "input[type='password'][id*='confirm' i]:not([disabled])",
  "input[type='password'][name*='passconf' i]:not([disabled])",
  "input[type='password'][id*='passconf' i]:not([disabled])",
  `input[name*='password_confirmation' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='confirm_password' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='password2' i]${FILLABLE_TEXT_INPUT_FILTER}`
].join(", ");

export const USERNAME_FILL_FALLBACK_SELECTOR = [
  `input[autocomplete='username']${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='username' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[id*='username' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[placeholder*='username' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[name*='profile' i]${FILLABLE_TEXT_INPUT_FILTER}`,
  `input[id*='profile' i]${FILLABLE_TEXT_INPUT_FILTER}`
].join(", ");


export async function firstVisibleSubmitInPopulatedForm(page: Page, selector: string) {
  const forms = page.locator("form");
  const count = await forms.count().catch(() => 0);
  let best: { locator: Locator; score: number } | null = null;

  for (let formIndex = 0; formIndex < Math.min(count, 25); formIndex += 1) {
    const form = forms.nth(formIndex);
    const score = await form
      .evaluate((element) => {
        if (!(element instanceof HTMLFormElement)) return 0;
        const controls = Array.from(element.querySelectorAll("input, textarea, [contenteditable='true']"));
        let populated = 0;
        let hasPassword = false;
        let hasEmail = false;

        for (const control of controls) {
          if (control instanceof HTMLInputElement) {
            if (["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "file"].includes(control.type.toLowerCase())) continue;
            if (!control.value.trim()) continue;
            populated += 1;
            hasPassword ||= control.type.toLowerCase() === "password";
            hasEmail ||= control.type.toLowerCase() === "email" || /email|mail/i.test(`${control.name} ${control.id} ${control.autocomplete}`);
            continue;
          }
          const value = control instanceof HTMLTextAreaElement ? control.value : control.textContent ?? "";
          if (value.trim()) populated += 1;
        }

        if (!populated) return 0;
        const action = element.getAttribute("action") ?? "";
        return populated + (hasPassword ? 5 : 0) + (hasEmail ? 3 : 0) + (/sign.?up|register|join|create/i.test(action) ? 2 : 0);
      })
      .catch(() => 0);
    if (!score || score <= (best?.score ?? 0)) continue;

    const candidates = form.locator(selector);
    const candidateCount = await candidates.count().catch(() => 0);
    for (let candidateIndex = 0; candidateIndex < Math.min(candidateCount, 10); candidateIndex += 1) {
      const candidate = candidates.nth(candidateIndex);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      if (await isDisabledControl(candidate)) continue;
      best = { locator: candidate, score };
      break;
    }
  }

  return best?.locator ?? null;
}


export function fallbackClickSelector(selector: string) {
  const normalized = selector.toLowerCase();
  if (!/(button|submit|btn|signup|sign.?up|register|subscribe|continue|join|create)/i.test(normalized)) return undefined;
  return SUBMIT_CLICK_FALLBACK_SELECTOR;
}


export function fallbackClickTextLabels(selector: string) {
  if (/(signup|sign.?up|register|join|create-account|create account)/i.test(selector) && !/subscribe/i.test(selector)) {
    return SIGNUP_CLICK_FALLBACK_TEXTS;
  }
  return SUBMIT_CLICK_FALLBACK_TEXTS;
}


/**
 * Read-only snapshot taken only after registrationCheckpoint has established an
 * authenticated session.  It deliberately does not follow links or touch a
 * field: these selectors are input for the next, separately reviewed scenario.
 */
export async function capturePostRegistrationEvidence(page: Page, maxFields: number, assignedUsername?: string): Promise<RegistrationProbeEvidence> {
  return page.evaluate(({ limit, assignedUsername }) => {
    const clean = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
    const cssValue = (value: string) => {
      const escaper = (globalThis as { CSS?: { escape?: (input: string) => string } }).CSS?.escape;
      return escaper ? escaper(value) : value.replace(/[\\"']/g, "\\$&");
    };
    const selectorFor = (element: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.getAttribute("id");
      if (id && document.querySelectorAll(`#${cssValue(id)}`).length === 1) return `#${cssValue(id)}`;
      const name = element.getAttribute("name");
      if (name) return `${tag}[name='${cssValue(name)}']`;
      const stableUniqueClass = Array.from(element.classList)
        .filter((className) => /^[a-zA-Z][a-zA-Z0-9_-]{2,80}$/.test(className))
        .filter((className) => !/^(?:active|selected|open|show|hidden|disabled|error|success|loading)$/i.test(className))
        .sort((left, right) => right.length - left.length)
        .find((className) => document.querySelectorAll(`.${cssValue(className)}`).length === 1);
      if (stableUniqueClass) return `.${cssValue(stableUniqueClass)}`;
      const type = element.getAttribute("type");
      if (type) return `${tag}[type='${cssValue(type)}']`;
      const parent = element.parentElement;
      if (!parent) return tag;
      const siblingIndex = Array.from(parent.children).filter((node) => node.tagName === element.tagName).indexOf(element) + 1;
      return `${tag}:nth-of-type(${Math.max(1, siblingIndex)})`;
    };
    const labelFor = (element: Element) => {
      const id = element.getAttribute("id");
      if (id) {
        const label = document.querySelector(`label[for='${cssValue(id)}']`);
        if (label) return clean(label.textContent);
      }
      return clean(element.closest("label")?.textContent) || clean(element.getAttribute("aria-label"));
    };
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const fields = Array.from(document.querySelectorAll("input, textarea, select, iframe, [contenteditable='true']"))
      .filter((element) => visible(element) || (element instanceof HTMLInputElement && element.type === "file"))
      .filter((element) => !(element instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "checkbox", "radio"].includes(element.type)))
      .slice(0, Math.max(1, Math.min(limit, 80)))
      .map((element) => ({
        selector: selectorFor(element),
        tag: element.tagName.toLowerCase(),
        type: element.getAttribute("type") ?? (element instanceof HTMLTextAreaElement ? "textarea" : ""),
        name: element.getAttribute("name") ?? "",
        label: labelFor(element),
        placeholder: element.getAttribute("placeholder") ?? "",
        required: element.hasAttribute("required"),
        accept: element.getAttribute("accept") ?? "",
        ...(element instanceof HTMLSelectElement
          ? {
              options: Array.from(element.options).slice(0, 30).map((option) => ({
                value: clean(option.value),
                label: clean(option.textContent),
                disabled: option.disabled,
                selected: option.selected
              }))
            }
          : {})
      }));
    const navigation = Array.from(document.querySelectorAll("a[href], button, input[type='button'], input[type='submit'], [role='button']"))
      .filter(visible)
      .map((element) => ({
        element,
        text: clean(element.textContent) || clean(element.getAttribute("value")) || clean(element.getAttribute("aria-label")) || clean(element.getAttribute("title"))
      }))
      .filter(({ element, text }) => {
        if (/profile|account|settings|dashboard|edit|website|bio|description|about|submit|save|update|publish|add|post|blog|write|create|enviar|guardar|actualizar|профил|редакт|настройк|аккаунт|сохран|プロフィール|アカウント|設定|編集|自己紹介|ウェブサイト|ホームページ|保存|更新|投稿/i.test(text)) return true;
        if (!assignedUsername || !(element instanceof HTMLAnchorElement) || !element.href) return false;
        try {
          const url = new URL(element.href, window.location.href);
          const sameHost = url.hostname === window.location.hostname;
          const username = assignedUsername.toLowerCase();
          const segments = url.pathname.split("/").map((segment) => decodeURIComponent(segment).toLowerCase()).filter(Boolean);
          return sameHost && segments.includes(username);
        } catch {
          return false;
        }
      })
      .slice(0, 30)
      .map(({ element, text }) => ({
        selector: selectorFor(element),
        text,
        ...(element instanceof HTMLAnchorElement && element.href ? { href: element.href } : {})
      }));
    const captchaChallenges = [
      ...(document.querySelectorAll(".g-recaptcha[data-sitekey]").length === 1 && visible(document.querySelector(".g-recaptcha[data-sitekey]")!)
        ? [{ kind: "recaptcha_v2" as const, siteKeySelector: ".g-recaptcha", responseSelector: "textarea[name='g-recaptcha-response']" }]
        : []),
      ...(document.querySelectorAll(".h-captcha[data-sitekey]").length === 1 && visible(document.querySelector(".h-captcha[data-sitekey]")!)
        ? [{ kind: "hcaptcha" as const, siteKeySelector: ".h-captcha", responseSelector: "textarea[name='h-captcha-response']" }]
        : []),
      ...(document.querySelectorAll(".cf-turnstile[data-sitekey]").length === 1 && visible(document.querySelector(".cf-turnstile[data-sitekey]")!)
        ? [{ kind: "turnstile" as const, siteKeySelector: ".cf-turnstile", responseSelector: "input[name='cf-turnstile-response']" }]
        : [])
    ];
    const publisherForms = Array.from(document.querySelectorAll("form#publisher-box-focus"));
    const publisherForm = publisherForms.length === 1 ? publisherForms[0] : null;
    const publisherTextareas = publisherForm?.querySelectorAll("textarea[name='postText']") ?? [];
    const publisherButtons = publisherForm?.querySelectorAll("button#publisher-button") ?? [];
    const publisherButton = publisherButtons.length === 1 ? publisherButtons[0] : null;
    const publisherLabel = clean(publisherButton?.textContent);
    const woWonderFeed = publisherForm && publisherTextareas.length === 1 && publisherButton instanceof HTMLButtonElement &&
      (publisherLabel === "Share" || publisherLabel === "Post") && publisherButton.type === "button"
      ? {
          formSelector: "#publisher-box-focus" as const,
          textareaSelector: "textarea[name='postText']" as const,
          submitSelector: "button#publisher-button" as const,
          submitLabel: publisherLabel as "Share" | "Post",
          submitType: "button" as const
        }
      : null;
    return {
      url: window.location.href,
      title: clean(document.title),
      fields,
      navigation,
      captchaChallenges,
      ...(woWonderFeed ? { contracts: { woWonderFeed } } : {})
    };
  }, { limit: maxFields, assignedUsername });
}


export function exactObservedInputSelector(input: unknown) {
  if (typeof input !== "string") return null;
  const match = /^input#([A-Za-z][A-Za-z0-9_-]{0,80})$/.exec(input);
  return match && exactObservedStableId(match[1]) ? input : null;
}


/**
 * This function is deliberately made from literal JavaScript. tsx/esbuild
 * can emit a Node-only `__name` helper for nested TypeScript arrows, while
 * Playwright serializes the callback into the remote document. The factory
 * produces a closure-free browser function whose `toString()` is executable
 * in the page realm.
 */
export const inspectExactObservedAuthenticatedLoginDocument = new Function(
  `return (${String.raw`function(contract) {
    const canonical = (input, base) => {
      try {
        const url = new URL(input, base);
        if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
        url.hash = "";
        return url.toString();
      } catch {
        return null;
      }
    };
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const isSubmit = (element) => {
      if (element instanceof HTMLButtonElement) return (element.getAttribute("type") || "submit").trim().toLowerCase() === "submit";
      if (element instanceof HTMLInputElement) return ["submit", "image"].includes((element.getAttribute("type") || "text").trim().toLowerCase());
      return false;
    };
    const sameSelectorMember = (selector, form, expected) => {
      let matches;
      try { matches = Array.from(document.querySelectorAll(selector)); } catch { return false; }
      return matches.length === 1 && matches[0] === expected && form.contains(expected);
    };
    const captcha = document.querySelector("iframe[src*='captcha' i], iframe[src*='challenges.cloudflare.com' i], .captcha, .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], [name*='captcha' i], [id*='captcha' i], [name='cf-turnstile-response']");
    if (captcha) return "captcha";
    const controls = Array.from(document.querySelectorAll("a[href], button, input[type='submit'], input[type='button']"));
    const hasSso = controls.some((element) => /(?:oauth|openid|saml|single.?sign.?on|\\bsso\\b|continue with|sign.?in with|log.?in with)/i.test([
      element.textContent || "",
      element.getAttribute("value") || "",
      element.getAttribute("aria-label") || "",
      element.getAttribute("href") || ""
    ].join(" ")));
    if (hasSso) return "mismatch";
    const current = canonical(location.href, location.href);
    if (!current || current !== contract.observedUrl) return "mismatch";
    let forms;
    try { forms = Array.from(document.querySelectorAll(contract.formSelector)); } catch { return "mismatch"; }
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement) || !visible(forms[0])) return "mismatch";
    const form = forms[0];
    if (form.method.toLowerCase() !== "post") return "mismatch";
    const action = canonical(form.getAttribute("action") || location.href, location.href);
    if (!action || action !== contract.formAction || new URL(action).origin !== location.origin) return "mismatch";
    let identifierMatches;
    let passwordMatches;
    let submitMatches;
    try {
      identifierMatches = Array.from(document.querySelectorAll(contract.identifierSelector));
      passwordMatches = Array.from(document.querySelectorAll(contract.passwordSelector));
      submitMatches = Array.from(document.querySelectorAll(contract.submitSelector));
    } catch {
      return "mismatch";
    }
    if (
      identifierMatches.length !== 1 || passwordMatches.length !== 1 || submitMatches.length !== 1 ||
      !(identifierMatches[0] instanceof HTMLInputElement) || !(passwordMatches[0] instanceof HTMLInputElement) ||
      !(submitMatches[0] instanceof HTMLButtonElement || submitMatches[0] instanceof HTMLInputElement)
    ) return "mismatch";
    const identifier = identifierMatches[0];
    const password = passwordMatches[0];
    const submit = submitMatches[0];
    if (
      !sameSelectorMember(contract.identifierSelector, form, identifier) ||
      !sameSelectorMember(contract.passwordSelector, form, password) ||
      !sameSelectorMember(contract.submitSelector, form, submit) ||
      !visible(identifier) || !visible(password) || !visible(submit) ||
      identifier.disabled || identifier.readOnly || password.disabled || password.readOnly || submit.disabled ||
      identifier.type.toLowerCase() === "hidden" || identifier.type.toLowerCase() === "password" ||
      password.type.toLowerCase() !== "password" || !isSubmit(submit)
    ) return "mismatch";
    const identifierSignal = [identifier.type, identifier.name, identifier.id, identifier.autocomplete, identifier.placeholder].join(" ").toLowerCase();
    if (
      (contract.identifierKind === "email" && identifier.type.toLowerCase() !== "email" && !/email|e-mail/.test(identifierSignal)) ||
      (contract.identifierKind === "username" && !/username|user.?name|user|member|alias/.test(identifierSignal)) ||
      (contract.identifierKind === "username_or_email" && !/identifier|account|login|logon/.test(identifierSignal))
    ) return "mismatch";
    const submitters = Array.from(form.querySelectorAll("button, input")).filter(isSubmit);
    if (submitters.length !== 1 || submitters[0] !== submit) return "mismatch";
    const submitAction = canonical(submit.getAttribute("formaction") || form.getAttribute("action") || location.href, location.href);
    if (!submitAction || submitAction !== action) return "mismatch";
    const accepted = new Set([identifier, password]);
    const unsupportedRequired = Array.from(form.querySelectorAll("input[required], select[required], textarea[required], [aria-required='true']"))
      .filter((element) => {
        if (element instanceof HTMLInputElement && ["hidden", "submit", "image", "button", "reset"].includes(element.type.toLowerCase())) return false;
        return !accepted.has(element);
      });
    return unsupportedRequired.length === 0 ? "ok" : "mismatch";
  }`});`
)() as (contract: ExactObservedAuthenticatedLoginContract) => ExactObservedLoginDocumentStatus;


export function isExactDleOwnedProfileUrl(rawUrl: string, siteDomain: string, username: string) {
  try {
    const url = new URL(rawUrl);
    if (normalizeHost(url.hostname) !== normalizeHost(siteDomain) || !username.trim()) return false;
    const segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    return segments.length === 2 && segments[0] === "user" && segments[1] === username.trim().toLowerCase();
  } catch {
    return false;
  }
}


/**
 * Some public-registration engines render login as an unlabeled icon. Derive
 * only the exact same-origin sibling route from a terminal /register segment;
 * query parameters such as a safe same-site return target are preserved.
 */
export function deriveSameSiteLoginUrlFromRegistration(rawUrl: string, domain: string) {
  try {
    const url = new URL(rawUrl);
    const host = normalizeHost(url.hostname);
    const root = normalizeHost(domain);
    if (url.protocol !== "https:" || url.username || url.password || url.port || (host !== root && !host.endsWith(`.${root}`))) return null;
    const segments = url.pathname.split("/");
    const lastIndex = [...segments].map((segment) => segment.toLowerCase()).lastIndexOf("register");
    if (lastIndex < 0 || segments.slice(lastIndex + 1).some(Boolean)) return null;
    segments[lastIndex] = "login";
    url.pathname = segments.join("/");
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}


/**
 * This is intentionally stricter than a generic account/profile navigation:
 * it accepts an internal link only when its visible label is a known login
 * label or its URL has an unambiguous sign-in route. The caller still requires
 * exactly one result before clicking it.
 */
export function selectSafeLoginNavigationIndexes(candidates: SafeLoginNavigationCandidate[], domain: string) {
  const rootDomain = domain.trim().toLowerCase();
  const loginLabels = new Set([
    "log in", "login", "login here", "login here!", "sign in", "sign-in", "войти", "вход", "ログイン", "anmelden", "connexion", "se connecter",
    "iniciar sesión", "acceder", "entrar", "登录", "登入", "로그인", "giriş"
  ]);
  // Generic `/auth/<provider>` routes are social/OAuth entry points, not the
  // site's assigned-credential login form. Requiring an explicit login token
  // keeps those links from making an otherwise exact Log In route ambiguous.
  const loginRoute = /(?:^|[/_.?&=-])(?:login|logon|signin|sign-in)(?:$|[/_.?&=-])/i;
  const nonLoginRoute = /(?:logout|log-out|signout|sign-out|register|signup|sign-up|join|create-account)/i;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

  return candidates.flatMap((candidate) => {
    if (!candidate.visible || !candidate.href) return [];
    let url: URL;
    try {
      url = new URL(candidate.href);
    } catch {
      return [];
    }
    const host = url.hostname.toLowerCase();
    if (host !== rootDomain && !host.endsWith(`.${rootDomain}`)) return [];
    const route = `${url.pathname}${url.search}`;
    if (nonLoginRoute.test(route)) return [];
    if (!loginLabels.has(normalize(candidate.text)) && !loginRoute.test(route)) return [];
    return [candidate.index];
  });
}


export function phpBb2ProfileLinksForExactUsername(html: string, baseUrl: URL, username: string) {
  const matches: string[] = [];
  const anchorPattern = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const text = decodeBasicHtmlEntities(match[3].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (text.toLowerCase() !== username.toLowerCase()) continue;
    const href = decodeBasicHtmlEntities(match[2]);
    if (/mode=viewprofile/i.test(href) && /(?:[?&]|&amp;)u=\d+/i.test(match[2])) matches.push(new URL(href, baseUrl).toString());
  }
  return matches;
}
