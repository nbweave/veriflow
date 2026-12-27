import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import { type CaptchaConfig, solveTurnstile, solveCaptcha } from "../../captcha-client";
import { resolvePlaywrightLocator, describePlaywrightLocator } from "../semantic-locator";
import { join } from "node:path";
import { detectExtendedCaptchaChallenge, ExtendedCaptchaDetectionError } from "../captcha-detection";
import { buildExtendedCaptchaSolveInput, ExtendedCaptchaBridgeError } from "../captcha-runtime-bridge";
import { isExtendedCaptchaSolveResult, applyExtendedCaptchaSolution, ExtendedCaptchaApplicationError } from "../captcha-application";
import { waitForVerificationCode, waitForMagicLink } from "../../email-client";
import { discoverCaptchaChallenge, injectTurnstileToken } from "./d1-0-playwright-scenario-step";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import { SAME_SITE_PREWRITE_ACTIONS, constrainRegistrationFillValue, pageContainsValue, valueContainsEquivalent, serializeCaptchaCookies, injectCaptchaToken, NAVIGATION_CAPABLE_ACTIONS } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { assertCurrentPageSiteScope, resolveScenarioTemplate, assertLocatorFormSubmissionScope, discoverAuthenticatedProfileEditor, uploadNeutralReadBlogThumbnail, uploadNeutralRegistrationImage } from "./d3-0-collect-placement-instruction-candidate-urls";
import { assertScenarioNavigationTargetScope, assertPostRegistrationNavigationScope, rememberAssignedUsername, fallbackFillSelector, fillRequiredRegistrationTextFields, verifyPreciseRegistrationGeolocation } from "./d2-0-fill-required-registration-text-fields";
import { resolveStepTimeout, PlaywrightStepError, waitForSelectorState, sanitizeArtifactName, classifyEmailFailureStatus } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { dismissCommonOverlays, verifyAuthenticatedMappingSession, openCareerPortalAOwnedCompany, fillTinyMceEditor, fillMappedReadBlogTags } from "./d4-0-build-placement-instruction-submit-urls";
import { firstVisibleLocator } from "./d0-1-placement-instruction-description-selectors";
import { requireFillLocator, checkLocator, acceptDleRegistrationRulesIfPresent, submitDleRegistration, submitDleProfile } from "./d5-1-build-workbook-example-profile-fallback-urls";
import { firstVisibleFillableLocatorInRegistrationForm, firstVisibleFillableLocator, requireVisibleLocator, capturePostRegistrationEvidence } from "./d1-2-first-visible-enabled-locator";
import { fillExactOssnRegistrationBirthdate, completeMybbRegistrationAgreement, answerMybbSimpleSecurityQuestion, submitWoWonderFeedPost } from "./d5-0-fill-exact-ossn-registration-birthdate";
import { clickLocator, clickIfVisibleLocator, runRegistrationCheckpoint, openDleProfileEdit } from "./d6-0-resolve-public-placement-url-from-page";
import { verifyFreshAuthenticatedSession, discoverAndFillProfilePlacement } from "./d8-0-discover-and-fill-profile-placement";
import { authenticateWithAssignedCredentials, completeWoWonderEmailActivation, completeWoWonderPasswordRecovery } from "./d7-0-remember-resolved-placement-url";
import { openAuthenticatedNavigation } from "./d2-1-parse-exact-observed-authenticated-login-contrac";
import { openPhpBb2PublicProfileByUsername } from "./d4-1-open-php-bb2-public-profile-by-username";
import { exactJobSiteOrigin } from "./d1-1-detect-profile-discovery-rate-limit";
import { followPlacementInstructions } from "./d9-0-follow-placement-instructions";

export async function runPlaywrightStep(
  page: Page,
  artifactDir: string,
  step: PlaywrightScenarioStep,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits = {},
  captchaConfig?: CaptchaConfig
) {
  if (SAME_SITE_PREWRITE_ACTIONS.has(step.action)) {
    assertCurrentPageSiteScope(page, job, `before_${step.action}`);
  }
  switch (step.action) {
    case "goto": {
      const targetUrl = resolveScenarioTemplate(step.url, job, state) ?? "";
      assertScenarioNavigationTargetScope(targetUrl, job, "before_goto");
      await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: resolveStepTimeout(limits.remainingMs, 30_000)
      });
      if (state.registrationCompleted) assertPostRegistrationNavigationScope(page.url(), job, state);
      break;
    }
    case "gotoIfSelectorMissing": {
      await dismissCommonOverlays(page, job);
      const visible = await firstVisibleLocator(page, step.selector, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 1_000));
      if (!visible) {
        const targetUrl = resolveScenarioTemplate(step.url, job, state) ?? "";
        assertScenarioNavigationTargetScope(targetUrl, job, "before_gotoIfSelectorMissing");
        await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: resolveStepTimeout(limits.remainingMs, 30_000)
        });
        if (state.registrationCompleted) assertPostRegistrationNavigationScope(page.url(), job, state);
      }
      break;
    }
    case "fill": {
      const locator = await requireFillLocator(page, step.selector, step.value, limits, job);
      if (/\{\{(?:email|sitePassword|emailPassword)\}\}/.test(step.value)) {
        await assertLocatorFormSubmissionScope(locator, job, "before_credential_fill");
      }
      const value = resolveScenarioTemplate(step.value, job, state) ?? "";
      const constrained = await constrainRegistrationFillValue(locator, step.value, value);
      rememberAssignedUsername(state, step.value, constrained);
      await locator.fill(constrained);
      break;
    }
    case "fillIfVisible": {
      await dismissCommonOverlays(page, job);
      const stringSelector = typeof step.selector === "string" ? step.selector : undefined;
      const fallbackSelector = stringSelector ? fallbackFillSelector(step.value, stringSelector) : undefined;
      const locator =
        (fallbackSelector && stringSelector ? await firstVisibleFillableLocatorInRegistrationForm(page, stringSelector) : null) ??
        (fallbackSelector ? await firstVisibleFillableLocatorInRegistrationForm(page, fallbackSelector) : null) ??
        (await firstVisibleFillableLocator(page, step.selector, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000))) ??
        (fallbackSelector
          ? await firstVisibleFillableLocator(page, fallbackSelector, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000))
          : null);
      if (locator) {
        if (/\{\{(?:email|sitePassword|emailPassword)\}\}/.test(step.value)) {
          await assertLocatorFormSubmissionScope(locator, job, "before_credential_fill");
        }
        const value = resolveScenarioTemplate(step.value, job, state) ?? "";
        const constrained = await constrainRegistrationFillValue(locator, step.value, value);
        rememberAssignedUsername(state, step.value, constrained);
        await locator.fill(constrained);
      }
      break;
    }
    case "fillIfEmpty": {
      const locator = await requireFillLocator(
        page,
        step.selector,
        step.value,
        { remainingMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000) },
        job
      );
      if ((await locator.inputValue()).trim() === "") {
        if (/\{\{(?:email|sitePassword|emailPassword)\}\}/.test(step.value)) {
          await assertLocatorFormSubmissionScope(locator, job, "before_credential_fill");
        }
        const value = resolveScenarioTemplate(step.value, job, state) ?? "";
        const constrained = await constrainRegistrationFillValue(locator, step.value, value);
        rememberAssignedUsername(state, step.value, constrained);
        await locator.fill(constrained);
      }
      break;
    }
    case "fillRequiredTextFields": {
      const value = resolveScenarioTemplate(step.value, job, state) ?? "";
      await fillRequiredRegistrationTextFields(page, step.selector, value, step.maxFields ?? 5, limits, job, state, step.timeoutMs);
      break;
    }
    case "fillOssnRegistrationBirthdate":
      await fillExactOssnRegistrationBirthdate(page, step.value, job);
      break;
    case "completeMybbRegistrationAgreement":
      await completeMybbRegistrationAgreement(page, step, job, limits);
      break;
    case "answerMybbSimpleSecurityQuestion":
      await answerMybbSimpleSecurityQuestion(page, step, job, limits);
      break;
    case "setContent":
      await (await requireVisibleLocator(page, step.selector, limits, "setContent")).evaluate((element, value) => {
        element.textContent = value;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      }, resolveScenarioTemplate(step.value, job, state) ?? "");
      break;
    case "setHtml":
      await (await requireVisibleLocator(page, step.selector, limits, "setHtml")).evaluate((element, value) => {
        element.innerHTML = value;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: value }));
      }, resolveScenarioTemplate(step.value, job, state) ?? "");
      break;
    case "click":
      await clickLocator(page, step.selector, limits, job, state, step.singleAttempt === true);
      break;
    case "submitForm": {
      const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 20_000);
      const deadlineAt = Date.now() + timeoutMs;
      const initialUrl = page.url();
      const form = await requireVisibleLocator(page, step.selector, { remainingMs: timeoutMs }, "submitForm");
      await assertLocatorFormSubmissionScope(form, job, "before_submitForm");
      await form.evaluate((element) => {
        if (!(element instanceof HTMLFormElement)) throw new Error("Target is not an HTML form");
        HTMLFormElement.prototype.submit.call(element);
      });
      await page.waitForURL((url) => url.toString() !== initialUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.max(250, deadlineAt - Date.now())
      });
      break;
    }
    case "clickIfVisible":
      await clickIfVisibleLocator(page, step.selector, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000), job);
      break;
    case "press": {
      const locator = await requireVisibleLocator(page, step.selector, limits, "press");
      await assertLocatorFormSubmissionScope(locator, job, "before_press");
      await locator.press(step.key);
      break;
    }
    case "check":
      await checkLocator(page, step.selector, step.checked ?? true, limits, job);
      break;
    case "checkIfVisible": {
      await dismissCommonOverlays(page, job);
      const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000);
      const locator = await firstVisibleLocator(page, step.selector, timeoutMs);
      if (locator) await checkLocator(page, step.selector, step.checked ?? true, { remainingMs: timeoutMs }, job);
      break;
    }
    case "selectOption": {
      const locator = await requireVisibleLocator(page, step.selector, limits, "selectOption");
      if (step.label !== undefined) {
        await locator.selectOption({ label: resolveScenarioTemplate(step.label, job, state) ?? "" });
      } else {
        await locator.selectOption(resolveScenarioTemplate(step.value, job, state) ?? "");
      }
      break;
    }
    case "selectOptionIfVisible": {
      const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 2_000);
      const locator = await firstVisibleLocator(page, step.selector, timeoutMs);
      if (!locator) break;
      const selectedValue = await locator
        .evaluate((element, preferredValues) => {
          if (!(element instanceof HTMLSelectElement)) return "";
          const options = Array.from(element.options).filter((option) => !option.disabled && option.value.trim().length > 0);
          const preferred = preferredValues
            .map((value) => value.toLowerCase())
            .map((value) => options.find((option) => option.value.toLowerCase() === value))
            .find(Boolean);
          // A supplied preference list is a semantic allow-list. Falling back
          // to the first option can falsely classify a user as Alumni, Staff,
          // Student, etc. Only an explicitly preference-free exact adapter may
          // request the first enabled non-empty option.
          return preferred?.value ?? (preferredValues.length === 0 ? options[0]?.value ?? "" : "");
        }, step.preferredValues ?? [])
        .catch(() => "");
      if (selectedValue) await locator.selectOption({ value: selectedValue }, { timeout: timeoutMs });
      break;
    }
    case "waitForSelector":
      // Consent managers can keep an otherwise exact form attached but hidden.
      // Dismiss only the existing guarded overlay allow-list before waiting;
      // this runs before registration fields are populated or submitted.
      await dismissCommonOverlays(page, job);
      await resolvePlaywrightLocator(page, step.selector).waitFor({
        state: waitForSelectorState(step.selector),
        timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 15_000)
      });
      break;
    case "waitForURL":
      await page.waitForURL((url) => url.toString().includes(resolveScenarioTemplate(step.value, job, state) ?? ""), {
        timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 15_000)
      });
      break;
    case "waitForTimeout":
      await page.waitForTimeout(resolveStepTimeout(limits.remainingMs, Math.min(step.timeoutMs, 30_000)));
      break;
    case "screenshot":
      await page.screenshot({ path: join(artifactDir, `${sanitizeArtifactName(step.name ?? "step")}.png`), fullPage: true });
      break;
    case "assertUrlContains":
      if (!page.url().includes(resolveScenarioTemplate(step.value, job, state) ?? "")) {
        throw new Error(`Expected current URL to contain ${step.value}, got ${page.url()}`);
      }
      break;
    case "assertTextContains": {
      const expected = resolveScenarioTemplate(step.value, job, state) ?? "";
      const locator = resolvePlaywrightLocator(page, step.selector).filter({ hasText: expected });
      await locator.waitFor({ state: "visible", timeout: resolveStepTimeout(limits.remainingMs, 15_000) });
      break;
    }
    case "assertPageContains": {
      const expected = resolveScenarioTemplate(step.value, job, state) ?? "";
      if (!(await pageContainsValue(page, expected))) {
        throw new Error(`Expected page content to contain ${expected}`);
      }
      break;
    }
    case "assertAttributeContains": {
      const expected = resolveScenarioTemplate(step.value, job, state) ?? "";
      const locator = resolvePlaywrightLocator(page, step.selector);
      await locator.waitFor({ state: "visible", timeout: resolveStepTimeout(limits.remainingMs, 15_000) });
      const actual = (await locator.getAttribute(step.attribute)) ?? "";
      if (!actual.includes(expected)) {
        throw new Error(`Expected ${describePlaywrightLocator(step.selector)} attribute ${step.attribute} to contain ${expected}`);
      }
      break;
    }
    case "assertAttachedAttributeContains": {
      const expected = resolveScenarioTemplate(step.value, job, state) ?? "";
      const locator = resolvePlaywrightLocator(page, step.selector);
      await locator.waitFor({ state: "attached", timeout: resolveStepTimeout(limits.remainingMs, 15_000) });
      const actual = (await locator.getAttribute(step.attribute)) ?? "";
      if (!actual.includes(expected)) {
        throw new Error(`Expected ${describePlaywrightLocator(step.selector)} attribute ${step.attribute} to contain ${expected}`);
      }
      break;
    }
    case "assertFieldValueContains": {
      const expected = resolveScenarioTemplate(step.value, job, state) ?? "";
      const locator = await requireVisibleLocator(page, step.selector, limits, "assertFieldValueContains");
      const actual = await locator.evaluate((element) => {
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
          return element.value;
        }
        return element.textContent ?? "";
      });
      if (!valueContainsEquivalent(actual, expected)) {
        throw new PlaywrightStepError(
          `Expected ${describePlaywrightLocator(step.selector)} value to contain persisted placement value`,
          "validation",
          false,
          {
            manualReviewCode: "placement_persistence_missing",
            fieldSelector: describePlaywrightLocator(step.selector),
            surfaceType: step.surfaceType ?? null,
            expectedValuePresent: Boolean(expected)
          }
        );
      }
      state.placementPersistenceStatus = "persisted";
      state.placementPersistenceEvidence = {
        method: "authenticated_reload_field_value",
        authenticatedPersisted: true,
        fieldSelector: describePlaywrightLocator(step.selector),
        surfaceType: step.surfaceType ?? null,
        expectedValueLength: expected.length,
        actualValueLength: actual.length,
        checkedAt: new Date().toISOString()
      };
      break;
    }
    case "manualReview":
      throw new PlaywrightStepError(resolveScenarioTemplate(step.message, job, state) ?? step.message, step.errorType ?? "manual_review", false, {
        manualReviewReason: resolveScenarioTemplate(step.message, job, state) ?? step.message
      });
    case "manualReviewIfSelector": {
      const visible = await firstVisibleLocator(page, step.selector, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 1_000));
      if (visible) {
        const matchedElement = await visible.evaluate((element) => {
          const html = element as HTMLElement;
          const style = window.getComputedStyle(html);
          const rect = html.getBoundingClientRect();
          return {
            tag: html.tagName.toLowerCase(),
            id: html.id || null,
            className: typeof html.className === "string" ? html.className.slice(0, 240) : null,
            name: html.getAttribute("name"),
            src: html.getAttribute("src"),
            title: html.getAttribute("title"),
            display: style.display,
            visibility: style.visibility,
            opacity: style.opacity,
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height)
            },
            viewport: { width: window.innerWidth, height: window.innerHeight }
          };
        }).catch(() => null);
        throw new PlaywrightStepError(resolveScenarioTemplate(step.message, job, state) ?? step.message, step.errorType ?? "manual_review", false, {
          manualReviewReason: resolveScenarioTemplate(step.message, job, state) ?? step.message,
          manualReviewSelector: describePlaywrightLocator(step.selector),
          manualReviewMatchedElement: matchedElement
        });
      }
      break;
    }
    case "registrationCheckpoint":
      await runRegistrationCheckpoint(page, step, job, state, limits);
      break;
    case "verifyFreshAuthenticatedSession":
      await verifyFreshAuthenticatedSession(page, step, job, state, limits, captchaConfig);
      break;
    case "capturePostRegistrationEvidence":
      state.registrationEvidence = {
        ...(state.registrationOutcome ? { registrationOutcome: state.registrationOutcome } : {}),
        ...(state.postRegistrationAuth ? { postRegistrationAuth: state.postRegistrationAuth } : {}),
        ...(await capturePostRegistrationEvidence(
          page,
          step.maxFields ?? 40,
          state.assignedUsername ?? job.registrationIdentity?.username
        ))
      };
      break;
    case "authenticateWithAssignedCredentials":
      await authenticateWithAssignedCredentials(page, step, job, state, limits, captchaConfig);
      break;
    case "verifyAuthenticatedMappingSession":
      await verifyAuthenticatedMappingSession(page, step, job, state, limits);
      break;
    case "openAuthenticatedNavigation":
      await openAuthenticatedNavigation(page, step, job, state, limits);
      break;
    case "discoverAuthenticatedProfileEditor":
      await discoverAuthenticatedProfileEditor(page, step, job, state, limits);
      break;
    case "openCareerPortalAOwnedCompany":
      await openCareerPortalAOwnedCompany(page, step, job, state, limits);
      break;
    case "openDleProfileEdit":
      await openDleProfileEdit(page, step, job, state, limits);
      break;
    case "acceptDleRegistrationRulesIfPresent":
      await acceptDleRegistrationRulesIfPresent(page, step, job, limits);
      break;
    case "submitDleRegistration":
      await submitDleRegistration(page, job);
      break;
    case "submitDleProfile":
      await submitDleProfile(page, job, state, limits, step.timeoutMs);
      break;
    case "openPhpBb2PublicProfileByUsername":
      await openPhpBb2PublicProfileByUsername(page, step, job, state, limits);
      break;
    case "submitWoWonderFeedPost":
      await submitWoWonderFeedPost(page, step, job, state, limits);
      break;
    case "fillTinyMceEditor":
      await fillTinyMceEditor(page, step, job, state, limits);
      break;
    case "uploadNeutralReadBlogThumbnail":
      await uploadNeutralReadBlogThumbnail(page, step, job, limits);
      break;
    case "uploadNeutralRegistrationImage":
      await uploadNeutralRegistrationImage(page, step, job, limits);
      break;
    case "verifyPreciseRegistrationGeolocation":
      await verifyPreciseRegistrationGeolocation(page, step, job, limits);
      break;
    case "fillMappedReadBlogTags":
      await fillMappedReadBlogTags(page, step, job, limits);
      break;
    case "solveTurnstile": {
      const discovered = await discoverCaptchaChallenge(page, "turnstile", step.siteKeySelector);
      const detectedSiteKey = discovered?.siteKey;
      const configuredSiteKey = resolveScenarioTemplate(step.siteKey, job, state);
      if (configuredSiteKey && detectedSiteKey && configuredSiteKey !== detectedSiteKey) {
        throw new PlaywrightStepError("Configured Turnstile sitekey does not match the live challenge", "captcha", false, {
          manualReviewCode: "legacy_captcha_sitekey_mismatch",
          captchaKind: "turnstile"
        });
      }
      const siteKey = configuredSiteKey || detectedSiteKey;
      if (!siteKey) {
        if (step.optional) break;
        throw new PlaywrightStepError("Turnstile sitekey was not found", "captcha", false, {
          captchaProvider: step.provider ?? captchaConfig?.captchaProvider,
          captchaKind: "turnstile",
          siteKeySelector: step.siteKeySelector
        });
      }
      const solved = await solveTurnstile(
        {
          websiteURL: page.url(),
          websiteKey: siteKey,
          action: discovered?.action,
          provider: step.provider,
          ...(step.fallbackEnabled === false ? { allowFallback: false } : {}),
          userAgent: await page.evaluate(() => navigator.userAgent),
          proxy: job.proxy
            ? {
                protocol: job.proxy.protocol,
                host: job.proxy.host,
                port: job.proxy.port,
                username: job.proxy.username,
                password: job.proxy.password
              }
            : undefined,
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 120_000),
          pollIntervalMs: step.pollIntervalMs
        },
        captchaConfig ?? {}
      );
      await injectTurnstileToken(page, step.responseSelector, solved.token);
      state.captchaSolvedAt = Date.now();
      break;
    }
    case "solveCaptcha": {
      const discovered = await discoverCaptchaChallenge(page, step.kind, step.siteKeySelector);
      const kind = step.kind ?? discovered?.kind;
      const configuredSiteKey = resolveScenarioTemplate(step.siteKey, job, state);
      if (configuredSiteKey && discovered?.siteKey && configuredSiteKey !== discovered.siteKey) {
        throw new PlaywrightStepError("Configured CAPTCHA sitekey does not match the live challenge", "captcha", false, {
          manualReviewCode: "legacy_captcha_sitekey_mismatch",
          captchaKind: kind ?? "unknown"
        });
      }
      const siteKey = configuredSiteKey || discovered?.siteKey;
      if (!kind || !siteKey) {
        if (step.optional) break;
        throw new PlaywrightStepError("CAPTCHA kind or sitekey was not found", "captcha", false, {
          captchaProvider: step.provider ?? captchaConfig?.captchaProvider,
          captchaKind: kind ?? step.kind ?? "unknown",
          siteKeySelector: step.siteKeySelector
        });
      }
      const solved = await solveCaptcha(
        {
          kind,
          websiteURL: page.url(),
          websiteKey: siteKey,
          action: discovered?.action,
          apiDomain: discovered?.apiDomain,
          minScore: kind === "recaptcha_v3" ? 0.3 : undefined,
          isEnterprise: discovered?.isEnterprise,
          isInvisible: step.isInvisible ?? discovered?.isInvisible,
          recaptchaDataSValue: discovered?.recaptchaDataSValue
            ?? resolveScenarioTemplate(step.recaptchaDataSValue, job, state),
          provider: step.provider,
          ...(step.fallbackEnabled === false ? { allowFallback: false } : {}),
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
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 120_000),
          pollIntervalMs: step.pollIntervalMs
        },
        captchaConfig ?? {}
      );
      await injectCaptchaToken(page, kind, step.responseSelector, solved.token);
      state.captchaSolvedAt = Date.now();
      break;
    }
    case "solveImageCaptcha": {
      const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 120_000);
      const image = step.optional
        ? await firstVisibleLocator(page, step.imageSelector, Math.min(timeoutMs, 2_000))
        : await requireVisibleLocator(page, step.imageSelector, { remainingMs: timeoutMs }, "solveImageCaptcha");
      if (!image) break;
      const imageBase64 = (await image.screenshot({ type: "png" })).toString("base64");
      const solved = await solveCaptcha(
        {
          kind: "image_to_text",
          websiteURL: page.url(),
          imageBase64,
          provider: step.provider,
          timeoutMs,
          pollIntervalMs: step.pollIntervalMs
        },
        captchaConfig ?? {}
      );
      const answer = solved.token.trim();
      if (!answer || answer.length > 128 || /[\r\n]/.test(answer)) {
        throw new PlaywrightStepError("Image CAPTCHA provider returned an invalid answer", "captcha", false, {
          captchaProvider: solved.provider,
          captchaKind: "image_to_text"
        });
      }
      await (await requireVisibleLocator(page, step.responseSelector, { remainingMs: timeoutMs }, "solveImageCaptcha response")).fill(answer);
      state.captchaSolvedAt = Date.now();
      break;
    }
    case "solveExtendedCaptcha": {
      try {
        const expectedOrigin = exactJobSiteOrigin(job);
        const detected = await detectExtendedCaptchaChallenge(page, {
          expectedOrigin,
          expectedKind: step.kind
        });
        if (!detected) {
          if (step.optional) break;
          throw new PlaywrightStepError("Extended CAPTCHA challenge was not found", "captcha", false, {
            captchaProvider: step.provider ?? captchaConfig?.captchaProvider,
            captchaKind: step.kind,
            manualReviewCode: "extended_captcha_not_found"
          });
        }
        const input = await buildExtendedCaptchaSolveInput(page, detected, {
          ...(job.proxy
            ? {
                proxy: {
                  protocol: job.proxy.protocol,
                  host: job.proxy.host,
                  port: job.proxy.port,
                  username: job.proxy.username,
                  password: job.proxy.password
                }
              }
            : {}),
          ...(step.provider ? { provider: step.provider } : {}),
          ...(step.fallbackEnabled === false ? { allowFallback: false } : {}),
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 120_000),
          ...(step.pollIntervalMs === undefined ? {} : { pollIntervalMs: step.pollIntervalMs })
        });
        const solved = await solveCaptcha(input, captchaConfig ?? {});
        if (!isExtendedCaptchaSolveResult(solved)) {
          throw new PlaywrightStepError("CAPTCHA provider returned an incompatible result", "captcha", false, {
            captchaProvider: step.provider ?? captchaConfig?.captchaProvider,
            captchaKind: detected.kind,
            manualReviewCode: "extended_captcha_result_mismatch"
          });
        }
        await applyExtendedCaptchaSolution(page, detected, solved);
        // This is only a provider/application checkpoint. Registration outcome
        // and server acceptance are still proven by subsequent scenario steps.
        state.captchaApplicationAt = Date.now();
        // Preserve the legacy meaning used by the outcome analyzer: a solver
        // result was applied. This field has never meant server acceptance.
        state.captchaSolvedAt = state.captchaApplicationAt;
      } catch (error) {
        if (error instanceof PlaywrightStepError) throw error;
        if (
          error instanceof ExtendedCaptchaDetectionError ||
          error instanceof ExtendedCaptchaBridgeError ||
          error instanceof ExtendedCaptchaApplicationError
        ) {
          throw new PlaywrightStepError("Extended CAPTCHA failed closed", "captcha", false, {
            captchaProvider: step.provider ?? captchaConfig?.captchaProvider,
            captchaKind: step.kind,
            manualReviewCode: error.code
          });
        }
        throw error;
      }
      break;
    }
    case "fillEmailVerificationCode": {
      if (!job.email?.email || !job.email.password) {
        throw new PlaywrightStepError("Email account with password is required for verification code", "auth", false, {
          emailStatus: "available"
        });
      }
      let code = "";
      try {
        code = await waitForVerificationCode({
          account: {
            email: job.email.email,
            password: job.email.password,
            provider: job.email.provider
          },
          fromContains: resolveScenarioTemplate(step.fromContains, job, state),
          subjectContains: resolveScenarioTemplate(step.subjectContains, job, state),
          since: new Date(Date.now() - (step.lookbackMs ?? 300_000)),
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 180_000),
          pollIntervalMs: step.pollIntervalMs
        });
        const input = await requireVisibleLocator(
          page,
          step.selector,
          { remainingMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 180_000) },
          "fillEmailVerificationCode"
        );
        await assertLocatorFormSubmissionScope(input, job, "before_verification_code_fill");
        await input.fill(code);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout = /not found|timeout|timed out/i.test(message);
        throw new PlaywrightStepError(message, isTimeout ? "timeout" : "auth", isTimeout, {
          emailStatus: classifyEmailFailureStatus(message),
          verificationCodeRequested: true
        });
      } finally {
        code = "";
      }
      break;
    }
    case "waitForEmailLink": {
      if (!job.email?.email || !job.email.password) {
        throw new PlaywrightStepError("Email account with password is required for email confirmation", "auth", false, {
          emailStatus: "available"
        });
      }
      try {
        const link = await waitForMagicLink({
          account: {
            email: job.email.email,
            password: job.email.password,
            provider: job.email.provider
          },
          urlContains: resolveScenarioTemplate(step.urlContains, job, state) ?? step.urlContains,
          fromContains: resolveScenarioTemplate(step.fromContains, job, state),
          subjectContains: resolveScenarioTemplate(step.subjectContains, job, state),
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 120_000),
          pollIntervalMs: step.pollIntervalMs,
          ...(step.lookbackMs ? { since: new Date(Date.now() - step.lookbackMs) } : {})
        });
        state[step.saveAs ?? "emailLink"] = link;
        if (step.open) {
          assertScenarioNavigationTargetScope(link, job, "before_email_link_navigation");
          await page.goto(link, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(limits.remainingMs, 60_000) });
        }
      } catch (error) {
        if (error instanceof PlaywrightStepError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout = /not found|timeout|timed out/i.test(message);
        throw new PlaywrightStepError(message, isTimeout ? "timeout" : "auth", isTimeout, {
          emailStatus: classifyEmailFailureStatus(message),
          emailLinkUrlContains: resolveScenarioTemplate(step.urlContains, job, state) ?? step.urlContains
        });
      }
      break;
    }
    case "openEmailLinkIfAvailable": {
      if (!job.email?.email || !job.email.password) break;
      try {
        const link = await waitForMagicLink({
          account: {
            email: job.email.email,
            password: job.email.password,
            provider: job.email.provider
          },
          urlContains: resolveScenarioTemplate(step.urlContains, job, state) ?? step.urlContains,
          fromContains: resolveScenarioTemplate(step.fromContains, job, state),
          subjectContains: resolveScenarioTemplate(step.subjectContains, job, state),
          timeoutMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000),
          pollIntervalMs: step.pollIntervalMs,
          ...(step.lookbackMs ? { since: new Date(Date.now() - step.lookbackMs) } : {})
        });
        state[step.saveAs ?? "emailLink"] = link;
        if (step.open ?? true) {
          assertScenarioNavigationTargetScope(link, job, "before_optional_email_link_navigation");
          await page.goto(link, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(limits.remainingMs, 60_000) });
        }
      } catch (error) {
        if (error instanceof PlaywrightStepError) throw error;
        // Optional confirmation probe: continue when no matching email arrives.
      }
      break;
    }
    case "completeWoWonderEmailActivation":
      await completeWoWonderEmailActivation(page, step, job, state, limits);
      break;
    case "completeWoWonderPasswordRecovery":
      await completeWoWonderPasswordRecovery(page, step, job, state, limits, captchaConfig);
      break;
    case "saveCurrentUrl":
      state[step.saveAs] = page.url();
      break;
    case "extractAttribute": {
      const locator = resolvePlaywrightLocator(page, step.selector);
      await locator.waitFor({ state: "attached", timeout: resolveStepTimeout(limits.remainingMs, 15_000) });
      const value = await locator.getAttribute(step.attribute);
      if (!value) throw new Error(`Attribute ${step.attribute} not found for ${describePlaywrightLocator(step.selector)}`);
      state[step.saveAs] = value;
      break;
    }
    case "discoverAndFillProfilePlacement":
      await discoverAndFillProfilePlacement(page, step, job, state, limits);
      break;
    case "followPlacementInstructions":
      await followPlacementInstructions(page, step, job, state, limits);
      break;
  }
  if (NAVIGATION_CAPABLE_ACTIONS.has(step.action)) {
    assertCurrentPageSiteScope(page, job, `after_${step.action}`);
  }
}
