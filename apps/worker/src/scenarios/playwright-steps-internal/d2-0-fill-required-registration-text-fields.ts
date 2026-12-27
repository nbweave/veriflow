import type { Page, Locator } from "playwright";
import { type PlaywrightLocatorInput, resolvePlaywrightLocator } from "../semantic-locator";
import type { WorkerJobPayload } from "../../api-client";
import { analyzePostRegistrationAuth } from "../post-registration-auth-analyzer";
import type { RegistrationOutcomeEvidence } from "../registration-outcome-analyzer";
import { type CaptchaProvider, type CaptchaConfig, solveCaptcha } from "../../captcha-client";
import { deflateSync } from "node:zlib";
import { safeUrl, pageContainsValue, profileFieldProbeTimeout, hasVisibleAssignedUsername, isBrowserNetworkErrorUrl, isLikelyLoginUrl, isLikelyEmailConfirmationUrl, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR, serializeCaptchaCookies, injectCaptchaToken, normalizeHost, isEmailNavigationPhase } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, PlacementRecipe, RegistrationCheckpointSnapshot } from "./d0-0-authenticated-mapping-captcha-selector";
import { isReadBlogPlacementRecipe, normalizePlacementRecipe, buildSelectorList, contentSubmissionUrlRank, matchesInstructionAvoidList, matchesInstructionExplicitSubmitUrl, isLikelyPublicPlacementUrl, discoverCaptchaChallenge } from "./d1-0-playwright-scenario-step";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { resolveStepTimeout, fillProfileLocator, fillDirectorySubmissionFieldsBySemanticDom, PlaywrightStepError } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { normalizePathname, readRecord, PLACEMENT_INSTRUCTION_DESCRIPTION_SELECTORS, isDirectorySubmissionCandidateUrl, firstVisibleLocator, isWordPressPath, isPhpBbPath, isMyBbPath, isVBulletinPath, isSmfPath, isClassicPhpProfilePath, isAspNetProfilePath, isCgiForumProfilePath, isXenForoPath, isDiscoursePath, uniqueStrings, stringArray, isStaticProfileSegment, isPublicContentExampleSegment, normalizeProfileSlug, isPasswordConfirmationSelector } from "./d0-1-placement-instruction-description-selectors";
import { firstVisibleFillableLocator, EMAIL_FILL_FALLBACK_SELECTOR, PASSWORD_CONFIRMATION_FILL_FALLBACK_SELECTOR, PASSWORD_FILL_FALLBACK_SELECTOR, USERNAME_FILL_FALLBACK_SELECTOR } from "./d1-2-first-visible-enabled-locator";
import { DIRECTORY_TITLE_SELECTORS, PROFILE_LINK_SELECTORS, PROFILE_DESCRIPTION_SELECTORS, isWorkbookContentSubmissionCandidateUrl, isPublicContentExampleUrl, readPostRegistrationCookieNames, isSiteScopedNavigationUrl, inspectRegistrationCheckpointOnce, pngChunk, isSameSiteEmailNavigationUrl, buildContextualProfileFallbackUrls, addAppPathCandidates, resolveWorkbookExampleUrlsFromJob, isRootSlugOwnerSegment, isLikelyContentSlugSegment, isRelatedProfileCandidateUrl } from "./d1-1-detect-profile-discovery-rate-limit";

/**
 * Registration forms often expose confirmation and identity fields that were
 * absent from the intake snapshot. Fill only blank, visible, bounded controls
 * inside the already selected registration form. Phone, URL/content, CAPTCHA,
 * OTP, file, radio and marketing controls remain excluded.
 */
export async function fillRequiredRegistrationTextFields(
  page: Page,
  formSelector: PlaywrightLocatorInput,
  value: string,
  maxFields: number,
  limits: PlaywrightStepLimits,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  timeoutMs?: number
) {
  if (!value.trim()) return;
  const fieldSelectors = [
    "input:not([type='hidden']):not([type='submit']):not([type='button']):not([type='reset']):not([type='image']):not([type='file']):not([type='radio'])",
    "textarea"
  ];
  let fields: Locator;
  if (typeof formSelector === "string") {
    fields = page.locator(fieldSelectors.map((fieldSelector) => `${formSelector} ${fieldSelector}`).join(", "));
  } else {
    const form = resolvePlaywrightLocator(page, formSelector);
    await form.waitFor({ state: "visible", timeout: resolveStepTimeout(limits.remainingMs, timeoutMs ?? 2_000) });
    fields = form.locator(fieldSelectors.join(", "));
  }
  const count = Math.min(await fields.count(), 40);
  const maximumChanges = Math.max(0, maxFields);
  const perFieldTimeout = resolveStepTimeout(limits.remainingMs, timeoutMs ?? 2_000);
  const nameParts = value.split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || "Alex";
  const lastName = nameParts.slice(1).join(" ") || "Morgan";
  const username = state.assignedUsername ?? job.registrationIdentity?.username ?? value.replace(/[^a-z0-9]/gi, "").slice(0, 15);
  let changes = 0;
  for (let index = 0; index < count && changes < maximumChanges; index += 1) {
    const field = fields.nth(index);
    const fillable = await field.evaluate((element) => {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false;
      if (element.disabled || element.readOnly) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0 || rect.width <= 0 || rect.height <= 0) return false;
      const labels = element.labels
        ? Array.from(element.labels).map((label) => label.textContent ?? "").join(" ")
        : element.closest("label")?.textContent ?? "";
      const context = [element.name, element.id, element.placeholder, element.autocomplete, element.getAttribute("aria-label"), labels]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const inputType = element instanceof HTMLInputElement ? element.type.toLowerCase() : "textarea";
      if (/captcha|security|verification.?code|otp|one.?time|phone|mobile|tel(?:ephone)?|url|website|link|bio|about|description|newsletter|marketing|promo/.test(context)) return false;
      if (inputType === "checkbox") {
        if (!(element instanceof HTMLInputElement)) return false;
        if (element.checked) return false;
        return element.required || /terms|privacy|condition|agree|consent|policy|utilisation|nutzungsbeding|datenschutz/.test(context)
          ? { kind: "checkbox" }
          : false;
      }
      if (element.value.trim()) return false;
      if (inputType === "email" || /e-?mail|mail address/.test(context)) return { kind: "email" };
      if (inputType === "password" || /password|passwort|mot de passe/.test(context)) return { kind: "password" };
      if (/first.?name|given.?name|pr[eé]nom|vorname/.test(context)) return { kind: "first_name" };
      if (/last.?name|family.?name|surname|nom de famille|nachname/.test(context)) return { kind: "last_name" };
      if (/user.?name|nickname|screen.?name|\blogin\b/.test(context)) return { kind: "username" };
      if (inputType === "date" || /birth|birthday|date of birth|geburt/.test(context)) {
        return { kind: inputType === "date" ? "birth_date_iso" : "birth_date_text" };
      }
      if (/full.?name|display.?name|(^|\s)name(\s|$)|company|organisation|organization/.test(context)) return { kind: "profile_name" };
      const freeText = ["text", "search", "textarea", ""].includes(inputType);
      return element.required && freeText ? { kind: "profile_name" } : false;
    }).catch(() => false);
    if (!fillable) continue;
    const kind = fillable === true ? "profile_name" : String(fillable.kind);
    if (kind === "checkbox") {
      await field.check({ timeout: perFieldTimeout });
      changes += 1;
      continue;
    }
    const nextValue =
      kind === "email" ? job.email?.email ?? "" :
      kind === "password" ? job.siteAccount?.password ?? "" :
      kind === "first_name" ? firstName :
      kind === "last_name" ? lastName :
      kind === "username" ? username :
      kind === "birth_date_iso" ? "1990-01-01" :
      kind === "birth_date_text" ? "01/01/1990" :
      value;
    if (!nextValue) continue;
    await field.fill(nextValue, { timeout: perFieldTimeout });
    changes += 1;
  }
}


export async function isInstructionPlacementVerified(
  page: Page,
  plainUrl: string,
  state: PlaywrightStepState,
  recipe: PlacementRecipe,
  publicUrlExamples: string[]
) {
  if (!isReadBlogPlacementRecipe(recipe, publicUrlExamples)) return true;
  const placedUrl = safeUrl(state.placedUrl);
  const currentUrl = safeUrl(page.url());
  if (!placedUrl || !currentUrl) return false;
  if (placedUrl.origin !== currentUrl.origin || normalizePathname(placedUrl.pathname) !== normalizePathname(currentUrl.pathname)) return false;
  if (!placedUrl.pathname.split("/").filter(Boolean).some((segment) => segment.toLowerCase() === "read-blog")) return false;
  return Boolean(plainUrl && (await pageContainsValue(page, plainUrl)));
}


export function clearUnverifiedPlacementState(state: PlaywrightStepState) {
  delete state.profileUrl;
  delete state.placedUrl;
}


export function resolvePlacementRecipe(stepRecipe: PlacementRecipe | undefined, job: WorkerJobPayload): PlacementRecipe {
  const schema = job.site.scenarios?.[0]?.schema;
  const schemaRecord = readRecord(schema);
  return normalizePlacementRecipe(stepRecipe ?? readRecord(schemaRecord?.placementRecipe));
}


export async function fillPlacementInstructionFields(
  page: Page,
  recipe: PlacementRecipe,
  input: {
    titleValue: string;
    descriptionValue: string;
    plainUrl: string;
    linkHtml: string;
    deadlineAt: number;
    strictRecipeSelectors?: boolean;
  }
) {
  const timeoutMs = profileFieldProbeTimeout(input.deadlineAt);
  const title = await firstVisibleFillableLocator(
    page,
    input.strictRecipeSelectors ? buildSelectorList(recipe.titleSelectors) : buildSelectorList(recipe.titleSelectors, DIRECTORY_TITLE_SELECTORS),
    timeoutMs
  );
  const link = await firstVisibleFillableLocator(
    page,
    input.strictRecipeSelectors ? buildSelectorList(recipe.linkSelectors) : buildSelectorList(recipe.linkSelectors, PROFILE_LINK_SELECTORS),
    timeoutMs
  );
  const description = await firstVisibleFillableLocator(
    page,
    input.strictRecipeSelectors
      ? buildSelectorList(recipe.descriptionSelectors)
      : buildSelectorList(recipe.descriptionSelectors, PLACEMENT_INSTRUCTION_DESCRIPTION_SELECTORS, PROFILE_DESCRIPTION_SELECTORS),
    timeoutMs
  );

  const result = { titleFilled: false, descriptionFilled: false, linkFilled: false };
  if (title) {
    await fillProfileLocator(title, input.titleValue);
    result.titleFilled = true;
  }
  if (description) {
    await fillProfileLocator(
      description,
      link ? input.descriptionValue : `${input.descriptionValue}\n\n${input.plainUrl}`,
      link ? undefined : `${input.descriptionValue}<br>${input.linkHtml}`
    );
    result.descriptionFilled = true;
    if (!link && input.plainUrl) result.linkFilled = true;
  }
  if (link) {
    await fillProfileLocator(link, input.plainUrl, input.linkHtml);
    result.linkFilled = true;
  }

  if (!input.strictRecipeSelectors && (!result.linkFilled || (!result.titleFilled && !result.descriptionFilled))) {
    const semantic = await fillDirectorySubmissionFieldsBySemanticDom(page, {
      titleValue: input.titleValue,
      descriptionValue: input.descriptionValue,
      plainUrl: input.plainUrl,
      linkHtml: input.linkHtml
    });
    result.titleFilled ||= semantic.titleFilled;
    result.descriptionFilled ||= semantic.descriptionFilled;
    result.linkFilled ||= semantic.linkFilled;
  }

  return result;
}


export function rankPlacementInstructionUrls(urls: string[], publicUrlExamples: string[], contentRecipe: boolean) {
  if (!contentRecipe) return urls;
  return urls
    .map((url, index) => ({ url, index, rank: contentSubmissionUrlRank(url, publicUrlExamples) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((item) => item.url);
}


export function isAllowedPlacementInstructionUrl(rawUrl: string, recipe: PlacementRecipe, contentRecipe: boolean) {
  if (matchesInstructionAvoidList(rawUrl, recipe)) return false;
  if (matchesInstructionExplicitSubmitUrl(rawUrl, recipe)) return true;
  if (!isLikelyPublicPlacementUrl(rawUrl) && !isDirectorySubmissionCandidateUrl(rawUrl)) return false;
  if (!contentRecipe) return true;
  return isWorkbookContentSubmissionCandidateUrl(rawUrl);
}


export function isContentPlacementRecipe(recipe: PlacementRecipe, publicUrlExamples: string[]) {
  if (recipe.placementType && /blog|post|article|content|guest/i.test(recipe.placementType)) return true;
  return publicUrlExamples.some((example) => {
    const parsed = safeUrl(example);
    return Boolean(parsed && isPublicContentExampleUrl(parsed));
  });
}


export function rememberAssignedUsername(state: PlaywrightStepState, valueTemplate: string, value: string) {
  if (valueTemplate.includes("{{uniqueUsername}}") && value.trim()) state.assignedUsername = value.trim();
}


export function wasCaptchaSolvedRecently(state: PlaywrightStepState) {
  return typeof state.captchaSolvedAt === "number" && Date.now() - state.captchaSolvedAt <= 10 * 60_000;
}


export async function analyzeCurrentPostRegistrationAuth(
  page: Page,
  registrationUrl: string | undefined,
  snapshot: RegistrationCheckpointSnapshot,
  job: WorkerJobPayload,
  state: PlaywrightStepState
) {
  const assignedUsername = state.assignedUsername ?? job.registrationIdentity?.username;
  const [cookieNames, assignedUsernameVisible] = await Promise.all([
    readPostRegistrationCookieNames(page),
    assignedUsername
      ? hasVisibleAssignedUsername(page, assignedUsername)
      : Promise.resolve(false)
  ]);
  const auth = analyzePostRegistrationAuth({
    registrationUrl,
    currentUrl: page.url(),
    siteDomain: job.site.domain,
    snapshot,
    cookieNames,
    assignedUsernameVisible
  });
  state.postRegistrationAuth = auth;
  return auth;
}


export function markRegistrationOutcomeSuccess(page: Page, state: PlaywrightStepState, outcome: RegistrationOutcomeEvidence) {
  state.registrationOutcome = outcome;
  state.authenticatedSession = true;
  state.registrationCompleted = true;
  state.registrationCheckpointUrl = page.url();
}


export function isConfirmedRegistrationLogin(snapshot: RegistrationCheckpointSnapshot, currentUrl: string, siteDomain: string) {
  if (
    snapshot.authenticationFailureSignal ||
    snapshot.captchaSelector ||
    snapshot.loginForm ||
    snapshot.registrationForm ||
    isBrowserNetworkErrorUrl(currentUrl) ||
    !isSiteScopedNavigationUrl(currentUrl, siteDomain)
  ) {
    return false;
  }
  if (snapshot.authenticatedSignal || snapshot.accountCreatedSignal) return true;
  return !isLikelyLoginUrl(currentUrl) && !isLikelyEmailConfirmationUrl(currentUrl);
}


export async function inspectRegistrationCheckpoint(page: Page): Promise<RegistrationCheckpointSnapshot> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await inspectRegistrationCheckpointOnce(page);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/execution context was destroyed|navigation|frame was detached/i.test(message)) throw error;
      await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(250).catch(() => undefined);
    }
  }
  throw lastError;
}


export async function solveWoWonderPasswordRecoveryCaptchaIfPresent(
  page: Page,
  provider: CaptchaProvider | undefined,
  job: WorkerJobPayload,
  captchaConfig: CaptchaConfig | undefined,
  deadlineAt: number
) {
  const challenge = await firstVisibleLocator(
    page,
    AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR,
    Math.min(1_000, Math.max(250, deadlineAt - Date.now()))
  );
  if (!challenge) return;
  const discovered = await discoverCaptchaChallenge(page);
  if (!discovered?.kind || !discovered.siteKey) {
    throw new PlaywrightStepError("Password recovery CAPTCHA kind or sitekey was not found", "captcha", false, {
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
      proxy: job.proxy
        ? {
            protocol: job.proxy.protocol,
            host: job.proxy.host,
            port: job.proxy.port,
            username: job.proxy.username,
            password: job.proxy.password
          }
        : undefined,
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 120_000)
    },
    captchaConfig ?? {}
  );
  await injectCaptchaToken(page, discovered.kind, undefined, solved.token);
  await page.waitForTimeout(Math.min(500, Math.max(50, deadlineAt - Date.now())));
}


export async function verifyPreciseRegistrationGeolocation(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "verifyPreciseRegistrationGeolocation" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("Registration geolocation is not on a valid site URL", "manual_review", false, {
      manualReviewCode: "registration_geolocation_scope_invalid"
    });
  }
  if (normalizeHost(current.hostname) !== normalizeHost(job.site.domain) || normalizePathname(current.pathname) !== "/register") {
    throw new PlaywrightStepError("Registration geolocation scope is invalid", "manual_review", false, {
      manualReviewCode: "registration_geolocation_scope_invalid"
    });
  }

  const exactContract = await page.evaluate(() => {
    const form = document.querySelector("form#register");
    const button = document.querySelector("#vev-register-location-btn");
    const status = document.querySelector("#vev-register-location-status");
    const controls = [
      ["register_lat", "register_lat"],
      ["register_lng", "register_lng"],
      ["register_accuracy", "register_accuracy"],
      ["register_location_source", "register_location_source"]
    ];
    return Boolean(
      form instanceof HTMLFormElement &&
      button instanceof HTMLButtonElement && button.type === "button" && form.contains(button) &&
      status instanceof HTMLElement && form.contains(status) &&
      controls.every(([id, name]) => {
        const control = document.getElementById(id);
        return control instanceof HTMLInputElement && control.type === "hidden" && control.name === name && form.contains(control);
      })
    );
  });
  if (!exactContract) {
    throw new PlaywrightStepError("Exact registration geolocation contract was not found", "manual_review", false, {
      manualReviewCode: "registration_geolocation_contract_missing"
    });
  }

  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000);
  const context = page.context();
  await context.setGeolocation({ latitude: 52.52, longitude: 13.405, accuracy: 50 });
  await context.grantPermissions(["geolocation"], { origin: current.origin });
  const button = page.locator("#vev-register-location-btn").first();
  await button.waitFor({ state: "visible", timeout: timeoutMs });
  await button.click({ timeout: timeoutMs });
  await page.waitForFunction(() => {
    const status = document.querySelector("#vev-register-location-status")?.textContent ?? "";
    const lat = (document.querySelector("#register_lat") as HTMLInputElement | null)?.value ?? "";
    const lng = (document.querySelector("#register_lng") as HTMLInputElement | null)?.value ?? "";
    const accuracy = Number((document.querySelector("#register_accuracy") as HTMLInputElement | null)?.value ?? "0");
    const source = (document.querySelector("#register_location_source") as HTMLInputElement | null)?.value ?? "";
    return /verified/i.test(status) && Boolean(lat) && Boolean(lng) && accuracy > 0 && accuracy <= 300 && source === "gps";
  }, undefined, { timeout: timeoutMs });
  const verified = await page.evaluate(() => {
    const lat = Number((document.querySelector("#register_lat") as HTMLInputElement | null)?.value ?? "NaN");
    const lng = Number((document.querySelector("#register_lng") as HTMLInputElement | null)?.value ?? "NaN");
    const accuracy = Number((document.querySelector("#register_accuracy") as HTMLInputElement | null)?.value ?? "NaN");
    const source = (document.querySelector("#register_location_source") as HTMLInputElement | null)?.value ?? "";
    return Number.isFinite(lat) && Number.isFinite(lng) && accuracy > 0 && accuracy <= 300 && source === "gps";
  });
  if (!verified) {
    throw new PlaywrightStepError("Precise registration geolocation was not retained", "validation", false, {
      manualReviewCode: "registration_geolocation_not_retained"
    });
  }
}


export function createNeutralThumbnailPng(seed: string) {
  const width = 640;
  const height = 360;
  const rowSize = width * 3 + 1;
  const raw = Buffer.alloc(rowSize * height);
  const seedValue = [...seed].reduce((sum, character) => (sum + character.charCodeAt(0)) % 29, 0);
  const color = [224 + (seedValue % 12), 229 + (seedValue % 10), 235 + (seedValue % 8)];
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowSize;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x += 1) {
      const pixelOffset = rowOffset + 1 + x * 3;
      raw[pixelOffset] = color[0];
      raw[pixelOffset + 1] = color[1];
      raw[pixelOffset + 2] = color[2];
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}


export function assertPostRegistrationNavigationScope(currentUrl: string, job: WorkerJobPayload, state: PlaywrightStepState) {
  if (!state.registrationCompleted || isSiteScopedNavigationUrl(currentUrl, job.site.domain, job.site.url)) return;
  throw new PlaywrightStepError("Post-registration navigation left the site scope", "manual_review", false, {
    manualReviewCode: "external_post_registration_redirect",
    manualReviewReason:
      "The generated profile/settings URL redirected to another service after registration; runtime placement discovery was stopped before it could inspect the external site.",
    currentUrl,
    expectedSiteDomain: job.site.domain,
    registrationCheckpointUrl: state.registrationCheckpointUrl
  });
}


export function assertScenarioSiteScope(currentUrl: string, siteDomain: string, phase: string, expectedSiteUrl?: string) {
  if (isSiteScopedNavigationUrl(currentUrl, siteDomain, expectedSiteUrl)) return;
  throw new PlaywrightStepError("Scenario navigation left the configured site scope", "manual_review", false, {
    manualReviewCode: "external_scenario_redirect",
    manualReviewReason: "Runtime navigation left the configured site before the scenario could continue or write protected data.",
    currentUrl,
    expectedSiteDomain: siteDomain,
    phase
  });
}


export function assertScenarioNavigationTargetScope(targetUrl: string, job: WorkerJobPayload, phase: string) {
  if (isSiteScopedNavigationUrl(targetUrl, job.site.domain, job.site.url)) return;
  if (isEmailNavigationPhase(phase) && isSameSiteEmailNavigationUrl(targetUrl, job.site.domain, job.site.url)) return;
  let attemptedOrigin = "invalid_url";
  try {
    const parsed = new URL(targetUrl);
    attemptedOrigin = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Do not include the raw template result: it may contain credentials.
  }
  throw new PlaywrightStepError("Scenario navigation target is outside the configured HTTPS site scope", "manual_review", false, {
    manualReviewCode: "unsafe_scenario_navigation_target",
    manualReviewReason: "A resolved navigation target was rejected before any browser request was sent.",
    attemptedOrigin,
    expectedSiteDomain: job.site.domain,
    phase
  });
}


export function buildProfileFallbackUrls(currentUrl: string) {
  try {
    const origin = new URL(currentUrl).origin;
    return [
      ...buildContextualProfileFallbackUrls(currentUrl),
      "/profile",
      "/profile/edit",
      "/profile/settings",
      "/profile/contact",
      "/profile/personal-details",
      "/edit-profile",
      "/settings/profile",
      "/account/profile",
      "/account/edit",
      "/account/settings",
      "/account/account-details",
      "/account/personal-details",
      "/account/contact-details",
      "/account/signature",
      "/account/privacy",
      "/account/preferences",
      "/account",
      "/settings",
      "/settings/edit",
      "/settings/account",
      "/settings/account/profile",
      "/profile/edit",
      "/profile/edit/",
      "/account/profile/edit",
      "/my/profile",
      "/my/profile/edit",
      "/my/settings",
      "/me/profile",
      "/me/settings",
      "/dashboard/profile",
      "/user/profile",
      "/user/edit",
      "/users/edit",
      "/me/edit"
    ].map((path) => new URL(path, origin).toString());
  } catch {
    return [];
  }
}


export function buildPlatformSpecificProfileFallbackUrls(currentUrl: string) {
  try {
    const parsed = new URL(currentUrl);
    const pathname = parsed.pathname.toLowerCase();
    const search = parsed.search.toLowerCase();
    const candidates = new Set<string>();

    if (isWordPressPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/wp-admin/profile.php",
        "/wp-admin/user-edit.php",
        "/wp-admin/index.php",
        "/wp-admin/"
      ]);
    }

    if (isPhpBbPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/ucp.php?i=ucp_profile&mode=profile_info",
        "/ucp.php?i=ucp_profile&mode=signature",
        "/ucp.php?i=ucp_profile&mode=reg_details",
        "/ucp.php?i=profile&mode=profile_info",
        "/ucp.php?i=profile&mode=signature",
        "/ucp.php?i=164",
        "/ucp.php"
      ]);
    }

    if (isMyBbPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/usercp.php?action=profile",
        "/usercp.php?action=editsig",
        "/usercp.php?action=options",
        "/usercp.php",
        "/member.php?action=profile"
      ]);
    }

    if (isVBulletinPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/profile.php?do=editprofile",
        "/profile.php?do=editsignature",
        "/profile.php?do=privacy",
        "/usercp.php",
        "/usercp.php?do=editprofile",
        "/usercp.php?do=editsignature"
      ]);
    }

    if (isSmfPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/index.php?action=profile",
        "/index.php?action=profile;area=forumprofile",
        "/index.php?action=profile;area=account",
        "/index.php?action=profile;area=theme",
        "/index.php?action=profile;sa=forumProfile",
        "/index.php?action=profile;sa=account"
      ]);
    }

    if (isClassicPhpProfilePath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/profile.php?mode=editprofile",
        "/profile.php?mode=profile_info",
        "/profile.php?mode=signature",
        "/profile.php?mode=reg_details"
      ]);
    }

    if (isAspNetProfilePath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/profile.aspx?mode=editprofile",
        "/profile.aspx?do=editprofile",
        "/profile.aspx?action=edit",
        "/account.aspx",
        "/account.aspx?mode=profile",
        "/usercp.aspx",
        "/members/edit",
        "/profile/edit",
        "/account/profile"
      ]);
    }

    if (isCgiForumProfilePath(pathname)) {
      addAppPathCandidates(candidates, parsed, [
        "/cgi-bin/forums/members/editprofile.cgi",
        "/cgi-bin/forums/members/profile.cgi",
        "/cgi-bin/forums/usercp.cgi",
        "/cgi-bin/forums/profile.cgi?mode=editprofile"
      ]);
    }

    if (isXenForoPath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/account/account-details",
        "/account/personal-details",
        "/account/contact-details",
        "/account/signature",
        "/account/preferences",
        "/account/privacy",
        "/account/"
      ]);
    }

    if (isDiscoursePath(pathname, search)) {
      addAppPathCandidates(candidates, parsed, [
        "/my/preferences/profile",
        "/my/preferences/account",
        "/my/preferences/profile/",
        "/my/preferences/account/"
      ]);
    }

    if (pathname.endsWith("/member.php") || pathname.endsWith("/home.php") || search.includes("mod=register") || search.includes("mod=space")) {
      for (const path of [
        "/home.php?mod=spacecp",
        "/home.php?mod=spacecp&ac=profile",
        "/home.php?mod=spacecp&ac=profile&op=base",
        "/home.php?mod=spacecp&ac=profile&op=contact",
        "/home.php?mod=space&do=profile"
      ]) {
        addAppPathCandidates(candidates, parsed, [path]);
      }
    }

    return [...candidates];
  } catch {
    return [];
  }
}


export function resolveProfileDiscoveryExampleUrls(
  step: Extract<PlaywrightScenarioStep, { action: "discoverAndFillProfilePlacement" }>,
  job: WorkerJobPayload
) {
  return uniqueStrings([...stringArray(step.exampleProfileUrls), ...resolveWorkbookExampleUrlsFromJob(job)]);
}


export function ownerSegmentIndexes(segments: string[]) {
  const indexes = new Set<number>();
  if (segments.length === 1 && isRootSlugOwnerSegment(segments[0])) indexes.add(0);
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]?.toLowerCase();
    const next = segments[index + 1]?.toLowerCase();
    if (!next || isStaticProfileSegment(next)) continue;
    if (["profile", "profiles", "user", "users", "member", "members", "u", "author", "artist", "artists", "creator", "creators", "channel", "channels"].includes(segment)) {
      indexes.add(index + 1);
    }
  }
  return [...indexes];
}


export function contentSlugIndexes(segments: string[]) {
  const indexes = new Set<number>();
  if (segments.length === 1 && isLikelyContentSlugSegment(segments[0])) indexes.add(0);
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]?.toLowerCase();
    const next = segments[index + 1];
    if (!next || !isPublicContentExampleSegment(segment ?? "")) continue;
    if (isLikelyContentSlugSegment(next)) indexes.add(index + 1);
  }
  return [...indexes];
}


export function relatedProfileExampleUrls(currentUrl: string, exampleUrls: string[]) {
  const result: string[] = [];
  for (const exampleUrl of exampleUrls) {
    if (isRelatedProfileCandidateUrl(currentUrl, exampleUrl)) result.push(exampleUrl);
  }
  return uniqueStrings(result).slice(0, 10);
}


export function contentSlugCandidates(state: PlaywrightStepState, job: WorkerJobPayload) {
  const rawCandidates = [
    state.placementTitle,
    job.targetLink?.anchor,
    state.description,
    job.targetLink?.description,
    job.project.number
  ];
  const candidates = new Set<string>();
  for (const rawCandidate of rawCandidates) {
    if (typeof rawCandidate !== "string") continue;
    const normalizedCandidate = normalizeProfileSlug(rawCandidate);
    if (normalizedCandidate && normalizedCandidate.length >= 3) candidates.add(normalizedCandidate);
  }
  return [...candidates].slice(0, 5);
}


export function fallbackFillSelector(valueTemplate: string, selector: string): string | undefined {
  if (valueTemplate.includes("{{email}}")) return EMAIL_FILL_FALLBACK_SELECTOR;
  if (valueTemplate.includes("{{sitePassword}}") || valueTemplate.includes("{{emailPassword}}")) {
    return isPasswordConfirmationSelector(selector) ? PASSWORD_CONFIRMATION_FILL_FALLBACK_SELECTOR : PASSWORD_FILL_FALLBACK_SELECTOR;
  }
  if (valueTemplate.includes("{{uniqueUsername}}")) return USERNAME_FILL_FALLBACK_SELECTOR;
  return undefined;
}
