import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  OssnSocialEngineContractBackfillPreparation,
  OssnSocialEngineContractBackfillSkipReason,
  OssnSocialEngineRegistrationObservation
} from "./ossn-socialengine-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserOssnSocialEngineContractObserver {
  observe(preparation: OssnSocialEngineContractBackfillPreparation): Promise<BrowserOssnSocialEngineContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserOssnSocialEngineContractObservationResult =
  | { observation: OssnSocialEngineRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<OssnSocialEngineContractBackfillSkipReason, "invalid" | "redirect_non_registration"> };

/** A read-only observer: every navigation is GET; no controls are interacted with. */
export async function createBrowserOssnSocialEngineContractObserver(options: { timeoutMs: number; settleMs: number }): Promise<BrowserOssnSocialEngineContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({ userAgent: "VeriFlow OSSN/SocialEngine contract observer/1.0", viewport: { width: 1440, height: 1100 }, ignoreHTTPSErrors: true, serviceWorkers: "block" });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_non_registration" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);

        const selector = preparation.family === "ossn" ? "form#ossn-home-signup" : "form#signup_account_form[action='/signup']";
        const form = page.locator(selector);
        const formCount = await form.count().catch(() => 0);
        const base = emptyObservation(preparation, page.url(), formCount);
        // `Locator.evaluate` executes this in the page, without this module's
        // helpers or `preparation`.  Infer the strict family from the exact
        // selected form and retain all DOM logic inside the callback.
        const facts = formCount === 1 ? await form.evaluate((element) => {
          if (!(element instanceof HTMLFormElement)) return null;
          const family = element.id === "ossn-home-signup" ? "ossn" : "socialengine";
          const count = (selector: string) => element.querySelectorAll(selector).length;
          const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
          const known = family === "ossn"
            ? new Set(["ossn_ts", "ossn_token", "firstname", "lastname", "email", "email_re", "username", "password", "birthdate", "gender", "gdpr_agree"])
            : new Set(["name", "email", "password", "passconf", "username", "timezone", "terms", "submit"]);
          const requiredCheckboxCount = controls.filter((control) => control instanceof HTMLInputElement && control.type === "checkbox" && control.required).length;
          const unsupportedRequiredClipAount = controls.filter((control) => {
            if (!control.required || control.disabled) return false;
            if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "image", "checkbox", "radio"].includes(control.type)) return false;
            return !known.has(control.getAttribute("name")?.trim() ?? "");
          }).length;
          const submitControls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")).filter((control) => {
            const type = (control.getAttribute("type") ?? (control instanceof HTMLButtonElement ? "submit" : "text")).trim().toLowerCase();
            return type === "submit" || type === "image";
          });
          const onlySubmit = submitControls.length === 1 ? submitControls[0] : null;
          const submitSelector: OssnSocialEngineRegistrationObservation["submitSelector"] = onlySubmit instanceof HTMLInputElement && onlySubmit.id === "ossn-submit-button" && onlySubmit.type === "submit"
            ? "#ossn-submit-button"
            : onlySubmit instanceof HTMLButtonElement && onlySubmit.id === "submit" && onlySubmit.getAttribute("name") === "submit" && (onlySubmit.type === "submit" || !onlySubmit.getAttribute("type"))
              ? "button#submit[name='submit']"
              : null;
          return {
            formMethod: (element.getAttribute("method") ?? "get").trim().toLowerCase(),
            formActionAttribute: element.getAttribute("action")?.trim() || null,
            formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
            firstNameCount: count("input[name='firstname'][type='text']"),
            lastNameCount: count("input[name='lastname'][type='text']"),
            emailCount: family === "ossn" ? count("input[name='email'][type='text'], input[name='email'][type='email']") : count("input[type='email']:not([type='hidden'])"),
            emailConfirmationCount: count("input[name='email_re'][type='text'], input[name='email_re'][type='email']"),
            usernameCount: count("input[name='username'][type='text']"),
            passwordCount: family === "ossn" ? count("input[name='password'][type='password']") : count("input#password[name='password'][type='password']"),
            passwordConfirmationCount: family === "ossn" ? 0 : count("input#passconf[name='passconf'][type='password']"),
            birthdateReadonlyCount: count("input[name='birthdate'][type='text'][readonly]"),
            genderMaleCount: count("input[name='gender'][type='radio'][value='male']"),
            genderFemaleCount: count("input[name='gender'][type='radio'][value='female']"),
            gdprTermsCount: count("input[name='gdpr_agree'][type='checkbox']"),
            timezoneCount: count("select#timezone[name='timezone']"),
            termsCount: count("input#terms[name='terms'][type='checkbox']"),
            optionalNameCount: count("input#name[name='name']:not([type='hidden'])"),
            submitCount: submitControls.length,
            submitSelector,
            requiredCheckboxCount,
            unsupportedRequiredClipAount,
            captchaDetected: Boolean(element.querySelector("iframe[src*='captcha'], .h-captcha, .g-recaptcha, .cf-turnstile, [class*='turnstile' i], textarea[name$='captcha-response']")),
            botChallengeDetected: Boolean(element.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='bot-challenge' i], [id*='bot-challenge' i], [class*='challenge-form' i]"))
          };
        }).catch(() => null) : null;
        const observed = facts ? { ...base, ...facts } : base;
        if (!preparation.publicProfileExampleUrl) return { observation: observed, reason: null };

        await assertPublicCandidateUrl(preparation.publicProfileExampleUrl);
        const profileResponse = await page.goto(preparation.publicProfileExampleUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
        const html = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
        return {
          observation: {
            ...observed,
            publicProfileExampleUrl: preparation.publicProfileExampleUrl,
            publicProfileFinalUrl: page.url(),
            publicProfileHttpStatus: profileResponse?.status() ?? 599,
            publicProfileMarkerDetected: profileMarker(preparation.family, html)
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
    formMethod: null, formActionAttribute: null, formActionUrl: null,
    firstNameCount: 0, lastNameCount: 0, emailCount: 0, emailConfirmationCount: 0, usernameCount: 0,
    passwordCount: 0, passwordConfirmationCount: 0, birthdateReadonlyCount: 0, genderMaleCount: 0, genderFemaleCount: 0,
    gdprTermsCount: 0, timezoneCount: 0, termsCount: 0, optionalNameCount: 0, submitCount: 0, submitSelector: null,
    requiredCheckboxCount: 0, unsupportedRequiredClipAount: 0, captchaDetected: false, botChallengeDetected: false
  };
}

function emptyObservation(preparation: OssnSocialEngineContractBackfillPreparation, observedUrl: string, formCount: number): OssnSocialEngineRegistrationObservation {
  return { family: preparation.family, observedUrl, observedAt: new Date().toISOString(), formCount, ...emptyFacts(), publicProfileExampleUrl: preparation.publicProfileExampleUrl, publicProfileFinalUrl: null, publicProfileHttpStatus: null, publicProfileMarkerDetected: false };
}

function profileMarker(family: OssnSocialEngineContractBackfillPreparation["family"], html: string) {
  if (family === "ossn") return /\b(?:ossn-profile|ossn_profile|ossn-u-profile)\b/i.test(html) && !/\b(?:id|class)\s*=\s*["'](?:login|registration)["']/i.test(html);
  return /\b(?:layout_member_profile|profile_fields|profile_photo|member_profile)\b/i.test(html) && !/\b(?:id|class)\s*=\s*["'](?:login|signup)["']/i.test(html);
}
async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> { const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>; return await dynamicImport("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }; }
async function closeQuietly(target: { close(): Promise<void> }) { await target.close().catch(() => undefined); }
