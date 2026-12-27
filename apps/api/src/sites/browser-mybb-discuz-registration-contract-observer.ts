import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  MybbDiscuzContractBackfillPreparation,
  MybbDiscuzContractBackfillSkipReason,
  MybbDiscuzRegistrationObservation
} from "./mybb-discuz-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { evaluate<T, Arg = undefined>(callback: (element: Element, arg: Arg) => T, arg?: Arg): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

export interface BrowserMybbDiscuzContractObserver {
  observe(preparation: MybbDiscuzContractBackfillPreparation): Promise<BrowserMybbDiscuzContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserMybbDiscuzContractObservationResult =
  | { observation: MybbDiscuzRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<MybbDiscuzContractBackfillSkipReason, "invalid" | "redirect_non_registration"> };

/**
 * Both navigations are anonymous GETs. In particular MyBB's agreement button
 * is never clicked: the worker still verifies the post-agreement form just
 * before an actual one-shot registration probe.
 */
export async function createBrowserMybbDiscuzContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserMybbDiscuzContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow MyBB/Discuz contract observer/1.0",
          viewport: { width: 1440, height: 1100 },
          ignoreHTTPSErrors: true,
          serviceWorkers: "block"
        });
        await installSafeBrowserContextRouting(context as never);
        page = await context.newPage();
        const registrationResponse = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((registrationResponse?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_non_registration" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
        const observedUrl = page.url();
        // The callback runs in Playwright's browser realm. Family selection
        // stays in Node, while every DOM helper remains inside the serialized
        // callback; Discuz's static selectors are passed as plain data rather
        // than captured from `preparation`.
        const facts = preparation.family === "mybb"
          ? await page.locator("body").evaluate((element) => {
            const forms = Array.from(element.querySelectorAll<HTMLFormElement>("form")).filter((form) => {
              try {
                const action = new URL(form.getAttribute("action") || location.href, document.baseURI);
                return action.pathname.toLowerCase().endsWith("/member.php") && !action.search &&
                  form.querySelectorAll("input[name='action'][type='hidden'][value='register']").length === 1;
              } catch {
                return false;
              }
            });
            const form = forms.length === 1 ? forms[0] : null;
            if (!form) {
              return {
                formCount: forms.length, formId: null, formName: null, formActionUrl: null, formMethod: null,
                mybbActionRegisterCount: 0, mybbAgreeSubmitCount: 0, usernameCount: 0, emailCount: 0,
                passwordCount: 0, passwordConfirmationCount: 0, submitCount: 0, securityQuestionCount: 0,
                unsupportedRequiredClipAount: 0, captcha: "other" as const, emailSelector: null,
                passwordSelector: null, passwordConfirmationSelector: null, usernameSelector: null
              };
            }
            const controls = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
            const unsupportedRequiredClipAount = controls.filter((control) => {
              const type = control instanceof HTMLInputElement ? control.type.toLowerCase() : "";
              return control.required && !control.disabled && !(
                control instanceof HTMLInputElement && ["hidden", "submit", "button", "image", "checkbox", "radio"].includes(type)
              ) && !new Set(["action", "agree", "not_agree", "form_token", "creation_time", "my_post_key"]).has(control.getAttribute("name") ?? "");
            }).length;
            const captcha = form.querySelector("iframe[src*='recaptcha'], .g-recaptcha, textarea[name='g-recaptcha-response'], iframe[src*='hcaptcha'], .h-captcha, textarea[name='h-captcha-response'], .cf-turnstile, [data-sitekey], iframe[src*='challenges.cloudflare.com']")
              ? "other" as const
              : form.querySelector("img[src*='captcha' i], input[name*='captcha' i]") ? "other" as const : "none" as const;
            let formActionUrl: string | null = null;
            try { formActionUrl = new URL(form.getAttribute("action") || location.href, document.baseURI).toString(); } catch { /* invalid action remains null */ }
            return {
              formCount: forms.length,
              formId: form.id || null,
              formName: form.getAttribute("name"),
              formActionUrl,
              formMethod: (form.getAttribute("method") ?? "get").toLowerCase(),
              mybbActionRegisterCount: form.querySelectorAll("input[name='action'][type='hidden'][value='register']").length,
              mybbAgreeSubmitCount: form.querySelectorAll("input[name='agree'][type='submit']").length,
              usernameCount: 0,
              emailCount: 0,
              passwordCount: 0,
              passwordConfirmationCount: 0,
              submitCount: 0,
              securityQuestionCount: 0,
              unsupportedRequiredClipAount,
              captcha,
              emailSelector: null,
              passwordSelector: null,
              passwordConfirmationSelector: null,
              usernameSelector: null
            };
          })
          : await page.locator("body").evaluate((element, expected: MybbDiscuzContractBackfillPreparation["staticDiscuzFields"]) => {
            const forms = Array.from(element.querySelectorAll<HTMLFormElement>("form#registerform[name='register']"));
            const form = forms.length === 1 ? forms[0] : null;
            if (!form) {
              return {
                formCount: forms.length, formId: null, formName: null, formActionUrl: null, formMethod: null,
                mybbActionRegisterCount: 0, mybbAgreeSubmitCount: 0, usernameCount: 0, emailCount: 0,
                passwordCount: 0, passwordConfirmationCount: 0, submitCount: 0, securityQuestionCount: 0,
                unsupportedRequiredClipAount: 0, captcha: "other" as const, emailSelector: null,
                passwordSelector: null, passwordConfirmationSelector: null, usernameSelector: null
              };
            }
            const selectExact = (selector: string | null) => selector && form.querySelectorAll(selector).length === 1 ? selector : null;
            const username = expected?.username ? selectExact(expected.username) : null;
            const email = expected ? selectExact(expected.email) : null;
            const password = expected ? selectExact(expected.password) : null;
            const passwordConfirmation = expected ? selectExact(expected.passwordConfirmation) : null;
            const selectorName = (selector: string | null) => selector?.match(/^input\[name='([A-Za-z0-9][A-Za-z0-9_-]{0,63})'\]$/)?.[1] ?? null;
            const allowed = new Set([
              selectorName(username), selectorName(email), selectorName(password), selectorName(passwordConfirmation), "seccodeverify"
            ].filter((value): value is string => Boolean(value)));
            const controls = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select"));
            const unsupportedRequiredClipAount = controls.filter((control) => {
              const type = control instanceof HTMLInputElement ? control.type.toLowerCase() : "";
              return control.required && !control.disabled && !(
                control instanceof HTMLInputElement && ["hidden", "submit", "button", "image", "checkbox", "radio"].includes(type)
              ) && !allowed.has(control.getAttribute("name") ?? "");
            }).length;
            const thirdPartyCaptcha = form.querySelector("iframe[src*='recaptcha'], .g-recaptcha, textarea[name='g-recaptcha-response'], iframe[src*='hcaptcha'], .h-captcha, textarea[name='h-captcha-response'], .cf-turnstile, [data-sitekey], iframe[src*='challenges.cloudflare.com']");
            const imageCount = form.querySelectorAll("img[src*='misc.php?mod=seccode']").length;
            const responseCount = form.querySelectorAll("input[name='seccodeverify']").length;
            const captcha = thirdPartyCaptcha ? "other" as const : imageCount === 0 && responseCount === 0
              ? "none" as const : imageCount === 1 && responseCount === 1 ? "discuz_image" as const : "other" as const;
            let formActionUrl: string | null = null;
            try { formActionUrl = new URL(form.getAttribute("action") || location.href, document.baseURI).toString(); } catch { /* invalid action remains null */ }
            return {
              formCount: forms.length,
              formId: form.id || null,
              formName: form.getAttribute("name"),
              formActionUrl,
              formMethod: (form.getAttribute("method") ?? "get").toLowerCase(),
              mybbActionRegisterCount: 0,
              mybbAgreeSubmitCount: 0,
              usernameCount: expected?.username ? form.querySelectorAll(expected.username).length : 0,
              emailCount: expected ? form.querySelectorAll(expected.email).length : 0,
              passwordCount: expected ? form.querySelectorAll(expected.password).length : 0,
              passwordConfirmationCount: expected ? form.querySelectorAll(expected.passwordConfirmation).length : 0,
              submitCount: form.querySelectorAll("button#registerformsubmit[name='regsubmit'][type='submit']").length,
              securityQuestionCount: form.querySelectorAll("input[name='secanswer']").length,
              unsupportedRequiredClipAount,
              captcha,
              emailSelector: email,
              passwordSelector: password,
              passwordConfirmationSelector: passwordConfirmation,
              usernameSelector: username
            };
          }, preparation.staticDiscuzFields);
        const base: MybbDiscuzRegistrationObservation = {
          family: preparation.family,
          observedUrl,
          observedAt: new Date().toISOString(),
          ...facts,
          publicProfileExampleUrl: preparation.publicProfileExampleUrl,
          publicProfileFinalUrl: null,
          publicProfileHttpStatus: null,
          publicProfileMarkerDetected: false
        };
        if (!preparation.publicProfileExampleUrl) return { observation: base, reason: null };

        await assertPublicCandidateUrl(preparation.publicProfileExampleUrl);
        const profileResponse = await page.goto(preparation.publicProfileExampleUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
        const profileHtml = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
        return {
          observation: {
            ...base,
            publicProfileFinalUrl: page.url(),
            publicProfileHttpStatus: profileResponse?.status() ?? 599,
            publicProfileMarkerDetected: profileMarker(preparation.family, profileHtml)
          },
          reason: null
        };
      } catch {
        return { observation: null, reason: "invalid" };
      } finally {
        await page?.close().catch(() => undefined);
        await context?.close().catch(() => undefined);
      }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

function profileMarker(family: "mybb" | "discuz", html: string) {
  if (family === "mybb") return /\bid\s*=\s*["']profile["']/i.test(html) && /\b(?:profilefields|member_profile|profile_away|profile_contact)[\w-]*/i.test(html);
  return /\bid\s*=\s*["']uhd["']/i.test(html) && /\bid\s*=\s*["']ct["']/i.test(html);
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
