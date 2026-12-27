import type { Page, Locator } from "playwright";
import { analyzeGenericRegistrationOutcome, type RegistrationOutcomeEvidence, isSuccessfulRegistrationOutcome } from "../registration-outcome-analyzer";
import type { PostRegistrationAuthEvidence } from "../post-registration-auth-analyzer";
import type { WorkerJobPayload } from "../../api-client";
import { readRegistrationCookieSignals, normalizeHost, isRuntimePlaywrightLocator, addResolvedRecipeUrl, isBrowserNetworkErrorUrl, waitForProfileCandidatePage } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlacementRecipe, RegistrationCheckpointSnapshot, PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { rankPlacementInstructionUrls, isAllowedPlacementInstructionUrl, ownerSegmentIndexes, wasCaptchaSolvedRecently, markRegistrationOutcomeSuccess, createNeutralThumbnailPng, assertScenarioSiteScope, buildProfileFallbackUrls, relatedProfileExampleUrls, inspectRegistrationCheckpoint, analyzeCurrentPostRegistrationAuth } from "./d2-0-fill-required-registration-text-fields";
import { uniqueStrings, normalizePathname, addPathCandidate, CONTENT_SUBMISSION_FALLBACK_PATHS, isPublicContentExampleSegment, normalizeProfileSlug, compactProfileSlug, firstVisibleLocator } from "./d0-1-placement-instruction-description-selectors";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { PlaywrightStepError, resolveStepTimeout, buildJobIdSuffix, hasAuthenticatedProfilePlacementField, stripNavigationHash, escapeHtmlAttribute, escapeHtmlText, escapeMarkdownLinkLabel, escapeMarkdownLinkUrl } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { throwFormActionInspectionError, isPublicContentExampleUrl, buildQueryBasedContentSubmissionFallbackUrls, addAppPathCandidates, isRelatedProfileCandidateUrl, isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { buildUniqueUsername, buildUniqueProfileSlug, buildUniqueProfileName, isExplicitSameSiteLoginRoute, hasExactDleProfileForm, rankAuthenticatedProfileNavigationCandidates } from "./d2-1-parse-exact-observed-authenticated-login-contrac";
import { isExactDleOwnedProfileUrl } from "./d1-2-first-visible-enabled-locator";

export async function collectPlacementInstructionCandidateUrls(page: Page, recipe: PlacementRecipe, publicUrlExamples: string[], contentRecipe: boolean) {
  const linkedUrls = await page
    .locator("a[href]")
    .evaluateAll((links, input) => {
      const result: string[] = [];
      const seen = new Set<string>();
      const current = new URL(window.location.href);
      const contentOnly = Boolean(input?.contentRecipe);
      for (const link of links) {
        const href = link.getAttribute("href");
        if (!href) continue;
        const text = `${href} ${link.textContent ?? ""} ${link.getAttribute("aria-label") ?? ""} ${link.id ?? ""} ${link.className ?? ""}`.toLowerCase();
        if (/privacy|terms|logout|delete|oauth|authorize|contact-us|contactus|search|srch/.test(text)) continue;
        const contentMatch = /guest[ -]?post|submit[ -]?(blog|post|article)|add[ -]?(blog|post|article)|create[ -]?(blog|post|article)|new[ -]?(blog|post|article)|write|compose|blog/.test(
          text
        );
        const genericMatch = contentMatch || /submit|add|suggest|contribute|get listed|post/.test(text);
        if (contentOnly && !contentMatch) continue;
        if (!contentOnly && !genericMatch) continue;
        try {
          const url = new URL(href, window.location.href);
          if (url.hostname !== current.hostname) continue;
          const normalized = url.toString();
          if (!seen.has(normalized)) {
            seen.add(normalized);
            result.push(normalized);
          }
        } catch {
          // Ignore invalid links.
        }
      }
      return result.slice(0, 24);
    }, { contentRecipe })
    .catch(() => []);

  return rankPlacementInstructionUrls(
    uniqueStrings(linkedUrls).filter((url) => isAllowedPlacementInstructionUrl(url, recipe, contentRecipe)),
    publicUrlExamples,
    contentRecipe
  ).slice(0, 32);
}


export function buildPublicProfileUrlsFromCurrentUrl(currentUrl: string) {
  try {
    const parsed = new URL(currentUrl);
    const candidates = new Set<string>();
    const segments = normalizePathname(parsed.pathname).split("/").filter(Boolean);
    const privateSegmentIndex = segments.findIndex((segment) =>
      /^(edit|settings|preferences|account|accounts|account-details|personal-details|contact-details|signature|privacy|dashboard|admin|wp-admin)$/.test(
        segment.toLowerCase()
      )
    );

    if (privateSegmentIndex > 0) {
      const baseSegments = segments.slice(0, privateSegmentIndex);
      addPathCandidate(candidates, parsed, `/${baseSegments.join("/")}/`);
      for (const ownerIndex of ownerSegmentIndexes(baseSegments)) {
        addPathCandidate(candidates, parsed, `/${baseSegments.slice(0, ownerIndex + 1).join("/")}/`);
      }
    }

    const search = parsed.search.toLowerCase();
    if (parsed.pathname.endsWith("/home.php") && search.includes("mod=spacecp")) {
      addPathCandidate(candidates, parsed, "/home.php?mod=space&do=profile");
    }
    if (parsed.pathname.endsWith("/member.php") && search.includes("action=profile")) {
      addPathCandidate(candidates, parsed, parsed.pathname + parsed.search);
    }

    return [...candidates];
  } catch {
    return [];
  }
}


export async function analyzeRegistrationOutcome(
  page: Page,
  registrationUrl: string,
  snapshot: RegistrationCheckpointSnapshot,
  state: PlaywrightStepState,
  assignedUsernameVisible = false
) {
  const cookieSignals = await readRegistrationCookieSignals(page);
  const outcome = analyzeGenericRegistrationOutcome({
    registrationUrl,
    currentUrl: page.url(),
    snapshot,
    captchaSolvedRecently: wasCaptchaSolvedRecently(state),
    freshLoginVerificationPending: state.freshLoginVerificationPending,
    assignedUsernameVisible,
    cookieSignals
  });
  state.registrationOutcome = outcome;
  return outcome;
}


export function markPostRegistrationAuthSuccess(
  page: Page,
  state: PlaywrightStepState,
  registrationOutcome: RegistrationOutcomeEvidence,
  postRegistrationAuth: PostRegistrationAuthEvidence
) {
  const successfulOutcome = isSuccessfulRegistrationOutcome(registrationOutcome.outcome)
    ? {
        ...registrationOutcome,
        signals: [
          ...registrationOutcome.signals,
          "post_registration_auth_confirmed",
          ...postRegistrationAuth.signals
        ].filter(Boolean)
      }
    : {
        ...registrationOutcome,
        outcome: "redirect_success" as const,
        confidence: postRegistrationAuth.confidence,
        reason: "Post-registration authenticated session was confirmed before a fresh login attempt",
        signals: [
          ...registrationOutcome.signals,
          "post_registration_auth_confirmed",
          ...postRegistrationAuth.signals
        ].filter(Boolean)
      };
  state.postRegistrationAuth = postRegistrationAuth;
  markRegistrationOutcomeSuccess(page, state, successfulOutcome);
}


export async function uploadNeutralReadBlogThumbnail(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "uploadNeutralReadBlogThumbnail" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("Read-blog thumbnail is not on a valid site URL", "manual_review", false, {
      manualReviewCode: "read_blog_thumbnail_scope_invalid"
    });
  }
  if (normalizeHost(current.hostname) !== normalizeHost(job.site.domain) || normalizePathname(current.pathname) !== "/create-blog") {
    throw new PlaywrightStepError("Read-blog thumbnail scope is invalid", "manual_review", false, {
      manualReviewCode: "read_blog_thumbnail_scope_invalid"
    });
  }

  const input = page.locator(step.selector).first();
  await input.waitFor({ state: "attached", timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000) });
  const exactInput = await input.evaluate((element) =>
    element instanceof HTMLInputElement &&
    element.type === "file" &&
    element.name === "thumbnail" &&
    (element.accept === "" || element.accept.toLowerCase().includes("image"))
  );
  if (!exactInput) {
    throw new PlaywrightStepError("Exact read-blog thumbnail input was not found", "manual_review", false, {
      manualReviewCode: "read_blog_thumbnail_input_missing"
    });
  }

  const buffer = createNeutralThumbnailPng(job.id);
  await input.setInputFiles({
    name: `authorized-workflow-${buildJobIdSuffix(job.id)}.png`,
    mimeType: "image/png",
    buffer
  });
  const uploaded = await input.evaluate((element) => {
    if (!(element instanceof HTMLInputElement) || !element.files?.length) return false;
    const file = element.files[0];
    return file.type === "image/png" && file.name.toLowerCase().endsWith(".png") && file.size > 100;
  });
  if (!uploaded) {
    throw new PlaywrightStepError("Neutral read-blog thumbnail was not retained", "validation", false, {
      manualReviewCode: "read_blog_thumbnail_not_retained"
    });
  }
}


export async function uploadNeutralRegistrationImage(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "uploadNeutralRegistrationImage" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("Registration image is not on a valid site URL", "manual_review", false, {
      manualReviewCode: "registration_image_scope_invalid"
    });
  }
  if (normalizeHost(current.hostname) !== normalizeHost(job.site.domain) || normalizePathname(current.pathname) !== "/register") {
    throw new PlaywrightStepError("Registration image scope is invalid", "manual_review", false, {
      manualReviewCode: "registration_image_scope_invalid"
    });
  }

  const expected = step.role === "avatar"
    ? { selector: "#register_avatar", id: "register_avatar", name: "avatar" }
    : { selector: "#register_cover", id: "register_cover", name: "cover" };
  if (step.selector !== expected.selector) {
    throw new PlaywrightStepError("Registration image selector is not exact", "manual_review", false, {
      manualReviewCode: "registration_image_selector_invalid"
    });
  }

  const input = page.locator(step.selector).first();
  await input.waitFor({ state: "attached", timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000) });
  const exactInput = await input.evaluate((element, expectedControl) =>
    element instanceof HTMLInputElement &&
    element.type === "file" &&
    element.id === expectedControl.id &&
    element.name === expectedControl.name &&
    (element.accept === "" || element.accept.toLowerCase().includes("image"))
  , expected);
  if (!exactInput) {
    throw new PlaywrightStepError("Exact registration image input was not found", "manual_review", false, {
      manualReviewCode: "registration_image_input_missing"
    });
  }

  const buffer = createNeutralThumbnailPng(`${job.id}:${step.role}`);
  await input.setInputFiles({
    name: `authorized-${step.role}-${buildJobIdSuffix(job.id)}.png`,
    mimeType: "image/png",
    buffer
  });
  const uploaded = await input.evaluate((element) => {
    if (!(element instanceof HTMLInputElement) || !element.files?.length) return false;
    const file = element.files[0];
    return file.type === "image/png" && file.name.toLowerCase().endsWith(".png") && file.size > 100;
  });
  if (!uploaded) {
    throw new PlaywrightStepError("Neutral registration image was not retained", "validation", false, {
      manualReviewCode: "registration_image_not_retained"
    });
  }
}


export function assertCurrentPageSiteScope(page: Page, job: WorkerJobPayload, phase: string) {
  // Production Playwright Pages always expose url(). Some unit tests use
  // intentionally partial structural mocks for selector-only helpers.
  const readUrl = (page as { url?: () => string }).url;
  if (typeof readUrl !== "function") return;
  assertScenarioSiteScope(readUrl.call(page), job.site.domain, phase, job.site.url);
}


export async function assertLocatorFormSubmissionScope(
  locator: Locator,
  job: WorkerJobPayload,
  phase: string
) {
  const evaluate = (locator as { evaluate?: Locator["evaluate"] }).evaluate;
  const runtimeLocator = isRuntimePlaywrightLocator(locator);
  if (typeof evaluate !== "function") {
    if (runtimeLocator) throwFormActionInspectionError(phase);
    return;
  }
  let actions: unknown;
  try {
    actions = await evaluate.call(locator, (element) => {
      const form = element instanceof HTMLFormElement
        ? element
        : element instanceof HTMLButtonElement ||
            element instanceof HTMLInputElement ||
            element instanceof HTMLSelectElement ||
            element instanceof HTMLTextAreaElement
          ? element.form
          : element.closest("form");
      if (!form) return [];
      // Named controls are exposed as properties on HTMLFormElement. In MyBB
      // the hidden `name=action` control therefore clobbers `form.action`
      // with a Node. Read only the literal HTML attribute for the base form
      // destination, then resolve it against the document base. Submitter
      // `formaction` overrides remain inspected independently below.
      const documentBase = document.baseURI || window.location.href;
      const formAction = form.getAttribute("action");
      const values = new Set<string>([new URL(formAction || documentBase, documentBase).toString()]);
      const directOverride = element.getAttribute("formaction");
      if (directOverride) values.add(new URL(directOverride, document.baseURI).toString());
      for (const submitter of Array.from(form.querySelectorAll("button[formaction], input[formaction]"))) {
        const override = submitter.getAttribute("formaction");
        if (override) values.add(new URL(override, document.baseURI).toString());
      }
      return [...values];
    });
  } catch {
    if (runtimeLocator) throwFormActionInspectionError(phase);
    return;
  }
  if (!Array.isArray(actions) || actions.some((action) => typeof action !== "string")) {
    if (runtimeLocator) throwFormActionInspectionError(phase);
    return;
  }
  for (const action of actions) {
    assertScenarioSiteScope(action, job.site.domain, phase, job.site.url);
  }
}


export async function collectProfileCandidateUrls(page: Page, options: { includeFallbacks?: boolean } = {}) {
  const includeFallbacks = options.includeFallbacks !== false;
  const urls = await page.locator("a[href]").evaluateAll((links) => {
    const seen = new Set<string>();
    const result: string[] = [];
    const current = new URL(window.location.href);
    for (const link of links) {
      const href = link.getAttribute("href");
      if (!href) continue;
      const text = `${href} ${link.textContent ?? ""} ${link.getAttribute("aria-label") ?? ""} ${link.id ?? ""} ${link.className ?? ""}`.toLowerCase();
      if (/support|help|privacy|terms|login|signin|oauth|authorize|logout|delete|search|srch/.test(text)) continue;
      if (
        !/profile|settings|preferences|account|dashboard|edit|user|bio|about|signature|personal|details|contact|website|homepage|control panel|user control panel|ucp|wp-admin|submit|guest[ -]?post|add[ -]?(site|listing|tool|startup|product|resource|project|app|blog|post|article)|create[ -]?(blog|post|article)|new[ -]?(blog|post|article)|my[ -]?(blog|blogs|posts|articles)|write|compose|publish|list your|get listed|suggest|contribute|directory/.test(
          text
        )
      ) {
        continue;
      }
      try {
        const url = new URL(href, window.location.href).toString();
        const parsed = new URL(url);
        if (parsed.hostname !== current.hostname) continue;
        if (!seen.has(url)) {
          seen.add(url);
          result.push(url);
        }
      } catch {
        // Ignore invalid hrefs.
      }
    }
    return result.slice(0, 12);
  });
  return includeFallbacks ? [...urls, ...buildProfileFallbackUrls(page.url())] : urls;
}


export function buildWorkbookExampleSubmissionFallbackUrls(currentUrl: string, exampleUrls: string[]) {
  const candidates = new Set<string>();
  const relatedExamples = relatedProfileExampleUrls(currentUrl, exampleUrls);

  for (const exampleUrl of relatedExamples) {
    try {
      const parsed = new URL(exampleUrl);
      if (!isPublicContentExampleUrl(parsed)) continue;

      for (const candidate of buildQueryBasedContentSubmissionFallbackUrls(parsed)) {
        addResolvedRecipeUrl(candidates, parsed, candidate);
      }
      addAppPathCandidates(candidates, parsed, CONTENT_SUBMISSION_FALLBACK_PATHS);
    } catch {
      // Ignore invalid workbook examples.
    }
  }

  return [...candidates].filter((url) => isRelatedProfileCandidateUrl(currentUrl, url)).slice(0, 48);
}


export function hasRelatedPublicContentExamples(currentUrl: string, exampleUrls: string[]) {
  return relatedProfileExampleUrls(currentUrl, exampleUrls).some((exampleUrl) => {
    try {
      const parsed = new URL(exampleUrl);
      return isPublicContentExampleUrl(parsed);
    } catch {
      return false;
    }
  });
}


export function examplePublicPathHints(currentUrl: string, exampleUrls: string[]) {
  const hints = new Set<string>();
  for (const exampleUrl of relatedProfileExampleUrls(currentUrl, exampleUrls)) {
    try {
      const parsed = new URL(exampleUrl);
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length === 0) continue;

      const firstPublicIndex = segments.findIndex(isPublicContentExampleSegment);
      if (firstPublicIndex >= 0) {
        const hintSegments = segments.slice(0, firstPublicIndex + 1).map((segment) => segment.toLowerCase());
        hints.add(`/${hintSegments.join("/")}/`);
        continue;
      }

      for (const ownerIndex of ownerSegmentIndexes(segments)) {
        const hintSegments = segments.slice(0, ownerIndex).map((segment) => segment.toLowerCase());
        if (hintSegments.length > 0) hints.add(`/${hintSegments.join("/")}/`);
      }
    } catch {
      // Ignore invalid workbook examples.
    }
  }

  return [...hints].slice(0, 16);
}


export function profileSlugCandidates(state: PlaywrightStepState, job: WorkerJobPayload) {
  const jobIdSuffix = buildJobIdSuffix(job.id);
  const profileIdentityCandidates = [
    state.profileSlug,
    state.profileName,
    state.profileName?.replace(/\s+/g, ""),
    job.email?.email?.split("@")[0]
  ];
  const hasProfileIdentity = profileIdentityCandidates.some((candidate) => candidate && candidate.trim().length > 0);
  const rawCandidates = [
    ...(hasProfileIdentity ? [buildUniqueUsername(state, jobIdSuffix), buildUniqueProfileSlug(state, jobIdSuffix), buildUniqueProfileName(state, jobIdSuffix)] : []),
    ...profileIdentityCandidates
  ];
  const candidates = new Set<string>();
  for (const rawCandidate of rawCandidates) {
    const normalizedCandidates = [normalizeProfileSlug(rawCandidate), compactProfileSlug(rawCandidate)];
    for (const normalizedCandidate of normalizedCandidates) {
      if (normalizedCandidate && normalizedCandidate.length >= 3) candidates.add(normalizedCandidate);
    }
  }
  return [...candidates].slice(0, 4);
}


export async function clickVisibleElementByText(page: Page, labels: string[], job?: WorkerJobPayload) {
  const expectedHostMarker = "__veriflow_expected_host__:";
  const evaluate = (page as {
    evaluate?: (callback: (input: string[]) => unknown, input: string[]) => Promise<unknown>;
  }).evaluate;
  if (!evaluate) return false;

  const result = await evaluate
    .call(
      page,
      (input) => {
        const marker = "__veriflow_expected_host__:";
        const expectedHost = input.find((value) => value.startsWith(marker))?.slice(marker.length);
        const allowedLabels = input.filter((value) => !value.startsWith(marker));
        const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
        const normalizeHost = (value: string) => value.toLowerCase().replace(/^www\./, "");
        const labels = allowedLabels.map(normalize).filter(Boolean);
        if (!labels.length) return { clicked: false };

        const textFor = (element: Element) => {
          if (element instanceof HTMLInputElement) return element.value || element.getAttribute("aria-label") || element.title || "";
          return element.textContent || element.getAttribute("aria-label") || element.getAttribute("title") || "";
        };
        const isVisible = (element: Element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
        };
        const isDisabled = (element: Element) =>
          (element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement) && element.disabled;

        const candidates = Array.from(
          document.querySelectorAll("button,input,a,[role='button'],[onclick],.btn,.button,[class*='btn' i],[class*='button' i]")
        );
        for (const element of candidates) {
          if (!isVisible(element) || isDisabled(element) || element.getAttribute("aria-disabled") === "true") continue;
          const text = normalize(textFor(element));
          if (!text) continue;
          if (!labels.some((label) => text === label || text.includes(label))) continue;
          if (!(element instanceof HTMLElement)) continue;
          if (expectedHost) {
            const form = element instanceof HTMLButtonElement || element instanceof HTMLInputElement
              ? element.form
              : element.closest("form");
            if (form) {
              const actions = new Set<string>([form.action || window.location.href]);
              const directOverride = element.getAttribute("formaction");
              if (directOverride) actions.add(new URL(directOverride, document.baseURI).toString());
              for (const submitter of Array.from(form.querySelectorAll("button[formaction], input[formaction]"))) {
                const override = submitter.getAttribute("formaction");
                if (override) actions.add(new URL(override, document.baseURI).toString());
              }
              for (const action of actions) {
                try {
                  const url = new URL(action);
                  if (
                    url.protocol !== "https:" ||
                    url.username ||
                    url.password ||
                    url.port ||
                    normalizeHost(url.hostname) !== normalizeHost(expectedHost)
                  ) return { clicked: false, unsafeAction: action };
                } catch {
                  return { clicked: false, unsafeAction: action };
                }
              }
            }
          }
          element.click();
          return { clicked: true };
        }
        return { clicked: false };
      },
      job ? [...labels, `${expectedHostMarker}${job.site.domain}`] : labels
    )
    .catch(() => ({ clicked: false }));
  if (typeof result === "boolean") return result;
  if (!result || typeof result !== "object") return false;
  const outcome = result as { clicked?: unknown; unsafeAction?: unknown };
  if (typeof outcome.unsafeAction === "string" && job) {
    assertScenarioSiteScope(outcome.unsafeAction, job.site.domain, "before_text_fallback_click", job.site.url);
  }
  return outcome.clicked === true;
}


/** Shared post-submit proof for generic and exact observed login paths. */
export async function confirmAuthenticatedMappingLogin(
  page: Page,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  deadlineAt: number
) {
  const checkpoint = await inspectRegistrationCheckpoint(page);
  if (checkpoint.captchaSelector) {
    throw new PlaywrightStepError("CAPTCHA blocks authenticated mapping after sign-in", "captcha", false, {
      manualReviewReason: "CAPTCHA detected after the authenticated mapping sign-in attempt"
    });
  }
  if (checkpoint.authenticationFailureSignal) {
    throw new PlaywrightStepError("Authenticated mapping credentials were rejected", "auth", false, {
      manualReviewReason: `The site rejected the assigned account: ${checkpoint.authenticationFailureSignal}`,
      postRegistrationAuth: state.postRegistrationAuth
    });
  }
  const explicitLoginSurfaceRemained =
    isExplicitSameSiteLoginRoute(page.url(), job.site.domain) &&
    Boolean(await firstVisibleLocator(page, "input[type='password']", Math.min(750, Math.max(250, deadlineAt - Date.now()))));
  if (checkpoint.loginForm || checkpoint.registrationForm || explicitLoginSurfaceRemained) {
    const postRegistrationAuth = await analyzeCurrentPostRegistrationAuth(page, state.registrationUrl ?? state.registrationCheckpointUrl, checkpoint, job, state);
    if (postRegistrationAuth.outcome === "authenticated_session_confirmed") {
      state.authenticatedSession = true;
      state.registrationCompleted = true;
      state.registrationCheckpointUrl = page.url();
      return;
    }
    throw new PlaywrightStepError("Authenticated mapping login was not confirmed", "auth", false, {
      manualReviewReason: explicitLoginSurfaceRemained
        ? "A visible password field remained on an explicit same-site login route after the assigned-credential sign-in attempt"
        : "The login or registration form remained visible after the authenticated mapping sign-in attempt",
      postRegistrationAuth: state.postRegistrationAuth
    });
  }
  if (isBrowserNetworkErrorUrl(page.url())) {
    throw new PlaywrightStepError("Authenticated mapping navigation failed", "network", true, {
      manualReviewReason: "The browser received a transient network error after the login submit"
    });
  }
  if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("Authenticated mapping left the site scope", "manual_review", false, {
      manualReviewReason: "Authenticated mapping redirected to an external provider",
      postRegistrationAuth: state.postRegistrationAuth
    });
  }
  state.authenticatedSession = true;
}


export async function hasExactDleOwnedProfileForm(page: Page, job: WorkerJobPayload) {
  const username = job.registrationIdentity?.username?.trim();
  if (!username || !isExactDleOwnedProfileUrl(page.url(), job.site.domain, username)) return false;
  return hasExactDleProfileForm(page, job);
}


/**
 * Performs a bounded read-only walk over same-site profile/settings anchors.
 * It never clicks buttons, fills fields, submits forms, or follows account
 * security/billing/destructive routes. Hidden menu anchors are intentionally
 * eligible because many sites render profile links inside a collapsed menu.
 */
export async function discoverAuthenticatedProfileEditor(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "discoverAuthenticatedProfileEditor" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  if (!state.authenticatedSession) {
    throw new PlaywrightStepError("Authenticated profile discovery requires a confirmed session", "auth", false);
  }
  if (await hasAuthenticatedProfilePlacementField(page)) return;

  const maxPages = Math.max(1, Math.min(step.maxPages ?? 5, 8));
  const deadlineAt = Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000);
  const visited = new Set<string>([stripNavigationHash(page.url())]);
  const pending: string[] = [];
  const enqueueObservedAnchors = async () => {
    const observed = await page.locator("a[href]").evaluateAll((anchors) => anchors.map((element) => ({
      href: element instanceof HTMLAnchorElement ? element.href : "",
      text: [element.textContent, element.getAttribute("aria-label"), element.getAttribute("title")]
        .filter(Boolean)
        .join(" ")
    })));
    for (const url of rankAuthenticatedProfileNavigationCandidates(observed, page.url(), job.site.domain, maxPages * 3)) {
      if (!visited.has(url) && !pending.includes(url)) pending.push(url);
    }
  };
  await enqueueObservedAnchors();

  let opened = 0;
  while (pending.length && opened < maxPages && Date.now() < deadlineAt) {
    const nextUrl = pending.shift()!;
    visited.add(nextUrl);
    try {
      await page.goto(nextUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.max(1_000, Math.min(10_000, deadlineAt - Date.now()))
      });
      await waitForProfileCandidatePage(page, Math.min(deadlineAt, Date.now() + 8_000));
    } catch {
      continue;
    }
    opened += 1;
    if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) continue;
    const checkpoint = await inspectRegistrationCheckpoint(page);
    if (checkpoint.captchaSelector || checkpoint.authenticationFailureSignal || checkpoint.loginForm || checkpoint.registrationForm) continue;
    if (await hasAuthenticatedProfilePlacementField(page)) return;
    await enqueueObservedAnchors();
  }
}


export function resolveScenarioTemplate(value: string | undefined, job: WorkerJobPayload, state: PlaywrightStepState): string | undefined {
  if (!value) return undefined;
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const anchor = job.targetLink?.anchor || targetUrl;
  const plainUrl = job.targetLink?.linkFormat === "plain_url" ? anchor : targetUrl;
  const jobIdSuffix = buildJobIdSuffix(job.id);
  const uniqueProfileSlug = buildUniqueProfileSlug(state, jobIdSuffix);
  const replacements: Record<string, string> = {
    jobId: job.id,
    jobIdSuffix,
    projectNumber: job.project.number,
    projectTargetUrl: job.project.targetUrl,
    targetUrl,
    plainUrl,
    anchor,
    linkHtml: `<a href="${escapeHtmlAttribute(targetUrl)}">${escapeHtmlText(anchor)}</a>`,
    markdownLink: `[${escapeMarkdownLinkLabel(anchor)}](${escapeMarkdownLinkUrl(targetUrl)})`,
    bbcodeLink: `[url=${targetUrl}]${anchor}[/url]`,
    description: state.description ?? job.targetLink?.description ?? "",
    email: job.email?.email ?? "",
    sitePassword: job.siteAccount?.password ?? "",
    siteUrl: job.site.url,
    siteDomain: job.site.domain,
    profileUrl: state.profileUrl ?? "",
    placedUrl: state.placedUrl ?? "",
    emailLink: state.emailLink ?? "",
    profileName: state.profileName ?? "",
    profileSlug: state.profileSlug ?? "",
    uniqueProfileName: buildUniqueProfileName(state, jobIdSuffix),
    uniqueProfileSlug,
    uniqueUsername: state.assignedUsername ?? job.registrationIdentity?.username ?? buildUniqueUsername(state, jobIdSuffix),
    placementTitle: state.placementTitle ?? ""
  };
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key: string) => {
    // Persisted pre-migration schemas used {{emailPassword}} for the site
    // credential. Preserve execution compatibility, but map it only to the
    // dedicated site password and never to the mailbox secret.
    const normalizedKey = key === "emailPassword" ? "sitePassword" : key;
    return replacements[normalizedKey] ?? "";
  });
}
