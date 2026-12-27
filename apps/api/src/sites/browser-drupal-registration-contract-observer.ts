import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  DrupalContractBackfillPreparation,
  DrupalContractBackfillSkipReason,
  DrupalRegistrationObservation
} from "./drupal-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

type DrupalFormFacts = {
  formMethod: string | null;
  formActionUrl: string | null;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  formBuildIdCount: number;
  formTokenCount: number;
  formIdCount: number;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  profileHrefs: string[];
};

type VerifiedPublicProfile = {
  requestedUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  markerDetected: boolean;
};

export interface BrowserDrupalContractObserver {
  observe(preparation: DrupalContractBackfillPreparation): Promise<BrowserDrupalContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserDrupalContractObservationResult =
  | { observation: DrupalRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<DrupalContractBackfillSkipReason, "invalid" | "redirect_non_registration"> };

/**
 * Strict anonymous Drupal observer. Every navigation is a document GET. It
 * never fills, submits, clicks, accepts terms, creates an account, reads a
 * mailbox, calls a CAPTCHA provider, or queues work. The optional public
 * user-page verification is an additional anonymous GET only.
 */
export async function createBrowserDrupalContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserDrupalContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow Drupal contract observer/1.0",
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

        const form = page.locator("form#user-register-form");
        const formCount = await form.count().catch(() => 0);
        const observedUrl = page.url();
        // Playwright serializes this callback into the page. Keep the DOM
        // inspection self-contained: a module-scoped helper is not available
        // in the browser realm and would turn a real form into empty facts.
        const facts = formCount === 1 ? await form.evaluate((element) => {
          if (!(element instanceof HTMLFormElement)) return null;
          const count = (selector: string) => element.querySelectorAll(selector).length;
          const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
          const allowedNames = new Set(["name", "mail", "pass[pass1]", "pass[pass2]", "form_build_id", "form_token", "form_id"]);
          const unsupportedRequiredClipAount = controls.filter((control) => {
            if (!control.required || control.disabled) return false;
            if (control instanceof HTMLInputElement && ["hidden", "submit", "button", "image", "checkbox", "radio"].includes(control.type.toLowerCase())) return false;
            return !allowedNames.has(control.getAttribute("name")?.trim() ?? "");
          }).length;
          const submitControls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button"))
            .filter((control) => {
              const type = (control.getAttribute("type") ?? (control instanceof HTMLButtonElement ? "submit" : "text")).trim().toLowerCase();
              return type === "submit" || type === "image";
            });
          const root = document.documentElement;
          const captchaDetected = Boolean(root.querySelector("iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], .g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i], [data-sitekey], textarea[name$='captcha-response' i], input[name*='captcha' i]"));
          const botChallengeDetected = Boolean(root.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='bot-challenge' i], [id*='bot-challenge' i], [class*='challenge-form' i]")) ||
            ["verify you are human", "checking your browser", "performing security verification", "just a moment"].some((marker) => (root.textContent ?? "").replace(/\s+/g, " ").toLowerCase().includes(marker));
          return {
            formMethod: (element.getAttribute("method") ?? "get").trim().toLowerCase(),
            formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
            usernameCount: count("input#edit-name[name='name']:not([type='hidden'])"),
            emailCount: count("input#edit-mail[name='mail']:not([type='hidden'])"),
            passwordCount: count("input#edit-pass-pass1[name='pass[pass1]'][type='password']"),
            passwordConfirmationCount: count("input#edit-pass-pass2[name='pass[pass2]'][type='password']"),
            formBuildIdCount: count("input[name='form_build_id'][type='hidden']"),
            formTokenCount: count("input[name='form_token'][type='hidden']"),
            formIdCount: count("input[name='form_id'][value='user_register_form'][type='hidden']"),
            submitCount: submitControls.length === 1 && submitControls[0]?.id === "edit-submit" ? 1 : 0,
            unsupportedRequiredClipAount,
            captchaDetected,
            botChallengeDetected,
            profileHrefs: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => link.href)
          };
        }).catch(() => null) : null;
        if (!facts) return { observation: emptyObservation(observedUrl, formCount), reason: null };

        const profileFromSignup = selectDrupalPublicProfileUrl(facts.profileHrefs, observedUrl, preparation.registrationUrl);
        // An explicit CAPTCHA is still allowed to retain data-only evidence;
        // the profile check remains an anonymous GET and no token is solved.
        const profile = exactFormFacts(facts) && !facts.botChallengeDetected
          ? await discoverAndVerifyPublicProfile(page, preparation, profileFromSignup, options)
          : emptyVerifiedProfile();
        return {
          observation: {
            observedUrl,
            observedAt: new Date().toISOString(),
            formCount,
            formMethod: facts.formMethod,
            formActionUrl: facts.formActionUrl,
            usernameCount: facts.usernameCount,
            emailCount: facts.emailCount,
            passwordCount: facts.passwordCount,
            passwordConfirmationCount: facts.passwordConfirmationCount,
            formBuildIdCount: facts.formBuildIdCount,
            formTokenCount: facts.formTokenCount,
            formIdCount: facts.formIdCount,
            submitCount: facts.submitCount,
            unsupportedRequiredClipAount: facts.unsupportedRequiredClipAount,
            captchaDetected: facts.captchaDetected,
            botChallengeDetected: facts.botChallengeDetected,
            publicProfileExampleUrl: profile.requestedUrl,
            publicProfileFinalUrl: profile.finalUrl,
            publicProfileHttpStatus: profile.httpStatus,
            publicProfileMarkerDetected: profile.markerDetected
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

function emptyObservation(observedUrl: string, formCount: number): DrupalRegistrationObservation {
  return {
    observedUrl,
    observedAt: new Date().toISOString(),
    formCount,
    formMethod: null,
    formActionUrl: null,
    usernameCount: 0,
    emailCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    formBuildIdCount: 0,
    formTokenCount: 0,
    formIdCount: 0,
    submitCount: 0,
    unsupportedRequiredClipAount: 0,
    captchaDetected: false,
    botChallengeDetected: false,
    publicProfileExampleUrl: null,
    publicProfileFinalUrl: null,
    publicProfileHttpStatus: null,
    publicProfileMarkerDetected: false
  };
}

function exactFormFacts(facts: DrupalFormFacts) {
  return facts.formMethod === "post" && facts.usernameCount === 1 && facts.emailCount === 1 &&
    facts.passwordCount === 1 && facts.passwordConfirmationCount === 1 && facts.formBuildIdCount === 1 &&
    facts.formTokenCount === 1 && facts.formIdCount === 1 && facts.submitCount === 1 &&
    facts.unsupportedRequiredClipAount === 0;
}

async function discoverAndVerifyPublicProfile(
  page: Page,
  preparation: DrupalContractBackfillPreparation,
  signupProfile: string | null,
  options: { timeoutMs: number; settleMs: number }
): Promise<VerifiedPublicProfile> {
  const candidateProfile = signupProfile ?? await publicProfileFromCandidatePage(page, preparation, options);
  if (!candidateProfile) return emptyVerifiedProfile();
  await assertPublicCandidateUrl(candidateProfile);
  const response = await page.goto(candidateProfile, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
  await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
  const html = await page.locator("html").evaluate((element) => element.outerHTML).catch(() => "");
  return {
    requestedUrl: candidateProfile,
    finalUrl: page.url(),
    httpStatus: response?.status() ?? 599,
    markerDetected: hasDrupalPublicProfileMarker(html)
  };
}

async function publicProfileFromCandidatePage(
  page: Page,
  preparation: DrupalContractBackfillPreparation,
  options: { timeoutMs: number; settleMs: number }
) {
  if (sameCanonicalUrl(page.url(), preparation.candidateUrl)) return null;
  await assertPublicCandidateUrl(preparation.candidateUrl);
  const response = await page.goto(preparation.candidateUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
  if ((response?.status() ?? 599) >= 400) return null;
  await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
  if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
  const hrefs = await page.locator("body").evaluate((element) =>
    Array.from(element.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => link.href)
  );
  return selectDrupalPublicProfileUrl(hrefs, page.url(), preparation.registrationUrl);
}

/** Select exactly one same-application Drupal user profile; no alias is guessed. */
export function selectDrupalPublicProfileUrl(hrefs: string[], candidateUrl: string, registrationUrl: string) {
  const candidate = publicUrl(candidateUrl);
  const registration = publicUrl(registrationUrl);
  const prefix = registration && !registration.search ? applicationPrefix(registration.pathname) : null;
  if (!candidate || !registration || prefix === null || candidate.origin !== registration.origin) return null;
  for (const href of hrefs) {
    const profile = publicUrl(href);
    if (!profile || profile.origin !== registration.origin || profile.search || profile.hash) continue;
    if (isDrupalPublicProfilePath(profile.pathname, prefix)) return canonicalProfileUrl(profile);
  }
  return null;
}

/** A route plus an anonymous 2xx response is not enough: reject login-like or theme-less pages. */
export function hasDrupalPublicProfileMarker(html: string) {
  const lower = html.toLowerCase();
  if (/\b(?:id|class)\s*=\s*["'][^"']*(?:user-login-form|user-register-form|login|registration)[^"']*["']/.test(lower)) return false;
  return /\b(?:class|id)\s*=\s*["'][^"']*(?:user-profile|profile|user--view-mode)[^"']*["']/.test(lower) ||
    /\btypeof\s*=\s*["'][^"']*(?:schema:person|foaf:person)[^"']*["']/.test(lower);
}

function emptyVerifiedProfile(): VerifiedPublicProfile {
  return { requestedUrl: null, finalUrl: null, httpStatus: null, markerDetected: false };
}

function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/user\/register$/i.test(path)) return null;
  const prefix = path.slice(0, -"/user/register".length);
  return prefix || "/";
}

function isDrupalPublicProfilePath(pathname: string, prefix: string) {
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/user/[1-9][0-9]{0,11}$`, "i").test(canonicalPath(pathname));
}

function sameCanonicalUrl(left: string, right: string) {
  const a = publicUrl(left);
  const b = publicUrl(right);
  return Boolean(a && b && a.protocol === b.protocol && a.host === b.host && canonicalPath(a.pathname) === canonicalPath(b.pathname) && a.search === b.search);
}

function canonicalProfileUrl(url: URL) {
  const result = new URL(url.toString());
  result.pathname = canonicalPath(result.pathname);
  result.hash = "";
  return result.toString();
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? path : path.replace(/\/+$/, "");
}
function escapeRegExp(input: string) { return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function publicUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null;
  } catch {
    return null;
  }
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
