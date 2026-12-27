import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  BbpressContractBackfillPreparation,
  BbpressContractBackfillSkipReason,
  BbpressRegistrationObservation
} from "./bbpress-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserBbpressContractObserver {
  observe(preparation: BbpressContractBackfillPreparation): Promise<BrowserBbpressContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserBbpressContractObservationResult =
  | { observation: BbpressRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<BbpressContractBackfillSkipReason, "invalid" | "redirect_not_registration"> };

/**
 * Anonymous browser observer for WordPress+bbPress only. It can navigate
 * document GETs and read DOM facts; it has no fill/click/submit/solver/job
 * action at all. The optional profile verification is another anonymous GET.
 */
export async function createBrowserBbpressContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserBbpressContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow bbPress registration-contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_not_registration" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(3_000, options.timeoutMs) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
        const form = page.locator("form#registerform[name='registerform']");
        const formCount = await form.count().catch(() => 0);
        const base = emptyObservation(preparation, page.url(), formCount);
        // The callback is evaluated in the page realm, so it cannot call
        // module helpers from Node.
        const facts = formCount === 1 ? await form.evaluate(inspectBbpressRegistrationFormInBrowser).catch(() => null) : null;
        const withForm = facts ? { ...base, ...facts } : base;
        if (!preparation.publicProfileExampleUrl) return { observation: withForm, reason: null };

        await assertPublicCandidateUrl(preparation.publicProfileExampleUrl);
        const profileResponse = await page.goto(preparation.publicProfileExampleUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(3_000, options.timeoutMs) }).catch(() => undefined);
        const html = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
        return {
          observation: {
            ...withForm,
            publicProfileExampleUrl: preparation.publicProfileExampleUrl,
            publicProfileFinalUrl: page.url(),
            publicProfileHttpStatus: profileResponse?.status() ?? 599,
            publicProfileMarkerDetected: isBbpressProfileDocument(html)
          },
          reason: null
        };
      } catch {
        return { observation: null, reason: "invalid" };
      } finally {
        if (context) await closeQuietly(context);
        else if (page) await closeQuietly(page);
      }
    },
    async close() { await closeQuietly(browser); }
  };
}

/** Self-contained callback for `Locator.evaluate`; browser realm only. */
export function inspectBbpressRegistrationFormInBrowser(element: Element) {
  const emptyFacts = () => ({
    formActionUrl: null,
    usernameCount: 0,
    emailCount: 0,
    submitCount: 0,
    passwordCount: 0,
    unsupportedVisibleClipAount: 0,
    captchaOrBotDetected: false
  });
  if (!(element instanceof HTMLFormElement)) return emptyFacts();
  const isVisibleControl = (control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => {
    if (control.disabled) return false;
    if (control instanceof HTMLInputElement) return !["hidden", "submit", "button", "reset", "image"].includes((control.type || "text").toLowerCase());
    return true;
  };
  const count = (selector: string) => element.querySelectorAll(selector).length;
  const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
  const captchaOrBotDetected = Boolean(element.querySelector("iframe[src*='captcha' i], iframe[src*='challenges.cloudflare.com' i], .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='h-captcha-response'], textarea[name='g-recaptcha-response'], input[name='cf-turnstile-response']")) ||
    Boolean(document.querySelector("iframe[src*='challenges.cloudflare.com' i], [class*='bot-challenge' i], [id*='bot-challenge' i]"));
  const allowed = new Set(["user_login", "user_email", "wp-submit"]);
  const unsupportedVisibleClipAount = controls.filter((control) => isVisibleControl(control) && !allowed.has(control.getAttribute("name") ?? "")).length;
  return {
    formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
    usernameCount: count("input#user_login[name='user_login'][type='text']"),
    emailCount: count("input#user_email[name='user_email'][type='email']"),
    submitCount: count("input#wp-submit[name='wp-submit'][type='submit']"),
    passwordCount: count("input[type='password']"),
    unsupportedVisibleClipAount,
    captchaOrBotDetected
  };
}

function emptyFacts() {
  return {
    formActionUrl: null,
    usernameCount: 0,
    emailCount: 0,
    submitCount: 0,
    passwordCount: 0,
    unsupportedVisibleClipAount: 0,
    captchaOrBotDetected: false
  };
}

function emptyObservation(preparation: BbpressContractBackfillPreparation, observedUrl: string, formCount: number): BbpressRegistrationObservation {
  return {
    observedUrl,
    observedAt: new Date().toISOString(),
    formCount,
    ...emptyFacts(),
    publicProfileExampleUrl: preparation.publicProfileExampleUrl,
    publicProfileFinalUrl: null,
    publicProfileHttpStatus: null,
    publicProfileMarkerDetected: false
  };
}

function isBbpressProfileDocument(html: string) {
  const visible = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  if (/\b(?:id|name)\s*=\s*["'](?:loginform|registerform)["']|\bwp-login\.php\b/i.test(visible)) return false;
  return /\bid\s*=\s*["']bbp-user-wrapper["']|\bid\s*=\s*["']bbp-user-body["']|\bclass\s*=\s*["'][^"']*\b(?:bbp-user|bbpress)\b/i.test(visible);
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}

async function closeQuietly(target: { close(): Promise<void> }) { await target.close().catch(() => undefined); }
