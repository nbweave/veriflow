import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  AuthenticatedLoginObservation,
  LoginContractBackfillPreparation,
  LoginContractBackfillSkipReason
} from "./login-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserAuthenticatedLoginContractObserver {
  observe(preparation: LoginContractBackfillPreparation): Promise<BrowserAuthenticatedLoginContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserAuthenticatedLoginContractObservationResult =
  | { observation: AuthenticatedLoginObservation; reason: null }
  | { observation: null; reason: Extract<LoginContractBackfillSkipReason, "invalid" | "http_status" | "navigation_timeout" | "navigation_error"> };

/**
 * Anonymous GET-only contract observation. The fresh context, safe request
 * routing, and absence of form interaction are intentional: this records a
 * local login form but cannot authenticate, register, solve a CAPTCHA, or
 * mutate a candidate.
 */
export async function createBrowserAuthenticatedLoginContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserAuthenticatedLoginContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        try {
          await assertPublicCandidateUrl(preparation.loginEntryUrl);
        } catch {
          // URL preflight failures are intentionally not exposed as a network
          // diagnostic: they may include resolver details and are not proof of
          // the target's login behavior.
          return { observation: null, reason: "invalid" };
        }
        context = await browser.newContext({
          userAgent: "VeriFlow authenticated login contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        let response: { status(): number } | null;
        try {
          response = await page.goto(preparation.loginEntryUrl, {
            waitUntil: "domcontentloaded",
            timeout: options.timeoutMs
          });
        } catch (error) {
          return { observation: null, reason: classifyAuthenticatedLoginNavigationFailure(error) };
        }
        if (!response) return { observation: null, reason: "navigation_error" };
        if (response.status() >= 400) return { observation: null, reason: "http_status" };
        const body = page.locator("body");
        let facts: Omit<AuthenticatedLoginObservation, "observedUrl" | "observedAt">;
        try {
          await body.waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
          if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
          facts = await body.evaluate(inspectAuthenticatedLoginDocumentInBrowser);
        } catch (error) {
          return { observation: null, reason: classifyAuthenticatedLoginNavigationFailure(error) };
        }
        return {
          observation: {
            observedUrl: page.url(),
            observedAt: new Date().toISOString(),
            ...facts
          },
          reason: null
        };
      } catch (error) {
        return { observation: null, reason: classifyAuthenticatedLoginNavigationFailure(error) };
      } finally {
        await page?.close().catch(() => undefined);
        await context?.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

/**
 * Maps a Playwright failure to a small safe diagnostic vocabulary. The source
 * message is intentionally discarded and never becomes an observation fact.
 */
export function classifyAuthenticatedLoginNavigationFailure(error: unknown): "navigation_timeout" | "navigation_error" {
  const message = error instanceof Error ? error.message : String(error);
  return /\btimeout\b|timed out|deadline exceeded/i.test(message) ? "navigation_timeout" : "navigation_error";
}

/**
 * This literal is evaluated into a plain browser-realm function below. Do not
 * turn it into a TypeScript callback: tsx/esbuild injects a Node-only
 * `__name` helper into local arrows, and Playwright serializes that helper
 * reference into the remote page. A static JS source string is deliberately
 * more robust than a transpiled closure for this boundary.
 */
const AUTHENTICATED_LOGIN_DOCUMENT_INSPECTOR_SOURCE = String.raw`
function(root) {
  const baseUrl = location.href;
  const stableId = (input) => /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
  const normalize = (input) => (input ?? "").replace(/\s+/g, " ").trim();
  const isVisible = (element) => {
    const html = element;
    const style = window.getComputedStyle(html);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = html.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const isSubmit = (element) => {
    if (element instanceof HTMLButtonElement) return (element.getAttribute("type") ?? "submit").trim().toLowerCase() === "submit";
    if (element instanceof HTMLInputElement) return ["submit", "image"].includes((element.getAttribute("type") ?? "text").trim().toLowerCase());
    return false;
  };
  const isPotentialLoginForm = (form) => {
    const controls = Array.from(form.querySelectorAll("input"));
    if (controls.filter((control) => control.type.toLowerCase() === "password").length === 0) return false;
    const identity = normalize([form.id, form.getAttribute("name"), form.getAttribute("class"), form.getAttribute("action")].join(" ")).toLowerCase();
    const buttons = normalize(Array.from(form.querySelectorAll("button, input[type='submit'], input[type='image']"))
      .map((control) => [control.textContent ?? "", control.getAttribute("value"), control.getAttribute("name")].join(" ")).join(" ")).toLowerCase();
    const login = /log.?in|sign.?in|logon|authenticate|member\.php\?mod=logging|[?&](?:action|mode|do)=(?:login|signin|logging)/.test([identity, buttons].join(" "));
    const registration = /sign.?up|register|registration|join|create.?account|new.?account/.test([identity, buttons].join(" "));
    return login && !registration;
  };
  const originFor = (input) => {
    try { return new URL(input || baseUrl, baseUrl); } catch { return null; }
  };
  const hasCaptcha = Boolean(root.querySelector(
    "iframe[src*='captcha' i], .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response'], input[name='cf-turnstile-response'], img[src*='captcha' i], [name*='captcha' i], [id*='captcha' i]"
  ));
  const pageText = normalize(root.textContent).toLowerCase();
  const hasBotChallenge = Boolean(root.querySelector("iframe[src*='challenges.cloudflare.com' i], [class*='bot-challenge' i], [id*='bot-challenge' i]")) ||
    ["verify you are human", "checking your browser", "performing security verification", "just a moment"].some((marker) => pageText.includes(marker));
  const hasSso = Array.from(root.querySelectorAll("a[href], button, input[type='submit'], input[type='button']"))
    .some((element) => {
      const label = normalize([element.textContent ?? "", element.getAttribute("value"), element.getAttribute("aria-label"), element.getAttribute("href")].join(" ")).toLowerCase();
      return /(?:oauth|openid|saml|single.?sign.?on|\bsso\b|continue with|sign.?in with|log.?in with)/.test(label);
    });

  const forms = Array.from(root.querySelectorAll("form"))
    .filter(isVisible)
    .filter((form) => form instanceof HTMLFormElement)
    .filter(isPotentialLoginForm);
  const form = forms.length === 1 ? forms[0] : null;
  const empty = {
    formCount: forms.length,
    formId: null,
    formAction: null,
    formActionSameOrigin: false,
    identifierSelector: null,
    identifierKind: null,
    passwordSelector: null,
    submitSelector: null,
    submitCount: 0,
    unsupportedRequiredClipAount: 0,
    captchaDetected: hasCaptcha,
    botChallengeDetected: hasBotChallenge,
    ssoDetected: hasSso,
    externalFormActionDetected: false
  };
  if (!form) return empty;

  const formId = stableId(form.id);
  const formActionUrl = originFor(form.getAttribute("action"));
  const formAction = formActionUrl?.toString() ?? null;
  const formActionSameOrigin = Boolean(formActionUrl && formActionUrl.origin === new URL(baseUrl).origin);
  const controls = Array.from(form.querySelectorAll("input"));
  const passwordInputs = controls.filter((control) => control.type.toLowerCase() === "password" && !control.disabled && !control.readOnly);
  const identifiers = controls.filter((control) => {
    if (control.disabled || control.readOnly || control.type.toLowerCase() === "hidden" || control.type.toLowerCase() === "password") return false;
    const identity = [control.type, control.name, control.id, control.autocomplete, control.placeholder].join(" ").toLowerCase();
    return control.type.toLowerCase() === "email" || /email|e-mail|username|user.?name|login|logon|identifier|account|alias|member/.test(identity);
  });
  const identifier = identifiers.length === 1 ? identifiers[0] : null;
  const identifierIdentity = identifier ? [identifier.type, identifier.name, identifier.id, identifier.autocomplete, identifier.placeholder].join(" ").toLowerCase() : "";
  const identifierKind = !identifier ? null
    : /email|e-mail/.test(identifierIdentity) ? "email"
      : /identifier|account|login|logon/.test(identifierIdentity) ? "username_or_email"
        : "username";
  const password = passwordInputs.length === 1 ? passwordInputs[0] : null;
  const submitControls = Array.from(form.querySelectorAll("button, input")).filter(isSubmit);
  const submit = submitControls.length === 1 ? submitControls[0] : null;
  const submitId = submit ? stableId(submit.id) : null;
  const submitSelector = submitId ? "#" + submitId
    : formId && submit instanceof HTMLButtonElement && submit.getAttribute("type")?.toLowerCase() === "submit" ? "form#" + formId + " button[type='submit']"
      : formId && submit instanceof HTMLInputElement && submit.getAttribute("type")?.toLowerCase() === "submit" ? "form#" + formId + " input[type='submit']"
        : null;
  const accepted = new Set([identifier, password].filter(Boolean));
  const unsupportedRequiredClipAount = Array.from(form.querySelectorAll("input[required], select[required], textarea[required], [aria-required='true']"))
    .filter((control) => {
      if (control instanceof HTMLInputElement && ["hidden", "submit", "image", "button", "reset"].includes(control.type.toLowerCase())) return false;
      return !accepted.has(control);
    }).length;
  const submitAction = submit ? originFor(submit.getAttribute("formaction")) : null;
  const externalFormActionDetected = !formActionSameOrigin || Boolean(submitAction && submitAction.origin !== new URL(baseUrl).origin);
  return {
    formCount: forms.length,
    formId: formId,
    formAction,
    formActionSameOrigin,
    identifierSelector: identifier && stableId(identifier.id) ? "input#" + stableId(identifier.id) : null,
    identifierKind,
    passwordSelector: password && stableId(password.id) ? "input#" + stableId(password.id) : null,
    submitSelector,
    submitCount: submitControls.length,
    unsupportedRequiredClipAount,
    captchaDetected: hasCaptcha,
    botChallengeDetected: hasBotChallenge,
    ssoDetected: hasSso,
    externalFormActionDetected
  };
}
`;

/**
 * The generated function has no lexical closure and its `.toString()` remains
 * valid JavaScript when Playwright evaluates it in the remote document.
 */
export const inspectAuthenticatedLoginDocumentInBrowser = new Function(
  `return (${AUTHENTICATED_LOGIN_DOCUMENT_INSPECTOR_SOURCE});`
)() as (root: Element) => Omit<AuthenticatedLoginObservation, "observedUrl" | "observedAt">;

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await dynamicImport("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
