import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  PhpbbXenforoContractBackfillPreparation,
  PhpbbXenforoContractBackfillSkipReason,
  PhpbbXenforoRegistrationObservation
} from "./phpbb-xenforo-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(fn: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserPhpbbXenforoContractObserver {
  observe(preparation: PhpbbXenforoContractBackfillPreparation): Promise<BrowserPhpbbXenforoContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserPhpbbXenforoContractObservationResult =
  | { observation: PhpbbXenforoRegistrationObservation; reason: null }
  | { observation: null; reason: PhpbbXenforoContractBackfillSkipReason };

/**
 * Read-only by construction: it creates a fresh context, navigates with GET,
 * and reads DOM facts.  It never fills, checks, clicks, submits, solves a
 * CAPTCHA, opens a profile page, or starts a registration job.
 */
export async function createBrowserPhpbbXenforoContractObserver(options: { timeoutMs: number; settleMs: number }): Promise<BrowserPhpbbXenforoContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow phpBB/XenForo contract observer/1.0",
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
        const selector = preparation.family === "phpbb2"
          ? "form[action*='profile.php']"
          : preparation.family === "phpbb3" ? "form#register" : "form:has(#js-signUpButton)";
        const form = page.locator(selector);
        const formCount = await form.count().catch(() => 0);
        if (formCount !== 1) return { observation: emptyObservation(preparation, page.url(), formCount), reason: null };
        // Playwright evaluates this callback inside the page, not in this
        // Node.js module. Keep each family branch self-contained so a real
        // registration form cannot silently turn into an invalid observation
        // because a module helper or `preparation` closure is unavailable.
        const facts = preparation.family === "phpbb2"
          ? await form.evaluate((element) => {
            if (!(element instanceof HTMLFormElement)) return null;
            const count = (selector: string) => element.querySelectorAll(selector).length;
            const profile = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
              .map((link) => link.href)
              .find((href) => {
                try {
                  const url = new URL(href);
                  return /\/profile\.php$/i.test(url.pathname) &&
                    url.searchParams.get("mode")?.toLowerCase() === "viewprofile" &&
                    /^\d+$/.test(url.searchParams.get("u") ?? "");
                } catch {
                  return false;
                }
              }) ?? null;
            const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
            const unsupportedRequiredClipAount = controls.filter((control) => {
              const type = control instanceof HTMLInputElement ? (control.type || "text").toLowerCase() : "";
              if (["hidden", "submit", "button", "reset", "image"].includes(type) || control.disabled) return false;
              const required = control.required || control.getAttribute("aria-required") === "true";
              return required && !new Set(["username", "email", "new_password", "password_confirm", "website", "confirm_code"]).has(control.getAttribute("name") ?? "");
            }).length;
            const tokenOrBot = element.querySelector("iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='h-captcha-response'], textarea[name='g-recaptcha-response'], [class*='turnstile' i], [id*='turnstile' i], [class*='bot-challenge' i]") ||
              document.querySelector("iframe[src*='challenges.cloudflare.com' i], *[class*='bot-challenge' i]");
            const image = element.querySelector("img[src*='mode=confirm' i], img[src*='captcha' i], input[name='confirm_code']");
            return {
              formId: element.id || null,
              formName: element.getAttribute("name"),
              formAction: element.action || null,
              usernameCount: count("input[name='username']"),
              emailCount: count("input[name='email']"),
              passwordCount: count("input[name='new_password']"),
              passwordConfirmationCount: count("input[name='password_confirm']"),
              websiteCount: count("input[name='website']"),
              submitCount: count("input[name='submit'][type='submit']"),
              acceptCheckboxCount: count("input[type='checkbox']"),
              unsupportedRequiredClipAount,
              captchaKind: tokenOrBot ? "token_or_bot" as const : image ? "image" as const : "none" as const,
              publicProfileExampleUrl: profile
            };
          }).catch(() => null)
          : preparation.family === "phpbb3"
          ? await form.evaluate((element) => {
            if (!(element instanceof HTMLFormElement)) return null;
            const count = (selector: string) => element.querySelectorAll(selector).length;
            const profile = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
              .map((link) => link.href)
              .find((href) => {
                try {
                  const url = new URL(href);
                  return /\/memberlist\.php$/i.test(url.pathname) &&
                    url.searchParams.get("mode")?.toLowerCase() === "viewprofile" &&
                    /^\d+$/.test(url.searchParams.get("u") ?? "");
                } catch {
                  return false;
                }
              }) ?? null;
            const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
            const unsupportedRequiredClipAount = controls.filter((control) => {
              const type = control instanceof HTMLInputElement ? (control.type || "text").toLowerCase() : "";
              if (["hidden", "submit", "button", "reset", "image"].includes(type) || control.disabled) return false;
              const required = control.required || control.getAttribute("aria-required") === "true";
              return required && !new Set(["username", "email", "new_password", "password_confirm"]).has(control.getAttribute("name") ?? "");
            }).length;
            const tokenOrBot = element.querySelector("iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='h-captcha-response'], textarea[name='g-recaptcha-response'], [class*='turnstile' i], [id*='turnstile' i], [class*='bot-challenge' i]") ||
              document.querySelector("iframe[src*='challenges.cloudflare.com' i], *[class*='bot-challenge' i]");
            const image = element.querySelector("img[src*='mode=confirm' i], img[src*='captcha' i], input[name='confirm_code']");
            return {
              formId: element.id || null,
              formName: element.getAttribute("name"),
              formAction: element.action || null,
              usernameCount: count("input[name='username']"),
              emailCount: count("input[name='email']"),
              passwordCount: count("input[name='new_password']"),
              passwordConfirmationCount: count("input[name='password_confirm']"),
              websiteCount: 0,
              submitCount: count("input[name='submit'][type='submit']"),
              acceptCheckboxCount: count("input[type='checkbox']"),
              unsupportedRequiredClipAount,
              captchaKind: tokenOrBot ? "token_or_bot" as const : image ? "image" as const : "none" as const,
              publicProfileExampleUrl: profile
            };
          }).catch(() => null)
          : await form.evaluate((element) => {
            if (!(element instanceof HTMLFormElement)) return null;
            const count = (selector: string) => element.querySelectorAll(selector).length;
            const profile = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
              .map((link) => link.href)
              .find((href) => {
                try {
                  const url = new URL(href);
                  return /^\/members\/[a-z0-9][a-z0-9._-]{0,119}\.\d+\/?$/i.test(url.pathname) && !url.search && !url.hash;
                } catch {
                  return false;
                }
              }) ?? null;
            const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
            const unsupportedRequiredClipAount = controls.filter((control) => {
              const type = control instanceof HTMLInputElement ? (control.type || "text").toLowerCase() : "";
              if (["hidden", "submit", "button", "reset", "image"].includes(type) || control.disabled) return false;
              const required = control.required || control.getAttribute("aria-required") === "true";
              return required && !new Set(["username", "email", "password", "password_confirm", "accept", "email_hp"]).has(control.getAttribute("name") ?? "");
            }).length;
            const tokenOrBot = element.querySelector("iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], .h-captcha, .g-recaptcha, .cf-turnstile, [data-sitekey], textarea[name='h-captcha-response'], textarea[name='g-recaptcha-response'], [class*='turnstile' i], [id*='turnstile' i], [class*='bot-challenge' i]") ||
              document.querySelector("iframe[src*='challenges.cloudflare.com' i], *[class*='bot-challenge' i]");
            const image = element.querySelector("img[src*='mode=confirm' i], img[src*='captcha' i], input[name='confirm_code']");
            return {
              formId: element.id || null,
              formName: element.getAttribute("name"),
              formAction: element.action || null,
              usernameCount: count("input[name='username']"),
              emailCount: count("input[name='email']"),
              passwordCount: count("input[name='password']"),
              passwordConfirmationCount: count("input[name='password_confirm']"),
              websiteCount: 0,
              submitCount: count("#js-signUpButton"),
              acceptCheckboxCount: count("input[type='checkbox'][name='accept']"),
              unsupportedRequiredClipAount,
              captchaKind: tokenOrBot ? "token_or_bot" as const : image ? "image" as const : "none" as const,
              publicProfileExampleUrl: profile
            };
          }).catch(() => null);
        if (!facts) return { observation: null, reason: "invalid" };
        return {
          observation: {
            family: preparation.family,
            observedUrl: page.url(),
            observedAt: new Date().toISOString(),
            formCount,
            ...facts
          },
          reason: null
        };
      } catch {
        return { observation: null, reason: "invalid" };
      } finally {
        if (context) await context.close().catch(() => undefined);
        else if (page) await page.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

function emptyObservation(preparation: PhpbbXenforoContractBackfillPreparation, observedUrl: string, formCount: number): PhpbbXenforoRegistrationObservation {
  return {
    family: preparation.family,
    observedUrl,
    observedAt: new Date().toISOString(),
    formCount,
    formId: null,
    formName: null,
    formAction: null,
    usernameCount: 0,
    emailCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    websiteCount: 0,
    submitCount: 0,
    acceptCheckboxCount: 0,
    unsupportedRequiredClipAount: 0,
    captchaKind: "none",
    publicProfileExampleUrl: null
  };
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await dynamicImport("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
