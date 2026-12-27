import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { installSafeBrowserContextRouting } from "./browser-site-intake-analysis";
import type { DiscourseContractBackfillPreparation, DiscourseContractBackfillSkipReason, DiscourseRegistrationObservation } from "./discourse-registration-contract-backfill";

type Browser = { newContext(options: Record<string, unknown>): Promise<Context>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; route(pattern: string, handler: (route: unknown) => Promise<void>): Promise<void>; close(): Promise<void> };
type Locator = { count(): Promise<number>; evaluate<T>(fn: (element: Element) => T): Promise<T>; waitFor(options: Record<string, unknown>): Promise<void> };
type Page = { goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>; locator(selector: string): Locator; waitForTimeout(timeout: number): Promise<void>; url(): string; close(): Promise<void> };

type SignupFacts = {
  emailCount: number;
  usernameCount: number;
  passwordCount: number;
  submitCount: number;
  captchaOrBotDetected: boolean;
  profileHrefs: string[];
};

type VerifiedPublicProfile = {
  requestedUrl: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
};

export type DiscourseContractObservationResult =
  | { observation: DiscourseRegistrationObservation; reason: null }
  | { observation: null; reason: DiscourseContractBackfillSkipReason };

export interface BrowserDiscourseContractObserver { observe(preparation: DiscourseContractBackfillPreparation): Promise<DiscourseContractObservationResult>; close(): Promise<void> }

/**
 * GET-only observer. It never fills, clicks, submits, or calls a CAPTCHA
 * service. When `/signup` lacks a public profile reference, it may make one
 * GET to the existing candidate page and one GET to a strict Discourse member
 * summary route found there; neither request changes server state.
 */
export async function createBrowserDiscourseContractObserver(options: { timeoutMs: number; settleMs: number }): Promise<BrowserDiscourseContractObserver> {
  const { chromium } = await importPlaywright();
  const browser = await chromium.launch({ headless: true, timeout: options.timeoutMs + 5_000 });
  return {
    async observe(preparation) {
      await assertPublicCandidateUrl(preparation.registrationUrl);
      let context: Context | undefined;
      try {
        context = await browser.newContext({ userAgent: "VeriFlow Discourse contract observer/1.0", viewport: { width: 1440, height: 1100 }, ignoreHTTPSErrors: true, serviceWorkers: "block" });
        await installSafeBrowserContextRouting(context as never);
        const page = await context.newPage();
        const response = await page.goto(preparation.registrationUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
        if ((response?.status() ?? 599) >= 400) return { observation: null, reason: "redirect_non_signup" };
        await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
        if (options.settleMs) await page.waitForTimeout(options.settleMs);
        const pageCaptchaOrBotDetected = await page.locator("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], .h-captcha, .g-recaptcha, [class*='turnstile'], [id*='turnstile'], [class*='bot-challenge']").count().then((count) => count > 0).catch(() => false);
        const form = page.locator("form#new-account");
        const formCount = await form.count().catch(() => 0);
        const observedSignupUrl = page.url();
        const facts = formCount === 1 ? await form.evaluate((element) => {
          const q = (selector: string) => element.querySelectorAll(selector).length;
          return {
            emailCount: q("input#new-account-email"),
            usernameCount: q("input#new-account-username"),
            passwordCount: q("input#new-account-password"),
            submitCount: q("button#create-account"),
            captchaOrBotDetected: Boolean(document.querySelector("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], .h-captcha, .g-recaptcha, [class*='turnstile'], [id*='turnstile'], [class*='bot-challenge']")),
            profileHrefs: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => link.href)
          };
        }).catch(() => null) : null;
        if (!facts) {
          return { observation: emptyObservation(observedSignupUrl, formCount, pageCaptchaOrBotDetected), reason: null };
        }

        const captchaOrBotDetected = pageCaptchaOrBotDetected || facts.captchaOrBotDetected;
        const signupProfile = selectDiscoursePublicProfileSummaryUrl(facts.profileHrefs, observedSignupUrl, preparation.registrationUrl);
        const profile = isExactSignupForm(facts) && !captchaOrBotDetected
          ? await discoverAndVerifyPublicProfile(page, preparation, signupProfile, options)
          : emptyVerifiedProfile();
        return {
          observation: {
            observedUrl: observedSignupUrl,
            observedAt: new Date().toISOString(),
            formCount,
            emailCount: facts.emailCount,
            usernameCount: facts.usernameCount,
            passwordCount: facts.passwordCount,
            submitCount: facts.submitCount,
            captchaOrBotDetected,
            publicProfileExampleUrl: profile.requestedUrl,
            publicProfileFinalUrl: profile.finalUrl,
            publicProfileHttpStatus: profile.httpStatus
          },
          reason: null
        };
      } catch { return { observation: null, reason: "invalid" }; } finally { if (context) await context.close().catch(() => undefined); }
    },
    async close() { await browser.close().catch(() => undefined); }
  };
}

function emptyObservation(observedUrl: string, formCount: number, captchaOrBotDetected: boolean): DiscourseRegistrationObservation {
  return {
    observedUrl,
    observedAt: new Date().toISOString(),
    formCount,
    emailCount: 0,
    usernameCount: 0,
    passwordCount: 0,
    submitCount: 0,
    captchaOrBotDetected,
    publicProfileExampleUrl: null,
    publicProfileFinalUrl: null,
    publicProfileHttpStatus: null
  };
}

function isExactSignupForm(facts: SignupFacts) {
  return facts.emailCount === 1 && facts.usernameCount === 1 && facts.passwordCount === 1 && facts.submitCount === 1;
}

async function discoverAndVerifyPublicProfile(
  page: Page,
  preparation: DiscourseContractBackfillPreparation,
  signupProfile: string | null,
  options: { timeoutMs: number; settleMs: number }
): Promise<VerifiedPublicProfile> {
  const candidateProfile = signupProfile ?? await publicProfileFromCandidatePage(page, preparation, options);
  if (!candidateProfile) return emptyVerifiedProfile();

  await assertPublicCandidateUrl(candidateProfile);
  const response = await page.goto(candidateProfile, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
  await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) }).catch(() => undefined);
  return {
    requestedUrl: candidateProfile,
    finalUrl: page.url(),
    httpStatus: response?.status() ?? 599
  };
}

async function publicProfileFromCandidatePage(
  page: Page,
  preparation: DiscourseContractBackfillPreparation,
  options: { timeoutMs: number; settleMs: number }
) {
  await assertPublicCandidateUrl(preparation.candidateUrl);
  const response = await page.goto(preparation.candidateUrl, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
  if ((response?.status() ?? 599) >= 400) return null;
  await page.locator("body").waitFor({ state: "attached", timeout: Math.min(options.timeoutMs, 3_000) });
  if (options.settleMs) await page.waitForTimeout(options.settleMs);
  const hrefs = await page.locator("body").evaluate((element) =>
    Array.from(element.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => link.href)
  );
  return selectDiscoursePublicProfileSummaryUrl(hrefs, page.url(), preparation.registrationUrl);
}

function emptyVerifiedProfile(): VerifiedPublicProfile {
  return { requestedUrl: null, finalUrl: null, httpStatus: null };
}

/**
 * Selects one exact, same-origin Discourse profile-summary target. A member
 * root link may be normalized to its only allowed sibling route, `/summary`;
 * the observer still performs a GET and the classifier validates its final
 * URL and status before the contract can be persisted.
 */
export function selectDiscoursePublicProfileSummaryUrl(
  hrefs: string[],
  candidateUrl: string,
  registrationUrl: string
) {
  const candidate = publicUrl(candidateUrl);
  const registration = publicUrl(registrationUrl);
  const prefix = registration && !registration.search ? applicationPrefix(registration.pathname) : null;
  if (!candidate || !registration || !prefix || candidate.origin !== registration.origin) return null;

  for (const href of hrefs) {
    const profile = publicUrl(href);
    if (!profile || profile.origin !== registration.origin || profile.search) continue;
    const match = profile.pathname.match(profilePathPattern(prefix));
    if (!match) continue;
    if (match[2]) return profile.toString();
    return new URL(route(prefix, `/u/${match[1]!}/summary`), registration.origin).toString();
  }
  return null;
}

function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/signup$/i.test(path)) return null;
  const prefix = path.slice(0, -"/signup".length);
  return prefix || "/";
}

function profilePathPattern(prefix: string) {
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/u/([a-z0-9][a-z0-9._-]{0,59})(/summary)?/?$`, "i");
}

function route(prefix: string, suffix: string) { return `${prefix === "/" ? "" : prefix}${suffix}`; }
function canonicalPath(input: string) { const path = `/${input.split("/").filter(Boolean).join("/")}`; return path === "/" ? path : path.replace(/\/+$/, ""); }
function escapeRegExp(input: string) { return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function publicUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null;
  } catch { return null; }
}

async function importPlaywright(): Promise<{ chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }> { const loader = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>; return await loader("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<Browser> } }; }
