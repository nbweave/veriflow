import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import { buildSelectorList } from "./d1-0-playwright-scenario-step";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import { enqueueCandidateUrls, waitForProfileCandidatePage, isSearchResultUrl, pageContainsValue, captureHtmlFragment } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { resolveStepTimeout, PlaywrightStepError } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { resolveScenarioTemplate, collectPlacementInstructionCandidateUrls, assertCurrentPageSiteScope, assertLocatorFormSubmissionScope } from "./d3-0-collect-placement-instruction-candidate-urls";
import { resolvePlacementRecipe, isContentPlacementRecipe, rankPlacementInstructionUrls, isAllowedPlacementInstructionUrl, assertScenarioNavigationTargetScope, isInstructionPlacementVerified, clearUnverifiedPlacementState, fillPlacementInstructionFields } from "./d2-0-fill-required-registration-text-fields";
import { uniqueStrings, stringArray, PROFILE_SAVE_SELECTORS, PLACEMENT_INSTRUCTION_SUBMIT_SELECTORS, firstVisibleLocator } from "./d0-1-placement-instruction-description-selectors";
import { resolveWorkbookExampleUrlsFromJob } from "./d1-1-detect-profile-discovery-rate-limit";
import { buildPlacementInstructionSubmitUrls, dismissCommonOverlays } from "./d4-0-build-placement-instruction-submit-urls";
import { rememberResolvedPlacementUrl } from "./d7-0-remember-resolved-placement-url";
import { discoverAndFillProfilePlacement } from "./d8-0-discover-and-fill-profile-placement";

export async function followPlacementInstructions(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "followPlacementInstructions" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 45_000);
  const deadlineAt = Date.now() + timeoutMs;
  const originalUrl = page.url();
  const titleValue = resolveScenarioTemplate(step.titleValue ?? "{{anchor}}", job, state) ?? state.placementTitle ?? job.targetLink?.anchor ?? job.site.domain;
  const descriptionValue = resolveScenarioTemplate(step.descriptionValue ?? "{{description}}", job, state) ?? "";
  const plainUrl = resolveScenarioTemplate(step.linkValue ?? "{{plainUrl}}", job, state) ?? "";
  const linkHtml = resolveScenarioTemplate("{{linkHtml}}", job, state) ?? plainUrl;
  const recipe = resolvePlacementRecipe(step.recipe, job);
  const publicUrlExamples = uniqueStrings([
    ...stringArray(step.publicUrlExamples),
    ...stringArray(recipe.publicUrlExamples),
    ...resolveWorkbookExampleUrlsFromJob(job)
  ]);
  const contentRecipe = isContentPlacementRecipe(recipe, publicUrlExamples);
  const strictRecipeRoutes = step.strictRecipeSelectors === true;
  const fallbackBudgetMs = !contentRecipe && step.fallbackToProfileDiscovery !== false
    ? Math.max(250, Math.min(20_000, Math.floor(timeoutMs * 0.45)))
    : 0;
  const instructionDeadlineAt = deadlineAt - fallbackBudgetMs;
  const attemptedUrls: string[] = [];
  const queuedUrls: string[] = [];
  const seenUrls = new Set<string>();

  if (!strictRecipeRoutes) {
    enqueueCandidateUrls(
      queuedUrls,
      seenUrls,
      rankPlacementInstructionUrls(await collectPlacementInstructionCandidateUrls(page, recipe, publicUrlExamples, contentRecipe), publicUrlExamples, contentRecipe)
    );
  }
  enqueueCandidateUrls(
    queuedUrls,
    seenUrls,
    buildPlacementInstructionSubmitUrls(originalUrl, recipe, publicUrlExamples, job, state, strictRecipeRoutes)
  );

  let attempts = 0;
  const maxAttempts = 48;
  while (queuedUrls.length > 0 && attempts < maxAttempts && Date.now() < instructionDeadlineAt) {
    attempts += 1;
    const candidateUrl = queuedUrls.shift()!;
    if (!isAllowedPlacementInstructionUrl(candidateUrl, recipe, contentRecipe)) continue;
    attemptedUrls.push(candidateUrl);

    if (candidateUrl !== page.url()) {
      assertScenarioNavigationTargetScope(candidateUrl, job, "before_follow_placement_navigation");
      await page.goto(candidateUrl, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(instructionDeadlineAt - Date.now(), 15_000) }).catch(() => undefined);
      assertCurrentPageSiteScope(page, job, "after_follow_placement_navigation");
    }
    await waitForProfileCandidatePage(page, instructionDeadlineAt);
    await dismissCommonOverlays(page, job);
    if (isSearchResultUrl(page.url())) continue;

    if (plainUrl && (await pageContainsValue(page, plainUrl))) {
      await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
      if (await isInstructionPlacementVerified(page, plainUrl, state, recipe, publicUrlExamples)) return;
      clearUnverifiedPlacementState(state);
    }

    const filled = await fillPlacementInstructionFields(page, recipe, {
      titleValue,
      descriptionValue,
      plainUrl,
      linkHtml,
      deadlineAt: instructionDeadlineAt,
      strictRecipeSelectors: step.strictRecipeSelectors === true
    });
    if (filled.linkFilled && (filled.descriptionFilled || filled.titleFilled)) {
      const submitSelector = step.strictRecipeSelectors === true
        ? buildSelectorList(recipe.submitSelectors)
        : buildSelectorList(recipe.submitSelectors, PROFILE_SAVE_SELECTORS, PLACEMENT_INSTRUCTION_SUBMIT_SELECTORS);
      const submit = await firstVisibleLocator(page, submitSelector, 1000);
      if (submit) {
        await assertLocatorFormSubmissionScope(submit, job, "before_placement_submit_click");
        await submit.click().catch(() => undefined);
      }
      await page.waitForTimeout(Math.min(3000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
      await rememberResolvedPlacementUrl(page, plainUrl, state, job, deadlineAt);
      if (await isInstructionPlacementVerified(page, plainUrl, state, recipe, publicUrlExamples)) return;
      clearUnverifiedPlacementState(state);
    }

    if (!strictRecipeRoutes) {
      const linkedUrls = await collectPlacementInstructionCandidateUrls(page, recipe, publicUrlExamples, contentRecipe);
      enqueueCandidateUrls(queuedUrls, seenUrls, rankPlacementInstructionUrls(linkedUrls, publicUrlExamples, contentRecipe));
    }
  }

  if (!contentRecipe && step.fallbackToProfileDiscovery !== false) {
    if (page.url() !== originalUrl && Date.now() < deadlineAt) {
      assertScenarioNavigationTargetScope(originalUrl, job, "before_placement_fallback_navigation");
      await page.goto(originalUrl, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(deadlineAt - Date.now(), 5000) }).catch(() => undefined);
      assertCurrentPageSiteScope(page, job, "after_placement_fallback_navigation");
    }
    await discoverAndFillProfilePlacement(
      page,
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: step.descriptionValue,
        linkValue: step.linkValue,
        timeoutMs: Math.max(250, deadlineAt - Date.now()),
        exampleProfileUrls: publicUrlExamples
      },
      job,
      state,
      { remainingMs: Math.max(250, deadlineAt - Date.now()) },
      recipe
    );
    return;
  }

  const htmlFragment = await captureHtmlFragment(page);
  throw new PlaywrightStepError("Could not follow placement instructions", "manual_review", false, {
    manualReviewCode: "placement_instructions_unresolved",
    manualReviewReason: "Instruction-driven placement did not find fillable placement fields or a public URL containing the target link",
    currentUrl: page.url(),
    candidateUrls: attemptedUrls,
    placementRecipe: recipe,
    ...(htmlFragment ? { htmlFragment } : {})
  });
}
