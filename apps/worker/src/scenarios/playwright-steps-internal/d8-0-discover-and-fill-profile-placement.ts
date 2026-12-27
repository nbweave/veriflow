import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import type { CaptchaConfig } from "../../captcha-client";
import { matchesInstructionAvoidList, detectProfileDiscoveryBlocker, chooseProfileDiscoveryBlocker } from "./d1-0-playwright-scenario-step";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import { enqueueCandidateUrls, waitForProfileCandidatePage, isSearchResultUrl, pageContainsValue, profileFieldProbeTimeout, captureHtmlFragment } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, PlacementRecipe, ProfileDiscoveryBlocker } from "./d0-0-authenticated-mapping-captcha-selector";
import { resolveStepTimeout, PlaywrightStepError, fillDirectorySubmissionFieldsBySemanticDom, fillProfileFieldsBySemanticDom, fillProfileLocator, stripVolatileSessionParameters } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { resolveScenarioTemplate, hasRelatedPublicContentExamples, collectProfileCandidateUrls, buildWorkbookExampleSubmissionFallbackUrls, assertCurrentPageSiteScope, assertLocatorFormSubmissionScope, analyzeRegistrationOutcome, markPostRegistrationAuthSuccess, confirmAuthenticatedMappingLogin } from "./d3-0-collect-placement-instruction-candidate-urls";
import { resolveProfileDiscoveryExampleUrls, buildPlatformSpecificProfileFallbackUrls, buildProfileFallbackUrls, assertScenarioNavigationTargetScope, inspectRegistrationCheckpoint, analyzeCurrentPostRegistrationAuth } from "./d2-0-fill-required-registration-text-fields";
import { partitionProfileCandidateUrls, isWorkbookContentSubmissionCandidateUrl, buildContextualProfileFallbackUrls, detectProfileDiscoveryRateLimit, PROFILE_DESCRIPTION_SELECTORS, PROFILE_LINK_SELECTORS, DIRECTORY_TITLE_SELECTORS, isAuthRedirectUrl, isSiteScopedNavigationUrl, preferLoginCheckpointForLoginUrl, normalizeCompletedRegistrationSnapshot } from "./d1-1-detect-profile-discovery-rate-limit";
import { isDirectorySubmissionCandidateUrl, buildDirectorySubmissionFallbackUrls, firstVisibleLocator, PROFILE_SAVE_SELECTORS } from "./d0-1-placement-instruction-description-selectors";
import { buildWorkbookExampleProfileFallbackUrls, attemptExactObservedAssignedCredentialLogin } from "./d5-1-build-workbook-example-profile-fallback-urls";
import { buildOwnedProfileFallbackUrls } from "./d4-0-build-placement-instruction-submit-urls";
import { attemptProfileDiscoveryLogin } from "./d5-0-fill-exact-ossn-registration-birthdate";
import { rememberResolvedPlacementUrl, authenticateWithAssignedCredentials } from "./d7-0-remember-resolved-placement-url";
import { firstVisibleFillableLocator } from "./d1-2-first-visible-enabled-locator";
import { parseExactObservedAuthenticatedLoginContract } from "./d2-1-parse-exact-observed-authenticated-login-contrac";

export async function discoverAndFillProfilePlacement(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "discoverAndFillProfilePlacement" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits,
  discoveryRecipe: PlacementRecipe = {}
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000);
  const deadlineAt = Date.now() + timeoutMs;
  const descriptionValue = resolveScenarioTemplate(step.descriptionValue ?? "{{description}}", job, state) ?? "";
  const plainUrl = resolveScenarioTemplate(step.linkValue ?? "{{plainUrl}}", job, state) ?? "";
  const linkHtml = resolveScenarioTemplate("{{linkHtml}}", job, state) ?? plainUrl;
  const titleValue = (state.placementTitle || job.targetLink?.anchor || job.site.domain).trim();
  const workbookExampleUrls = resolveProfileDiscoveryExampleUrls(step, job);
  const preferWorkbookContentPlacement = hasRelatedPublicContentExamples(page.url(), workbookExampleUrls);

  const attemptedUrls: string[] = [];
  const queuedUrls: string[] = [];
  const seenUrls = new Set<string>();
  let observedBlocker: ProfileDiscoveryBlocker | null = null;
  let loginAttempted = false;
  const initialLinkedUrls = await collectProfileCandidateUrls(page, { includeFallbacks: false });
  const initialLinkedUrlGroups = partitionProfileCandidateUrls(initialLinkedUrls);
  const initialLinkedContentUrls = preferWorkbookContentPlacement
    ? initialLinkedUrlGroups.highIntent.filter(isWorkbookContentSubmissionCandidateUrl)
    : [];
  const initialLinkedProfileHighIntentUrls = preferWorkbookContentPlacement
    ? initialLinkedUrlGroups.highIntent.filter((url) => !isDirectorySubmissionCandidateUrl(url))
    : initialLinkedUrlGroups.highIntent;
  const workbookSubmissionFallbackUrls = buildWorkbookExampleSubmissionFallbackUrls(page.url(), workbookExampleUrls);
  enqueueCandidateUrls(queuedUrls, seenUrls, [
    ...initialLinkedContentUrls,
    ...(preferWorkbookContentPlacement ? workbookSubmissionFallbackUrls : []),
    ...initialLinkedProfileHighIntentUrls,
    ...buildWorkbookExampleProfileFallbackUrls(page.url(), workbookExampleUrls, state, job),
    ...buildOwnedProfileFallbackUrls(page.url(), state, job),
    page.url(),
    ...buildContextualProfileFallbackUrls(page.url()),
    ...buildPlatformSpecificProfileFallbackUrls(page.url()),
    ...(preferWorkbookContentPlacement ? [] : workbookSubmissionFallbackUrls),
    ...initialLinkedUrlGroups.lowIntent,
    ...buildDirectorySubmissionFallbackUrls(page.url()),
    ...buildProfileFallbackUrls(page.url())
  ]);

  let attempts = 0;
  const maxAttempts = 64;
  while (queuedUrls.length > 0 && attempts < maxAttempts) {
    attempts += 1;
    if (Date.now() >= deadlineAt) break;
    const candidateUrl = queuedUrls.shift()!;
    if (matchesInstructionAvoidList(candidateUrl, discoveryRecipe)) continue;
    attemptedUrls.push(candidateUrl);
    if (candidateUrl !== page.url()) {
      assertScenarioNavigationTargetScope(candidateUrl, job, "before_profile_discovery_navigation");
      await page.goto(candidateUrl, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(deadlineAt - Date.now(), 15_000) }).catch(() => undefined);
      assertCurrentPageSiteScope(page, job, "after_profile_discovery_navigation");
    }
    await waitForProfileCandidatePage(page, deadlineAt);
    const rateLimitBlocker = await detectProfileDiscoveryRateLimit(page);
    if (rateLimitBlocker) {
      throw new PlaywrightStepError("Profile discovery hit a rate limit", "rate_limited", true, {
        manualReviewCode: "profile_rate_limited",
        manualReviewReason: "MVP4 runtime discovery reached an HTTP 429 or rate-limit page while looking for profile fields",
        currentUrl: page.url(),
        profileBlockerUrl: rateLimitBlocker.url,
        candidateUrls: attemptedUrls,
        ...(rateLimitBlocker.htmlFragment ? { htmlFragment: rateLimitBlocker.htmlFragment } : {})
      });
    }
    const detectedBlocker = await detectProfileDiscoveryBlocker(page);
    if (detectedBlocker?.manualReviewCode === "profile_auth_required" && !loginAttempted) {
      loginAttempted = true;
      const submitted = await attemptProfileDiscoveryLogin(page, job, candidateUrl, deadlineAt, state);
      if (submitted) {
        observedBlocker = await detectProfileDiscoveryBlocker(page);
      } else {
        observedBlocker = chooseProfileDiscoveryBlocker(observedBlocker, detectedBlocker);
      }
    } else {
      observedBlocker = chooseProfileDiscoveryBlocker(observedBlocker, detectedBlocker);
    }
    if (isSearchResultUrl(page.url())) continue;
    if (plainUrl && (await pageContainsValue(page, plainUrl))) {
      await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
      return;
    }
    const description = await firstVisibleFillableLocator(page, PROFILE_DESCRIPTION_SELECTORS, profileFieldProbeTimeout(deadlineAt));
    if (Date.now() >= deadlineAt) break;
    const link = await firstVisibleFillableLocator(page, PROFILE_LINK_SELECTORS, profileFieldProbeTimeout(deadlineAt));
    const directoryTitle = isDirectorySubmissionCandidateUrl(page.url())
      ? await firstVisibleFillableLocator(page, DIRECTORY_TITLE_SELECTORS, profileFieldProbeTimeout(deadlineAt))
      : null;
    if (!description && !link) {
      const directoryFill = isDirectorySubmissionCandidateUrl(page.url())
        ? await fillDirectorySubmissionFieldsBySemanticDom(page, {
            titleValue,
            descriptionValue,
            plainUrl,
            linkHtml
          })
        : { titleFilled: false, descriptionFilled: false, linkFilled: false };
      if (directoryFill.linkFilled && (directoryFill.descriptionFilled || directoryFill.titleFilled)) {
        const save = await firstVisibleLocator(page, PROFILE_SAVE_SELECTORS, 1000);
        if (save) {
          await assertLocatorFormSubmissionScope(save, job, "before_profile_save_click");
          await save.click().catch(() => undefined);
        }
        await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
        return;
      }

      const domFill = await fillProfileFieldsBySemanticDom(page, {
        descriptionValue,
        plainUrl,
        linkHtml
      });
      if (domFill.descriptionFilled || domFill.linkFilled) {
        const save = await firstVisibleLocator(page, PROFILE_SAVE_SELECTORS, 1000);
        if (save) {
          await assertLocatorFormSubmissionScope(save, job, "before_profile_save_click");
          await save.click().catch(() => undefined);
          await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
          return;
        }
        if (!domFill.lowConfidenceFallback) {
          await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
          return;
        }
      }

      const linkedUrls = await collectProfileCandidateUrls(page, { includeFallbacks: false });
      const linkedUrlGroups = partitionProfileCandidateUrls(linkedUrls);
      const linkedHighIntentUrls = preferWorkbookContentPlacement
        ? [
            ...linkedUrlGroups.highIntent.filter(isWorkbookContentSubmissionCandidateUrl),
            ...linkedUrlGroups.highIntent.filter((url) => !isWorkbookContentSubmissionCandidateUrl(url))
          ]
        : linkedUrlGroups.highIntent;
      enqueueCandidateUrls(queuedUrls, seenUrls, linkedHighIntentUrls, "front");
      enqueueCandidateUrls(queuedUrls, seenUrls, [
        ...buildContextualProfileFallbackUrls(page.url()),
        ...buildPlatformSpecificProfileFallbackUrls(page.url()),
        ...buildWorkbookExampleProfileFallbackUrls(page.url(), workbookExampleUrls, state, job),
        ...buildWorkbookExampleSubmissionFallbackUrls(page.url(), workbookExampleUrls),
        ...buildOwnedProfileFallbackUrls(page.url(), state, job),
        ...linkedUrlGroups.lowIntent,
        ...buildDirectorySubmissionFallbackUrls(page.url()),
        ...buildProfileFallbackUrls(page.url())
      ]);
      continue;
    }

    if (directoryTitle) {
      await fillProfileLocator(directoryTitle, titleValue);
    }
    if (description) {
      await fillProfileLocator(description, link ? descriptionValue : `${descriptionValue}\n\n${plainUrl}`, link ? undefined : `${descriptionValue}<br>${linkHtml}`);
    }
    if (link) {
      await fillProfileLocator(link, plainUrl, linkHtml);
    }
    const save = await firstVisibleLocator(page, PROFILE_SAVE_SELECTORS, 1000);
    if (save) {
      await assertLocatorFormSubmissionScope(save, job, "before_profile_save_click");
      await save.click().catch(() => undefined);
    }
    await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
    return;
  }

  const manualReviewCode =
    observedBlocker?.manualReviewCode === "registration_closed"
      ? "registration_closed"
      : isAuthRedirectUrl(page.url(), job.site.domain)
        ? "auth_redirect"
        : (observedBlocker?.manualReviewCode ?? "no_profile_fields");
  const htmlFragment = observedBlocker?.htmlFragment ?? (await captureHtmlFragment(page));
  throw new PlaywrightStepError("Could not discover profile placement fields after registration", "manual_review", false, {
    manualReviewCode,
    manualReviewReason:
      manualReviewCode === "auth_redirect"
        ? "MVP4 runtime discovery reached an external authentication or OAuth redirect instead of a profile page"
        : observedBlocker?.manualReviewReason ??
          "MVP4 runtime discovery did not find profile bio/website fields",
    currentUrl: page.url(),
    ...(observedBlocker ? { profileBlockerUrl: observedBlocker.url } : {}),
    candidateUrls: attemptedUrls,
    discoveryAttemptLimit: maxAttempts,
    loginAttempted,
    ...(htmlFragment ? { htmlFragment } : {})
  });
}


/**
 * A changed URL after signup is not proof that the account can be used later.
 * Clear the browser cookies and establish a new session with the same assigned
 * credentials before accepting a registration-only probe as successful.
 */
export async function verifyFreshAuthenticatedSession(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "verifyFreshAuthenticatedSession" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits,
  captchaConfig?: CaptchaConfig
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000);
  const deadlineAt = Date.now() + timeoutMs;
  const checkpointUrl = stripVolatileSessionParameters(
    resolveScenarioTemplate(step.startUrl, job, state) ?? state.registrationCheckpointUrl ?? page.url()
  );
  if (!isSiteScopedNavigationUrl(checkpointUrl, job.site.domain, job.site.url)) {
    throw new PlaywrightStepError("Fresh registration verification left the site scope", "manual_review", false, {
      manualReviewReason: "The registration checkpoint URL is outside the site domain"
    });
  }

  const currentCheckpoint = preferLoginCheckpointForLoginUrl(
    normalizeCompletedRegistrationSnapshot(await inspectRegistrationCheckpoint(page), page.url()),
    page.url()
  );
  const currentPostRegistrationAuth = await analyzeCurrentPostRegistrationAuth(
    page,
    state.registrationUrl,
    currentCheckpoint,
    job,
    state
  );
  if (currentPostRegistrationAuth.outcome === "authenticated_session_confirmed") {
    const currentOutcome = await analyzeRegistrationOutcome(page, state.registrationUrl ?? checkpointUrl, currentCheckpoint, state);
    markPostRegistrationAuthSuccess(page, state, currentOutcome, currentPostRegistrationAuth);
    return;
  }

  await page.context().clearCookies();
  state.authenticatedSession = false;
  assertScenarioNavigationTargetScope(checkpointUrl, job, "before_fresh_session_navigation");
  await page.goto(checkpointUrl, {
    waitUntil: "domcontentloaded",
    timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000)
  });
  assertCurrentPageSiteScope(page, job, "after_fresh_session_navigation");
  await waitForProfileCandidatePage(page, deadlineAt);
  if (step.authenticatedLoginContract !== undefined) {
    const contract = parseExactObservedAuthenticatedLoginContract(step.authenticatedLoginContract);
    if (!contract) {
      throw new PlaywrightStepError("Persisted authenticated login contract is invalid", "manual_review", false, {
        manualReviewCode: "invalid_authenticated_login_contract",
        manualReviewReason: "The generic fresh-login resume supplied an invalid observed login contract, so no credential discovery or submission was attempted"
      });
    }
    await attemptExactObservedAssignedCredentialLogin(page, job, state, contract, deadlineAt);
    await confirmAuthenticatedMappingLogin(page, job, state, deadlineAt);
  } else {
    await authenticateWithAssignedCredentials(
      page,
      {
        action: "authenticateWithAssignedCredentials",
        timeoutMs,
        allowLoginCaptcha: step.allowLoginCaptcha,
        captchaProvider: step.captchaProvider
      },
      job,
      state,
      { remainingMs: Math.max(250, deadlineAt - Date.now()) },
      captchaConfig
    );
  }
  // The fresh-login step is the strongest registration proof: cookies were
  // cleared and the assigned credentials established a new same-site
  // authenticated session.  Mark the checkpoint complete here so generic
  // registration probes do not depend on a platform-specific adapter name.
  state.registrationCompleted = true;
  state.registrationCheckpointUrl = page.url();
}
