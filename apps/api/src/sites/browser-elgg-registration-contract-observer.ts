import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type {
  ElggContractBackfillPreparation,
  ElggContractBackfillSkipReason,
  ElggRegistrationObservation
} from "./elgg-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(callback: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

type ElggFormFacts = Omit<ElggRegistrationObservation,
  "observedUrl" | "observedAt" | "formCount" | "publicProfileExampleUrl" | "publicProfileFinalUrl" | "publicProfileHttpStatus" | "publicProfileMarkerDetected"> & {
  profileHrefs: string[];
};

type VerifiedPublicProfile = {
  requestedUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  markerDetected: boolean;
};

export interface BrowserElggContractObserver {
  observe(preparation: ElggContractBackfillPreparation): Promise<BrowserElggContractObservationResult>;
  close(): Promise<void>;
}

export type BrowserElggContractObservationResult =
  | { observation: ElggRegistrationObservation; reason: null }
  | { observation: null; reason: Extract<ElggContractBackfillSkipReason, "invalid" | "redirect_non_registration"> };

/**
 * The observer makes only document GETs: the registration page, optionally
 * the original candidate page, and one existing public profile page. It does
 * not inspect mail, fill controls, submit a form, or call CAPTCHA services.
 */
export async function createBrowserElggContractObserver(options: {
  timeoutMs: number;
  settleMs: number;
}): Promise<BrowserElggContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      let context: Context | undefined;
      let page: Page | undefined;
      try {
        await assertPublicCandidateUrl(preparation.registrationUrl);
        context = await browser.newContext({
          userAgent: "VeriFlow Elgg contract observer/1.0",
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

        const form = page.locator("form.elgg-form-register");
        const formCount = await form.count().catch(() => 0);
        const observedUrl = page.url();
        // `Locator.evaluate` serializes its callback into the page. The DOM
        // inspection must therefore not depend on Node/module-scope helpers.
        const facts = formCount === 1 ? await form.evaluate(inspectElggRegistrationFormInBrowser).catch(() => null) : null;
        if (!facts) return { observation: emptyObservation(observedUrl, formCount), reason: null };

        const profileFromSignup = selectElggPublicProfileUrl(facts.profileHrefs, observedUrl, preparation.registrationUrl);
        const profile = isExactFormFacts(facts) && !facts.captchaDetected && !facts.botChallengeDetected
          ? await discoverAndVerifyPublicProfile(page, preparation, profileFromSignup, options)
          : emptyVerifiedProfile();
        return {
          observation: {
            observedUrl,
            observedAt: new Date().toISOString(),
            formCount,
            formMethod: facts.formMethod,
            formActionUrl: facts.formActionUrl,
            nameCount: facts.nameCount,
            emailCount: facts.emailCount,
            usernameCount: facts.usernameCount,
            passwordCount: facts.passwordCount,
            passwordConfirmationCount: facts.passwordConfirmationCount,
            requiredExactFieldCount: facts.requiredExactFieldCount,
            csrfTokenCount: facts.csrfTokenCount,
            csrfTimestampCount: facts.csrfTimestampCount,
            freshCsrfTokenCount: facts.freshCsrfTokenCount,
            freshCsrfTimestampCount: facts.freshCsrfTimestampCount,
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

/** Self-contained callback for `Locator.evaluate`; browser realm only. */
export function inspectElggRegistrationFormInBrowser(element: Element): ElggFormFacts | null {
  if (!(element instanceof HTMLFormElement)) return null;
  const isRequiredControl = (control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) => {
    if (!control.required || control.disabled) return false;
    return !(control instanceof HTMLInputElement && ["hidden", "submit", "button", "image"].includes(control.type.toLowerCase()));
  };
  const hasCaptcha = (root: Element) => Boolean(root.querySelector("iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], .g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i], [data-sitekey], textarea[name$='captcha-response' i], input[name*='captcha' i]"));
  const hasBotChallenge = (root: Element) => {
    if (root.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='bot-challenge' i], [id*='bot-challenge' i], [class*='challenge-form' i]")) return true;
    const text = (root.textContent ?? "").replace(/\s+/g, " ").toLowerCase();
    return ["verify you are human", "checking your browser", "performing security verification", "just a moment"].some((marker) => text.includes(marker));
  };
  const count = (selector: string) => element.querySelectorAll(selector).length;
  const control = (name: string) => element.querySelectorAll<HTMLInputElement>(`input[name='${name}']:not([type='hidden'])`);
  const requiredExpected = ["name", "email", "username", "password", "password2"]
    .flatMap((name) => Array.from(control(name)))
    .filter((input) => input.required && !input.disabled).length;
  const controls = Array.from(element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
  const allowed = new Set(["__elgg_token", "__elgg_ts", "name", "email", "username", "password", "password2"]);
  const unsupportedRequiredClipAount = controls.filter((input) =>
    isRequiredControl(input) && !allowed.has(input.getAttribute("name")?.trim() ?? "")
  ).length;
  const freshValueCount = (name: string) => Array.from(element.querySelectorAll<HTMLInputElement>(`input[name='${name}'][type='hidden']`))
    .filter((input) => input.value.trim().length > 0).length;
  return {
    formMethod: (element.getAttribute("method") ?? "get").trim().toLowerCase(),
    formActionUrl: new URL(element.getAttribute("action") || location.href, document.baseURI).toString(),
    nameCount: count("input[name='name']:not([type='hidden'])"),
    emailCount: count("input[name='email']:not([type='hidden'])"),
    usernameCount: count("input[name='username']:not([type='hidden'])"),
    passwordCount: count("input[name='password'][type='password']"),
    passwordConfirmationCount: count("input[name='password2'][type='password']"),
    requiredExactFieldCount: requiredExpected,
    csrfTokenCount: count("input[name='__elgg_token'][type='hidden']"),
    csrfTimestampCount: count("input[name='__elgg_ts'][type='hidden']"),
    freshCsrfTokenCount: freshValueCount("__elgg_token"),
    freshCsrfTimestampCount: freshValueCount("__elgg_ts"),
    submitCount: count("input[type='submit']"),
    unsupportedRequiredClipAount,
    captchaDetected: hasCaptcha(document.documentElement),
    botChallengeDetected: hasBotChallenge(document.documentElement),
    profileHrefs: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => link.href)
  };
}

function emptyObservation(observedUrl: string, formCount: number): ElggRegistrationObservation {
  return {
    observedUrl,
    observedAt: new Date().toISOString(),
    formCount,
    formMethod: null,
    formActionUrl: null,
    nameCount: 0,
    emailCount: 0,
    usernameCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    requiredExactFieldCount: 0,
    csrfTokenCount: 0,
    csrfTimestampCount: 0,
    freshCsrfTokenCount: 0,
    freshCsrfTimestampCount: 0,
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

function isExactFormFacts(facts: ElggFormFacts) {
  return facts.formMethod === "post" && facts.nameCount === 1 && facts.emailCount === 1 &&
    facts.usernameCount === 1 && facts.passwordCount === 1 && facts.passwordConfirmationCount === 1 &&
    facts.requiredExactFieldCount === 5 && facts.csrfTokenCount === 1 && facts.csrfTimestampCount === 1 &&
    facts.freshCsrfTokenCount === 1 && facts.freshCsrfTimestampCount === 1 && facts.submitCount === 1 &&
    facts.unsupportedRequiredClipAount === 0;
}

async function discoverAndVerifyPublicProfile(
  page: Page,
  preparation: ElggContractBackfillPreparation,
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
    markerDetected: hasElggPublicProfileMarker(html)
  };
}

async function publicProfileFromCandidatePage(
  page: Page,
  preparation: ElggContractBackfillPreparation,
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
  return selectElggPublicProfileUrl(hrefs, page.url(), preparation.registrationUrl);
}

/** Select exactly one existing same-origin Elgg `/profile/<slug>` route. */
export function selectElggPublicProfileUrl(hrefs: string[], candidateUrl: string, registrationUrl: string) {
  const candidate = publicUrl(candidateUrl);
  const registration = publicUrl(registrationUrl);
  const prefix = registration && !registration.search ? applicationPrefix(registration.pathname) : null;
  if (!candidate || !registration || prefix === null || candidate.origin !== registration.origin) return null;
  for (const href of hrefs) {
    const profile = publicUrl(href);
    if (!profile || profile.origin !== registration.origin || profile.search || !isElggPublicProfilePath(profile.pathname, prefix)) continue;
    return canonicalProfileUrl(profile);
  }
  return null;
}

/** Avoid treating a login page, register page, or soft 404 as a public profile. */
export function hasElggPublicProfileMarker(html: string) {
  const lower = html.toLowerCase();
  if (/\b(?:elgg-form-login|elgg-form-register|elgg-page-login|elgg-page-register)\b/.test(lower)) return false;
  return /\b(?:elgg-page-owner|elgg-profile|elgg-user-avatar|elgg-avatar-user)\b/.test(lower);
}

function emptyVerifiedProfile(): VerifiedPublicProfile {
  return { requestedUrl: null, finalUrl: null, httpStatus: null, markerDetected: false };
}
function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/register$/i.test(path)) return null;
  const prefix = path.slice(0, -"/register".length);
  return prefix || "/";
}
function isElggPublicProfilePath(pathname: string, prefix: string) {
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/profile/[a-z0-9][a-z0-9._-]{0,79}$`, "i").test(canonicalPath(pathname));
}
function sameCanonicalUrl(left: string, right: string) {
  const a = publicUrl(left);
  const b = publicUrl(right);
  return Boolean(a && b && a.protocol === b.protocol && a.host === b.host && canonicalPath(a.pathname) === canonicalPath(b.pathname) && a.search === b.search);
}
function canonicalProfileUrl(url: URL) { const copy = new URL(url.toString()); copy.pathname = canonicalPath(copy.pathname); copy.hash = ""; return copy.toString(); }
function canonicalPath(input: string) { const path = `/${input.split("/").filter(Boolean).join("/")}`; return path === "/" ? path : path.replace(/\/+$/, ""); }
function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function publicUrl(input: string | null) {
  if (!input) return null;
  try { const url = new URL(input); return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; }
}
async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> {
  const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
  return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } };
}
