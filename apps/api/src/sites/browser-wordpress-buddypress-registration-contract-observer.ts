import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  WordpressBuddyPressContractBackfillPreparation,
  WordpressBuddyPressContractBackfillSkipReason,
  WordpressBuddyPressRegistrationObservation
} from "./wordpress-buddypress-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserWordpressBuddyPressContractObserver {
  observe(preparation: WordpressBuddyPressContractBackfillPreparation): Promise<BrowserWordpressBuddyPressContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserWordpressBuddyPressContractObservationResult =
  | { observation: WordpressBuddyPressRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<WordpressBuddyPressContractBackfillSkipReason, "invalid" | "redirect_not_registration"> };

/**
 * This observer intentionally performs anonymous GET navigation only. It
 * never fills, checks, clicks, submits, registers, invokes a CAPTCHA
 * provider, or creates a job. The profile inspection, when available, is a
 * second anonymous GET to already-stored public evidence.
 */
export async function createBrowserWordpressBuddyPressContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserWordpressBuddyPressContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow WordPress/BuddyPress contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_not_registration" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);

        const formSelector = preparation.family === "wordpress" ? "form#registerform[name='registerform']" : "form#signup_form[name='signup_form']";
        const form = page.locator(formSelector);
        const formCount = await form.count().catch(() => 0);
        const base = emptyObservation(preparation, page.url(), formCount);
        // This callback runs in the browser realm.  It must classify the
        // selected exact form itself rather than closing over `preparation`
        // or a module helper that the page cannot resolve.
        const facts = formCount === 1 ? await form.evaluate((element) => {
          if (!(element instanceof HTMLFormElement)) return null;
          const family = element.id === "registerform" && element.getAttribute("name") === "registerform" ? "wordpress" : "buddypress";
          const count = (selector: string) => element.querySelectorAll(selector).length;
          const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
          const hcaptchaWidgets = Array.from(element.querySelectorAll<HTMLElement>(".h-captcha[data-sitekey]"));
          const siteKeys = hcaptchaWidgets.map((item) => item.getAttribute("data-sitekey")?.trim() ?? "").filter(Boolean);
          const hcaptchaResponseCount = count("textarea[name='h-captcha-response']");
          const hasUnsupportedCaptcha = Boolean(element.querySelector("iframe[src*='recaptcha' i], .g-recaptcha, textarea[name='g-recaptcha-response'], .cf-turnstile, iframe[src*='challenges.cloudflare.com' i], [class*='turnstile' i], [id*='turnstile' i], [class*='bot-challenge' i], [id*='bot-challenge' i]")) ||
            Boolean(document.querySelector("iframe[src*='challenges.cloudflare.com' i], [class*='bot-challenge' i], [id*='bot-challenge' i]"));
          const captcha = hasUnsupportedCaptcha ? "unsupported" as const : hcaptchaWidgets.length || hcaptchaResponseCount ? "hcaptcha" as const : "none" as const;
          const allowed = family === "wordpress"
            ? new Set(["user_login", "user_email", "wp-submit", "h-captcha-response"])
            : new Set(["signup_username", "signup_email", "signup_password", "signup_password_confirm", "signup_submit", "signup_with_blog", "h-captcha-response"]);
          const unsupportedRequiredClipAount = controls.filter((control) => {
            if (control.disabled) return false;
            if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "image"].includes((control.type || "text").toLowerCase())) return false;
            return !allowed.has(control.getAttribute("name") ?? "");
          }).length;
          return {
            formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
            usernameCount: family === "wordpress" ? count("input#user_login[name='user_login'][type='text']") : count("input#signup_username[name='signup_username'][type='text']"),
            emailCount: family === "wordpress" ? count("input#user_email[name='user_email'][type='email']") : count("input#signup_email[name='signup_email'][type='email']"),
            passwordCount: family === "wordpress" ? 0 : count("input#signup_password[name='signup_password'][type='password']"),
            passwordConfirmationCount: family === "wordpress" ? 0 : count("input#signup_password_confirm[name='signup_password_confirm'][type='password']"),
            submitCount: family === "wordpress" ? count("input#wp-submit[name='wp-submit'][type='submit']") : count("input#signup_submit[name='signup_submit'][type='submit']"),
            unsupportedRequiredClipAount,
            captcha,
            hcaptchaWidgetCount: hcaptchaWidgets.length,
            hcaptchaResponseCount,
            hcaptchaSiteKey: siteKeys.length === 1 ? siteKeys[0] : null
          };
        }).catch(() => null) : null;
        const withForm = facts ? { ...base, ...facts } : base;
        if (!preparation.publicProfileExampleUrl) return { observation: withForm, reason: null };

        await assertPublicCandidateUrl(preparation.publicProfileExampleUrl);
        const profileResponse = await page.goto(preparation.publicProfileExampleUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
        const html = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
        return {
          observation: {
            ...withForm,
            publicProfileExampleUrl: preparation.publicProfileExampleUrl,
            publicProfileFinalUrl: page.url(),
            publicProfileHttpStatus: profileResponse?.status() ?? 599,
            publicProfileMarkerDetected: publicProfileMarker(preparation.family, html)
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

function emptyFacts() {
  return {
    formActionUrl: null,
    usernameCount: 0,
    emailCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    submitCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha: "none" as const,
    hcaptchaWidgetCount: 0,
    hcaptchaResponseCount: 0,
    hcaptchaSiteKey: null
  };
}

function emptyObservation(preparation: WordpressBuddyPressContractBackfillPreparation, observedUrl: string, formCount: number): WordpressBuddyPressRegistrationObservation {
  return {
    family: preparation.family,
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

function publicProfileMarker(family: WordpressBuddyPressContractBackfillPreparation["family"], html: string) {
  const visible = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  if (/\b(?:id|name)\s*=\s*["'](?:loginform|registerform|signup_form)["']|\bwp-login\.php\b/i.test(visible)) return false;
  return family === "wordpress"
    ? /\brel\s*=\s*["'][^"']*author|\bclass\s*=\s*["'][^"']*\bauthor(?:-|\b)|itemtype\s*=\s*["'][^"']*schema\.org\/(?:Person|ProfilePage)/i.test(visible)
    : /\bid\s*=\s*["']item-header["']|\bclass\s*=\s*["'][^"']*\b(?:bp-user|buddypress|member-header)\b/i.test(visible);
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await dynamicImport("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}

async function closeQuietly(target: { close(): Promise<void> }) { await target.close().catch(() => undefined); }
