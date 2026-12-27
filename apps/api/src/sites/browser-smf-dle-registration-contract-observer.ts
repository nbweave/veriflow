import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  SmfDleContractBackfillPreparation,
  SmfDleContractBackfillSkipReason,
  SmfDleRegistrationObservation
} from "./smf-dle-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserSmfDleContractObserver {
  observe(preparation: SmfDleContractBackfillPreparation): Promise<BrowserSmfDleContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserSmfDleContractObservationResult =
  | { observation: SmfDleRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<SmfDleContractBackfillSkipReason, "invalid" | "redirect_non_registration"> };

/**
 * GET-only observer for the compiled SMF and DataLife Engine families. It
 * never fills a form, clicks a control, submits, creates a job, or calls a
 * CAPTCHA provider. The optional historical profile check is another GET.
 */
export async function createBrowserSmfDleContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserSmfDleContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow SMF/DLE contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_non_registration" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);

        const observedUrl = page.url();
        const form = page.locator("form#registration[name='registration']");
        const formCount = await form.count().catch(() => 0);
        const base = emptyObservation(preparation, observedUrl, formCount);
        // `Locator.evaluate` serializes its callback into the page.  Keep
        // every DOM helper here: module-scope functions do not exist in the
        // browser realm and would silently turn a valid form into no facts.
        const facts = formCount === 1 ? await form.evaluate((element) => {
          if (!(element instanceof HTMLFormElement)) return null;
          const count = (selector: string) => element.querySelectorAll(selector).length;
          const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
          const hasBotOrToken = Boolean(element.querySelector("iframe[src*='recaptcha'], .g-recaptcha, textarea[name='g-recaptcha-response'], .cf-turnstile, [class*='turnstile' i], [data-sitekey]:not(.h-captcha)"));
          const hcaptchaWidgets = element.querySelectorAll(".h-captcha[data-sitekey]").length;
          const hcaptchaResponses = element.querySelectorAll("textarea[name='h-captcha-response']").length;
          const dleImages = element.querySelectorAll("img[src*='engine/modules/antibot']").length;
          const dleResponse = element.querySelectorAll("input[name='sec_code']").length;
          const captcha = hasBotOrToken
            ? "other" as const
            : hcaptchaWidgets || hcaptchaResponses
              ? hcaptchaWidgets === 1 && hcaptchaResponses === 1 ? "hcaptcha" as const : "other" as const
              : dleImages || dleResponse
                ? dleImages === 1 && dleResponse === 1 ? "dle_image" as const : "other" as const
                : element.querySelector("img[src*='captcha' i], input[name*='captcha' i], input[name='confirm_code']") ? "other" as const : "none" as const;
          const submitControls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button"))
            .filter((control) => {
              const type = (control.getAttribute("type") ?? (control instanceof HTMLButtonElement ? "submit" : "text")).trim().toLowerCase();
              return type === "submit" || type === "image";
            });
          const onlySubmit = submitControls.length === 1 ? submitControls[0] : null;
          const submitName = onlySubmit?.getAttribute("name");
          const submitSelector: SmfDleRegistrationObservation["submitSelector"] = onlySubmit instanceof HTMLInputElement && submitName === "regSubmit" && onlySubmit.type === "submit"
            ? "input[name='regSubmit']"
            : onlySubmit instanceof HTMLButtonElement && submitName === "submit" && (onlySubmit.type === "submit" || !onlySubmit.getAttribute("type"))
              ? "button[name='submit']"
              : onlySubmit instanceof HTMLInputElement && submitName === "submit" && onlySubmit.type === "submit"
                ? "input[name='submit']"
                : null;
          const allowed = new Set(["user", "email", "passwrd1", "passwrd2", "name", "password1", "password2", "sec_code"]);
          const unsupportedRequiredClipAount = controls.filter((control) => {
            if (!control.required || control.disabled) return false;
            if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "image", "checkbox", "radio"].includes(control.type)) return false;
            return !allowed.has(control.getAttribute("name")?.trim() ?? "");
          }).length;
          return {
            formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
            usernameCount: count("input[name='user'], input[name='name']"),
            emailCount: count("input[name='email']"),
            passwordCount: count("input[name='passwrd1'], input[name='password1']"),
            passwordConfirmationCount: count("input[name='passwrd2'], input[name='password2']"),
            submitCount: submitControls.length,
            submitSelector,
            requiredCheckboxCount: controls.filter((control) => control instanceof HTMLInputElement && control.type === "checkbox" && control.required).length,
            unsupportedRequiredClipAount,
            captcha,
            botChallengeDetected: Boolean(element.querySelector("iframe[src*='challenges.cloudflare.com'], .cf-turnstile, [class*='turnstile' i], [class*='bot-challenge' i], [id*='bot-challenge' i]"))
          };
        }).catch(() => null) : null;
        const withForm = facts ? { ...base, ...facts } : base;
        if (!preparation.publicProfileExampleUrl) return { observation: withForm, reason: null };

        // A public-profile check is deliberately after the registration-form
        // observation and has no relationship to a browser login or submit.
        await assertPublicCandidateUrl(preparation.publicProfileExampleUrl);
        const profileResponse = await page.goto(preparation.publicProfileExampleUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
        const profileHtml = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
        return {
          observation: {
            ...withForm,
            publicProfileExampleUrl: preparation.publicProfileExampleUrl,
            publicProfileFinalUrl: page.url(),
            publicProfileHttpStatus: profileResponse?.status() ?? 599,
            publicProfileMarkerDetected: profileMarker(preparation.family, profileHtml)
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
    submitSelector: null,
    requiredCheckboxCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha: "other" as const,
    botChallengeDetected: false
  };
}

function emptyObservation(
  preparation: SmfDleContractBackfillPreparation,
  observedUrl: string,
  formCount: number
): SmfDleRegistrationObservation {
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

function profileMarker(family: SmfDleContractBackfillPreparation["family"], html: string) {
  if (family === "smf") {
    return /\bid\s*=\s*["']profileview["']/i.test(html) ||
      (/\bid\s*=\s*["']detailedinfo["']/i.test(html) && /\baction=profile(?:[;&]|&amp;)area=/i.test(html));
  }
  // DLE has theme-specific markup. The exact profile route is checked by the
  // classifier; this only rejects obvious anonymous login/registration pages.
  return !/\b(?:name|id)\s*=\s*["'](?:login|registration)["']|\bdo=(?:login|register)\b/i.test(html);
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await dynamicImport("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}

async function closeQuietly(target: { close(): Promise<void> }) {
  await target.close().catch(() => undefined);
}
