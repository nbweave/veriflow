import type { Page } from "playwright";
import { type CaptchaProvider, type CaptchaConfig, solveCaptcha } from "../../captcha-client";
import type { WorkerJobPayload } from "../../api-client";
import { serializeCaptchaCookies, injectCaptchaToken, waitForProfileCandidatePage } from "./d0-0-authenticated-mapping-captcha-selector";
import type { ExactObservedAuthenticatedLoginContract, PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { exactObservedLoginUrl, exactObservedFormSelector, exactObservedSubmitSelector, PlaywrightStepError, resolveStepTimeout, stripNavigationHash, decodeURIComponentSafe } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import type { SafeLoginNavigationCandidate } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { exactObservedInputSelector, selectSafeLoginNavigationIndexes } from "./d1-2-first-visible-enabled-locator";
import { discoverCaptchaChallenge } from "./d1-0-playwright-scenario-step";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import { isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { normalizePathname, normalizeProfileSlug } from "./d0-1-placement-instruction-description-selectors";

/**
 * Validates the persisted observation before it reaches the browser.  This is
 * a second boundary after the API compiler: scenario JSON is untrusted at the
 * worker edge, so a malformed observation must never fall through to generic
 * credential discovery.
 */
export function parseExactObservedAuthenticatedLoginContract(input: unknown): ExactObservedAuthenticatedLoginContract | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const contract = input as Record<string, unknown>;
  if (contract.version !== 1 || contract.kind !== "authenticated_login_observed_v1") return null;
  if (
    contract.identifierKind !== "email" &&
    contract.identifierKind !== "username" &&
    contract.identifierKind !== "username_or_email"
  ) return null;

  const loginEntryUrl = exactObservedLoginUrl(contract.loginEntryUrl);
  const observedUrl = exactObservedLoginUrl(contract.observedUrl);
  const formAction = exactObservedLoginUrl(contract.formAction);
  const observedAt = typeof contract.observedAt === "string" && Number.isFinite(new Date(contract.observedAt).getTime())
    ? contract.observedAt
    : null;
  const formSelector = exactObservedFormSelector(contract.formSelector);
  const identifierSelector = exactObservedInputSelector(contract.identifierSelector);
  const passwordSelector = exactObservedInputSelector(contract.passwordSelector);
  const submitSelector = exactObservedSubmitSelector(contract.submitSelector, formSelector?.id ?? null);
  if (
    !loginEntryUrl || !observedUrl || !formAction || !observedAt || !formSelector || !identifierSelector || !passwordSelector || !submitSelector ||
    loginEntryUrl.origin !== observedUrl.origin || observedUrl.origin !== formAction.origin
  ) return null;

  return {
    version: 1,
    kind: "authenticated_login_observed_v1",
    loginEntryUrl: loginEntryUrl.toString(),
    observedUrl: observedUrl.toString(),
    observedAt,
    formSelector: formSelector.selector,
    formAction: formAction.toString(),
    identifierSelector,
    identifierKind: contract.identifierKind,
    passwordSelector,
    submitSelector
  };
}


export async function solveExactAuthenticatedLoginCaptcha(
  page: Page,
  provider: CaptchaProvider | undefined,
  captchaConfig: CaptchaConfig | undefined,
  deadlineAt: number
) {
  const discovered = await discoverCaptchaChallenge(page);
  if (!discovered?.kind || !discovered.siteKey) {
    throw new PlaywrightStepError("Login CAPTCHA kind or sitekey was not found", "captcha", false, {
      captchaProvider: provider ?? captchaConfig?.captchaProvider,
      captchaKind: discovered?.kind ?? "unknown"
    });
  }
  const solved = await solveCaptcha(
    {
      kind: discovered.kind,
      websiteURL: page.url(),
      websiteKey: discovered.siteKey,
      action: discovered.action,
      minScore: discovered.kind === "recaptcha_v3" ? 0.3 : undefined,
      isEnterprise: discovered.isEnterprise,
      isInvisible: discovered.isInvisible,
      recaptchaDataSValue: discovered.recaptchaDataSValue,
      apiDomain: discovered.apiDomain,
      provider,
      userAgent: await page.evaluate(() => navigator.userAgent),
      cookies: await serializeCaptchaCookies(page),
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 120_000)
    },
    captchaConfig ?? {}
  );
  await injectCaptchaToken(page, discovered.kind, undefined, solved.token);
  await page.waitForTimeout(Math.min(500, Math.max(50, deadlineAt - Date.now())));
}


export function isExactWoWonderUnusualLoginUrl(rawUrl: string, siteDomain: string) {
  try {
    const url = new URL(rawUrl);
    return isSiteScopedNavigationUrl(url.toString(), siteDomain) && normalizePathname(url.pathname) === "/unusual-login";
  } catch {
    return false;
  }
}


export function isExactSameSiteReadBlogComposer(rawUrl: string, siteDomain: string) {
  try {
    const url = new URL(rawUrl);
    return isSiteScopedNavigationUrl(url.toString(), siteDomain) && normalizePathname(url.pathname) === "/create-blog";
  } catch {
    return false;
  }
}


export async function hasExactDleProfileForm(page: Page, job: WorkerJobPayload) {
  const username = job.registrationIdentity?.username?.trim();
  if (!username || !isSiteScopedNavigationUrl(page.url(), job.site.domain)) return false;
  return page.evaluate(({ username }) => {
    const forms = Array.from(document.querySelectorAll("form#userinfo[name='userinfo']"));
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return false;
    const form = forms[0];
    let action: URL;
    try {
      action = new URL(form.action || location.href, location.href);
    } catch {
      return false;
    }
    const actionSegments = action.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    const actionIsOwnedProfile = actionSegments.length === 2 && actionSegments[0] === "user" && actionSegments[1] === username.toLowerCase();
    const samePath = action.pathname.replace(/\/+$/, "") === location.pathname.replace(/\/+$/, "");
    if (action.hostname !== location.hostname || (!samePath && !actionIsOwnedProfile)) return false;
    const exactCoreControls = [
      "input[name='fullname'][type='text']",
      "input[name='email']:is([type='email'], [type='text'])",
      "input[name='password1'][type='password']",
      "input[name='password2'][type='password']",
      "textarea[name='info']",
      "input[name='submit']:is([type='hidden'], [type='submit'], [type='image'])",
      "input[name='doaction'][type='hidden']",
      "input[name='id'][type='hidden']",
      "input[name='dle_allow_hash'][type='hidden']"
    ];
    // DLE versions differ in optional `land` and `signature` fields. The
    // identity, password, about, submit and CSRF/owner controls are the stable
    // authenticated owner-form contract across the observed variants.
    return exactCoreControls.every((selector) => form.querySelectorAll(selector).length === 1);
  }, { username }).catch(() => false);
}


/**
 * A same-site URL whose path terminates in an unambiguous login token. This is
 * deliberately narrower than the navigation selector: it is used only as a
 * post-submit rejection guard when a visible password field still remains.
 */
export function isExplicitSameSiteLoginRoute(rawUrl: string, domain: string) {
  try {
    const url = new URL(rawUrl);
    if (!isSiteScopedNavigationUrl(url.toString(), domain)) return false;
    const segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    return ["login", "logon", "signin", "sign-in"].includes(segments.at(-1) ?? "");
  } catch {
    return false;
  }
}


/**
 * Family adapters may provide only an unambiguous same-site HTTPS /login
 * document. This prevents a generic mapper from opening an OSSN POST action
 * such as /action/user/login, which returns a 406 when visited by GET.
 */
export function isExactSameSiteLoginEntryUrl(rawUrl: string, domain: string) {
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      !isSiteScopedNavigationUrl(url.toString(), domain)
    ) return false;
    const segments = url.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    return segments.at(-1) === "login" && !segments.includes("action");
  } catch {
    return false;
  }
}


export function selectSingleSafeLoginNavigationIndex(candidates: SafeLoginNavigationCandidate[], domain: string) {
  const matches = selectSafeLoginNavigationIndexes(candidates, domain);
  if (matches.length === 0) return null;
  const destinations = new Set(matches.map((index) => {
    const candidate = candidates.find((entry) => entry.index === index);
    if (!candidate) return "";
    try {
      const url = new URL(candidate.href);
      url.hash = "";
      return url.toString();
    } catch {
      return "";
    }
  }));
  return destinations.size === 1 && !destinations.has("") ? matches[0] : null;
}


/**
 * Opens one exact, already observed navigation item. The item must be unique,
 * visible and non-submit; the action never fills, saves or submits a form.
 */
export async function openAuthenticatedNavigation(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "openAuthenticatedNavigation" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  if (!state.authenticatedSession) {
    throw new PlaywrightStepError("Authenticated mapping navigation requires a confirmed session", "auth", false);
  }
  const expected = step.text.replace(/\s+/g, " ").trim().toLowerCase();
  const controls = page.locator("a, button, [role='button']");
  const matchingIndexes = await controls.evaluateAll((elements, input) => {
    const isVisible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const normalized = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    return elements.flatMap((element, index) => {
      if (!isVisible(element)) return [];
      if (element instanceof HTMLButtonElement && element.type.toLowerCase() === "submit") return [];
      if (normalized(element.textContent ?? element.getAttribute("aria-label")) !== input.text) return [];
      if (element instanceof HTMLAnchorElement && element.href) {
        const host = new URL(element.href, location.href).hostname.toLowerCase();
        if (host !== input.domain && !host.endsWith(`.${input.domain}`)) return [];
      }
      return [index];
    });
  }, { text: expected, domain: job.site.domain.toLowerCase() });
  if (matchingIndexes.length !== 1) {
    throw new PlaywrightStepError("Observed authenticated navigation is not unique", "manual_review", false, {
      manualReviewReason: `Expected exactly one visible non-submit navigation item named ${step.text}; found ${matchingIndexes.length}`
    });
  }
  await controls.nth(matchingIndexes[0]).click({ timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000) });
  await waitForProfileCandidatePage(page, Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000));
  if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("Authenticated navigation left the site scope", "manual_review", false, {
      manualReviewReason: "The observed profile navigation redirected to an external domain"
    });
  }
}


export function rankAuthenticatedProfileNavigationCandidates(
  candidates: Array<{ href: string; text?: string }>,
  currentUrl: string,
  siteDomain: string,
  limit = 15
) {
  const current = stripNavigationHash(currentUrl);
  const ranked = new Map<string, number>();
  for (const candidate of candidates) {
    let url: URL;
    try {
      url = new URL(candidate.href, currentUrl);
    } catch {
      continue;
    }
    url.hash = "";
    const normalizedUrl = url.toString();
    if (url.protocol !== "https:" || url.username || url.password || normalizedUrl === current) continue;
    if (!isSiteScopedNavigationUrl(normalizedUrl, siteDomain)) continue;
    const route = decodeURIComponentSafe(`${url.pathname}${url.search}`).toLowerCase();
    if (/logout|logoff|signout|delete|remove|unsubscribe|deactivat|close-account|password|security|billing|payment|checkout|admin|oauth|authorize/.test(route)) continue;
    const text = (candidate.text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const signal = `${text} ${route}`;
    let score = 0;
    if (/edit (?:my )?profile|редактир.*профил|プロフィール.*編集|edit-profile|profile\/edit/.test(signal)) score += 120;
    if (/profile settings|account settings|настройк.*профил|settings\/profile|profile\/settings/.test(signal)) score += 105;
    if (/website|homepage|bio|biography|description|about me|signature|website-url/.test(signal)) score += 75;
    if (/usercp\.php|ucp\.php|spacecp|account\/personal|account\/details/.test(signal)) score += 70;
    if (/settings|настройк|設定/.test(signal)) score += 55;
    if (/account|аккаунт|アカウント/.test(signal)) score += 45;
    if (/profile|профил|プロフィール/.test(signal)) score += 35;
    if (score === 0) continue;
    ranked.set(normalizedUrl, Math.max(score, ranked.get(normalizedUrl) ?? 0));
  }
  return [...ranked.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, Math.max(1, Math.min(limit, 50)))
    .map(([url]) => url);
}


export function buildUniqueProfileSlug(state: PlaywrightStepState, suffix: string) {
  const base = normalizeProfileSlug(state.profileSlug) || normalizeProfileSlug(state.profileName) || "veriflow";
  const maxBaseLength = Math.max(1, 48 - suffix.length - 1);
  const trimmedBase = base.slice(0, maxBaseLength).replace(/-+$/g, "") || "veriflow";
  return `${trimmedBase}-${suffix}`.slice(0, 64);
}


export function buildUniqueProfileName(state: PlaywrightStepState, suffix: string) {
  const base = (state.profileName || state.profileSlug || "VeriFlow").replace(/\s+/g, " ").trim() || "VeriFlow";
  return `${base} ${suffix}`.slice(0, 64);
}


export function buildUniqueUsername(state: PlaywrightStepState, suffix: string) {
  const base = (state.profileSlug || state.profileName || "veriflow")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, Math.max(1, 48 - suffix.length)) || "veriflow";
  return `${base}${suffix}`.slice(0, 48);
}
