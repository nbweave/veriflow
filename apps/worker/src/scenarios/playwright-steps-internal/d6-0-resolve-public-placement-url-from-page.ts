import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import { isSuccessfulRegistrationOutcome } from "../registration-outcome-analyzer";
import { type PlaywrightLocatorInput, describePlaywrightLocator } from "../semantic-locator";
import { waitForVerificationCode } from "../../email-client";
import { isLikelyPublicPlacementUrl } from "./d1-0-playwright-scenario-step";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { waitForProfileCandidatePage, pageContainsValue, sanitizeRegistrationDiagnostic, attemptSafeOptionalRegistrationSkip, hasVisibleAssignedUsername, captureHtmlFragment } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, RegistrationRepairResult } from "./d0-0-authenticated-mapping-captcha-selector";
import { resolveWorkbookExampleUrlsFromJob, preferLoginCheckpointForLoginUrl, normalizeCompletedRegistrationSnapshot, throwRegistrationOutcomeFailure, isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { collectPublicPlacementCandidateUrls, attemptProfileDiscoveryLogin, attemptSafeRegistrationRepair } from "./d5-0-fill-exact-ossn-registration-birthdate";
import { resolveStepTimeout, PlaywrightStepError, isExpectedWoWonderUnusualLoginText, classifyEmailFailureStatus } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { inspectRegistrationCheckpoint, analyzeCurrentPostRegistrationAuth, markRegistrationOutcomeSuccess, isConfirmedRegistrationLogin, assertScenarioNavigationTargetScope } from "./d2-0-fill-required-registration-text-fields";
import { resolveScenarioTemplate, analyzeRegistrationOutcome, markPostRegistrationAuthSuccess, assertLocatorFormSubmissionScope, clickVisibleElementByText, assertCurrentPageSiteScope, hasExactDleOwnedProfileForm } from "./d3-0-collect-placement-instruction-candidate-urls";
import { attemptRegistrationEmailConfirmation, dismissCommonOverlays, stabilizeRegistrationSubmitBeforeClick } from "./d4-0-build-placement-instruction-submit-urls";
import { fallbackClickSelector, firstVisibleSubmitInPopulatedForm, fallbackClickTextLabels, firstVisibleEnabledLocator, firstVisibleFillableLocator, deriveSameSiteLoginUrlFromRegistration, isExactDleOwnedProfileUrl } from "./d1-2-first-visible-enabled-locator";
import { firstVisibleLocator, isDisabledControl } from "./d0-1-placement-instruction-description-selectors";
import { clickVisibleLocator } from "./d5-1-build-workbook-example-profile-fallback-urls";
import { isExactWoWonderUnusualLoginUrl, selectSingleSafeLoginNavigationIndex, hasExactDleProfileForm } from "./d2-1-parse-exact-observed-authenticated-login-contrac";

export async function resolvePublicPlacementUrlFromPage(
  page: Page,
  plainUrl: string,
  state: PlaywrightStepState,
  job: WorkerJobPayload,
  deadlineAt: number,
  fallbackUrl?: string
): Promise<string> {
  const hasExplicitFallback = Boolean(fallbackUrl);
  const originalUrl = fallbackUrl || page.url();
  if (!plainUrl) return originalUrl;

  await waitForProfileCandidatePage(page, deadlineAt);
  const settledUrl = page.url();
  if (isLikelyPublicPlacementUrl(settledUrl) && (await pageContainsValue(page, plainUrl))) return settledUrl;

  const goto = (page as { goto?: Page["goto"] }).goto;
  if (!goto || Date.now() >= deadlineAt) return hasExplicitFallback ? originalUrl : settledUrl || originalUrl;

  const workbookExampleUrls = resolveWorkbookExampleUrlsFromJob(job);
  const candidateUrls = await collectPublicPlacementCandidateUrls(page, settledUrl, state, job, workbookExampleUrls);
  for (const candidateUrl of candidateUrls) {
    if (Date.now() >= deadlineAt) break;
    await goto.call(page, candidateUrl, {
      waitUntil: "domcontentloaded",
      timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000)
    }).catch(() => undefined);
    await waitForProfileCandidatePage(page, deadlineAt);

    const visitedUrl = page.url();
    if (!isLikelyPublicPlacementUrl(visitedUrl)) continue;
    if (await pageContainsValue(page, plainUrl)) return visitedUrl;
  }

  const fallbackPlacementUrl = hasExplicitFallback ? originalUrl : settledUrl || originalUrl;
  if (page.url() !== fallbackPlacementUrl && Date.now() < deadlineAt) {
    await goto.call(page, fallbackPlacementUrl, {
      waitUntil: "domcontentloaded",
      timeout: resolveStepTimeout(deadlineAt - Date.now(), 5_000)
    }).catch(() => undefined);
  }
  return fallbackPlacementUrl;
}


export async function retryAssignedEmailLoginAfterRejectedUsername(
  page: Page,
  job: WorkerJobPayload,
  deadlineAt: number,
  state: PlaywrightStepState
) {
  const assignedEmail = job.email?.email?.trim().toLowerCase();
  if (!assignedEmail || deadlineAt - Date.now() <= 500) return false;

  const checkpoint = await inspectRegistrationCheckpoint(page);
  if (!checkpoint.loginForm || checkpoint.registrationForm || checkpoint.captchaSelector) return false;
  return attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state, { forceEmailIdentifier: true });
}


export async function runRegistrationCheckpoint(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "registrationCheckpoint" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 15_000);
  const deadlineAt = Date.now() + timeoutMs;
  const registrationUrl = resolveScenarioTemplate(step.registrationUrl, job, state) || state.registrationUrl || job.site.url;
  state.registrationUrl = registrationUrl;

  await waitForProfileCandidatePage(page, deadlineAt);
  let snapshot = await inspectRegistrationCheckpoint(page);
  snapshot = preferLoginCheckpointForLoginUrl(snapshot, page.url());
  snapshot = normalizeCompletedRegistrationSnapshot(snapshot, page.url());

  if (snapshot.registrationClosed) {
    throw new PlaywrightStepError("Registration is closed on the site", "manual_review", false, {
      manualReviewCode: "registration_closed",
      manualReviewReason: "The site reports that new account registration is disabled or closed",
      registrationUrl,
      currentUrl: page.url()
    });
  }

  if (snapshot.serverErrorSignal) {
    const outcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
    throw new PlaywrightStepError("The site failed while processing registration", "validation", false, {
      manualReviewCode: "registration_site_server_error",
      manualReviewReason: "The registration request reached the site, but its server returned an application or database error",
      registrationUrl,
      currentUrl: page.url(),
      serverErrorSignal: sanitizeRegistrationDiagnostic(snapshot.serverErrorSignal),
      registrationOutcome: outcome
    });
  }

  if (
    snapshot.captchaSelector &&
    !snapshot.accountCreatedSignal &&
    !snapshot.emailConfirmationRequired &&
    snapshot.validationMessages.length === 0 &&
    snapshot.invalidFields.length === 0
  ) {
    const outcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
    throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, outcome, {
      captchaSolved: outcome.captchaSolvedRecently
    });
  }

  if (snapshot.emailConfirmationRequired) {
    const emailConfirmed = await attemptRegistrationEmailConfirmation(page, job, state, deadlineAt);
    if (emailConfirmed) snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
  }

  if (snapshot.emailConfirmationRequired) {
    const outcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
    throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, outcome);
  }

  let repair: RegistrationRepairResult | null = null;
  if (
    snapshot.registrationForm &&
    !snapshot.accountCreatedSignal &&
    step.allowRegistrationRepair !== false
  ) {
    repair = await attemptSafeRegistrationRepair(page, job, state, deadlineAt);
    if (repair.submitted) {
      await waitForProfileCandidatePage(page, deadlineAt);
      snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
      snapshot = normalizeCompletedRegistrationSnapshot(snapshot, page.url());
      for (let optionalStep = 0; optionalStep < 3 && snapshot.registrationForm; optionalStep += 1) {
        if (!(await attemptSafeOptionalRegistrationSkip(page, deadlineAt))) break;
        await waitForProfileCandidatePage(page, deadlineAt);
        snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
        snapshot = normalizeCompletedRegistrationSnapshot(snapshot, page.url());
      }
      if (
        snapshot.captchaSelector &&
        !snapshot.accountCreatedSignal &&
        !snapshot.emailConfirmationRequired &&
        snapshot.validationMessages.length === 0 &&
        snapshot.invalidFields.length === 0
      ) {
        const outcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
        throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, outcome, {
          registrationRepair: repair,
          captchaSolved: outcome.captchaSolvedRecently
        });
      }
      if (snapshot.emailConfirmationRequired) {
        const emailConfirmed = await attemptRegistrationEmailConfirmation(page, job, state, deadlineAt);
        if (emailConfirmed) snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
      }
      if (snapshot.emailConfirmationRequired) {
        const outcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
        throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, outcome, { registrationRepair: repair });
      }
    }
  }

  const registrationOutcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
  const postRegistrationAuth = await analyzeCurrentPostRegistrationAuth(page, registrationUrl, snapshot, job, state);
  if (postRegistrationAuth.outcome === "authenticated_session_confirmed") {
    markPostRegistrationAuthSuccess(page, state, registrationOutcome, postRegistrationAuth);
    return;
  }
  const requiresFreshLoginProof =
    state.freshLoginVerificationPending &&
    registrationOutcome.outcome === "redirect_success" &&
    !snapshot.authenticatedSignal &&
    !snapshot.accountCreatedSignal;
  if (isSuccessfulRegistrationOutcome(registrationOutcome.outcome) && !requiresFreshLoginProof) {
    markRegistrationOutcomeSuccess(page, state, registrationOutcome);
    return;
  }

  if (snapshot.registrationForm && !snapshot.accountCreatedSignal) {
    throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, registrationOutcome, {
      ...(repair ? { registrationRepair: repair } : {})
    });
  }

  if (snapshot.loginForm && step.allowLoginAfterRegistration !== false) {
    let loginAttempted = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state);
    if (loginAttempted) {
      snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
      if (snapshot.captchaSelector) {
          throw new PlaywrightStepError("CAPTCHA blocks login after registration", "captcha", false, {
            manualReviewCode: "registration_captcha_deferred",
            manualReviewReason: "Login after registration reached a CAPTCHA before a provider-backed solution was applied",
            registrationUrl,
            currentUrl: page.url(),
            captchaSelector: snapshot.captchaSelector
          });
        }
        if (isConfirmedRegistrationLogin(snapshot, page.url(), job.site.domain)) {
          const loginOutcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
          markRegistrationOutcomeSuccess(page, state, isSuccessfulRegistrationOutcome(loginOutcome.outcome)
            ? loginOutcome
            : { ...loginOutcome, outcome: "redirect_success", confidence: "high", reason: "Post-registration login established an authenticated session", signals: [...loginOutcome.signals, "post_registration_login_confirmed"] });
          return;
        }
    }

      // Several platforms redirect straight to a login page and expose no
      // confirmation wording there. Probe the assigned mailbox once before
      // classifying the credentials as bad, then retry the form after confirming.
      const emailConfirmed = await attemptRegistrationEmailConfirmation(page, job, state, deadlineAt);
      if (emailConfirmed) {
        snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
        if (isConfirmedRegistrationLogin(snapshot, page.url(), job.site.domain)) {
          const loginOutcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
          markRegistrationOutcomeSuccess(page, state, isSuccessfulRegistrationOutcome(loginOutcome.outcome)
            ? loginOutcome
            : { ...loginOutcome, outcome: "redirect_success", confidence: "high", reason: "Post-registration login established an authenticated session after email confirmation", signals: [...loginOutcome.signals, "post_registration_login_confirmed"] });
          return;
        }
        if (snapshot.loginForm) {
          loginAttempted = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state) || loginAttempted;
          snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
          if (isConfirmedRegistrationLogin(snapshot, page.url(), job.site.domain)) {
            const loginOutcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
            markRegistrationOutcomeSuccess(page, state, isSuccessfulRegistrationOutcome(loginOutcome.outcome)
              ? loginOutcome
              : { ...loginOutcome, outcome: "redirect_success", confidence: "high", reason: "Post-registration login established an authenticated session after email confirmation", signals: [...loginOutcome.signals, "post_registration_login_confirmed"] });
            return;
          }
        }
    }

    throw new PlaywrightStepError("Login after registration was not confirmed", "auth", false, {
      manualReviewCode: loginAttempted ? "registration_login_failed" : "registration_login_required",
      manualReviewReason: loginAttempted
        ? "The assigned account credentials did not establish an authenticated session after registration"
        : "The site requires login after registration, but no usable assigned account credentials were available",
      registrationUrl,
      currentUrl: page.url(),
      loginForm: snapshot.loginForm,
      postRegistrationAuth: state.postRegistrationAuth
    });
  }

  if (snapshot.loginForm) {
    throw new PlaywrightStepError("Login is required after registration", "auth", false, {
      manualReviewCode: "registration_login_required",
      manualReviewReason: "The site requires an authenticated session before placement can start",
      registrationUrl,
      currentUrl: page.url(),
      loginForm: snapshot.loginForm,
      postRegistrationAuth: state.postRegistrationAuth
    });
  }

  const assignedUsername = state.assignedUsername ?? job.registrationIdentity?.username;
  let assignedUsernameVisible = false;
  if (
    !snapshot.authenticatedSignal &&
    !snapshot.accountCreatedSignal &&
    !snapshot.registrationForm &&
    !snapshot.loginForm &&
    assignedUsername
  ) {
    assignedUsernameVisible = await hasVisibleAssignedUsername(page, assignedUsername);
  }

  if (
    state.freshLoginVerificationPending &&
    !state.authenticatedSession &&
    !snapshot.authenticatedSignal &&
    !snapshot.accountCreatedSignal &&
    !assignedUsernameVisible
  ) {
    const emailConfirmed = await attemptRegistrationEmailConfirmation(page, job, state, deadlineAt);
    if (emailConfirmed) {
      snapshot = preferLoginCheckpointForLoginUrl(await inspectRegistrationCheckpoint(page), page.url());
      snapshot = normalizeCompletedRegistrationSnapshot(snapshot, page.url());
      if (
        !snapshot.authenticatedSignal &&
        !snapshot.accountCreatedSignal &&
        !snapshot.registrationForm &&
        !snapshot.loginForm &&
        assignedUsername
      ) {
        assignedUsernameVisible = await hasVisibleAssignedUsername(page, assignedUsername);
      }
    }
  }

  if (
    !state.authenticatedSession &&
    !snapshot.authenticatedSignal &&
    !snapshot.accountCreatedSignal &&
    !assignedUsernameVisible
  ) {
    if (state.freshLoginVerificationPending) {
      state.registrationCheckpointUrl = page.url();
      return;
    }
    const finalOutcome = await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state);
    throwRegistrationOutcomeFailure(registrationUrl, page.url(), snapshot, finalOutcome);
  }

  const confirmedOutcome = assignedUsernameVisible
    ? await analyzeRegistrationOutcome(page, registrationUrl, snapshot, state, true)
    : registrationOutcome;
  state.registrationOutcome = confirmedOutcome;
  state.registrationCompleted = true;
  state.registrationCheckpointUrl = page.url();
}


export async function clickLocator(
  page: Page,
  selector: PlaywrightLocatorInput,
  limits: PlaywrightStepLimits,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  singleAttempt = false
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, 30_000);
  const stringSelector = typeof selector === "string" ? selector : undefined;
  const fallbackSelector = stringSelector ? fallbackClickSelector(stringSelector) : undefined;
  await dismissCommonOverlays(page, job);
  if (singleAttempt) {
    const exactLocator = await firstVisibleLocator(page, selector, timeoutMs);
    if (!exactLocator) {
      const htmlFragment = await captureHtmlFragment(page);
      const description = describePlaywrightLocator(selector);
      throw new PlaywrightStepError(`Visible target not found for single-attempt click: ${description}`, "manual_review", false, {
        manualReviewCode: "bad_registration_selector",
        manualReviewReason: "Single-attempt scenario selector did not resolve to a visible element",
        selector: description,
        action: "click",
        singleAttempt: true,
        ...(htmlFragment ? { htmlFragment } : {})
      });
    }
    await assertLocatorFormSubmissionScope(exactLocator, job, "before_single_attempt_click");
    await exactLocator.click({ timeout: Math.min(timeoutMs, 10_000) });
    return;
  }
  const locator =
    (fallbackSelector && stringSelector ? await firstVisibleSubmitInPopulatedForm(page, stringSelector) : null) ??
    (await firstVisibleLocator(page, selector, fallbackSelector ? Math.min(timeoutMs, 5_000) : timeoutMs)) ??
    (fallbackSelector ? await firstVisibleLocator(page, fallbackSelector, Math.max(250, timeoutMs - 5_000)) : null);
  if (!locator) {
    if (fallbackSelector && stringSelector && (await clickVisibleElementByText(page, fallbackClickTextLabels(stringSelector), job))) return;
    const htmlFragment = await captureHtmlFragment(page);
    const description = describePlaywrightLocator(selector);
    throw new PlaywrightStepError(`Visible target not found for click: ${description}`, "manual_review", false, {
      manualReviewCode: "bad_registration_selector",
      manualReviewReason: "Scenario selector did not resolve to a visible element",
      selector: description,
      fallbackSelector,
      action: "click",
      ...(htmlFragment ? { htmlFragment } : {})
    });
  }
  if (await isDisabledControl(locator)) {
    const stabilized = await stabilizeRegistrationSubmitBeforeClick(page, locator, job, state, timeoutMs);
    if (stabilized.changed) {
      await page.waitForTimeout(Math.min(500, Math.max(100, timeoutMs)));
    }
  }
  await clickVisibleLocator(page, locator, timeoutMs, job);
}


export async function clickIfVisibleLocator(page: Page, selector: PlaywrightLocatorInput, timeoutMs: number, job: WorkerJobPayload) {
  await dismissCommonOverlays(page, job);
  const locator = await firstVisibleEnabledLocator(page, selector, timeoutMs);
  if (!locator) {
    if (typeof selector === "string" && fallbackClickSelector(selector)) {
      await clickVisibleElementByText(page, fallbackClickTextLabels(selector), job);
    }
    return;
  }
  await clickVisibleLocator(page, locator, timeoutMs, job);
}


/**
 * WoWonder clones can require a one-time e-mail code after a correct password
 * is used from a new browser. This is deliberately restricted to the exact
 * same-site /unusual-login route and exact code/resend/confirm controls.
 */
export async function completeWoWonderUnusualLogin(page: Page, job: WorkerJobPayload, deadlineAt: number) {
  if (!job.email?.email || !job.email.password) {
    throw new PlaywrightStepError("Email account with password is required for unusual-login confirmation", "auth", false, {
      emailStatus: "available"
    });
  }
  if (!isExactWoWonderUnusualLoginUrl(page.url(), job.site.domain)) return;

  await dismissCommonOverlays(page, job);
  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (!isExpectedWoWonderUnusualLoginText(bodyText)) {
    throw new PlaywrightStepError("Unexpected unusual-login challenge page", "manual_review", false, {
      manualReviewCode: "unexpected_unusual_login_page",
      manualReviewReason: "The exact unusual-login route did not expose the expected account-protection code wording"
    });
  }

  const codeInput = await firstVisibleFillableLocator(
    page,
    [
      "input[name*='code' i]",
      "input[id*='code' i]",
      "input[placeholder*='code' i]",
      "input[autocomplete='one-time-code']"
    ].join(", "),
    resolveStepTimeout(deadlineAt - Date.now(), 10_000)
  );
  if (!codeInput) {
    throw new PlaywrightStepError("Unusual-login confirmation-code input was not found", "validation", false, {
      manualReviewCode: "unusual_login_code_form_missing",
      manualReviewReason: "The protected unusual-login page has no exact visible code input"
    });
  }

  const emailAccount = {
    email: job.email.email,
    password: job.email.password,
    provider: job.email.provider
  };
  const fromContains = job.site.domain.replace(/^www\./i, "");
  let code: string | null = null;
  let resendUsed = false;
  try {
    code = await waitForVerificationCode({
      account: emailAccount,
      fromContains,
      since: new Date(Date.now() - 60_000),
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 150_000),
      pollIntervalMs: 5_000
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = /not found|timeout|timed out/i.test(message);
    if (!isTimeout) {
      throw new PlaywrightStepError(message, "auth", false, {
        emailStatus: classifyEmailFailureStatus(message),
        unusualLoginCodeRequested: false
      });
    }

    const resendControl = await firstVisibleEnabledLocator(
      page,
      [
        "a#resendCode:text-is('Resend')",
        "button:text-is('Resend')",
        "input[type='button'][value='Resend' i]",
        "input[type='submit'][value='Resend' i]"
      ].join(", "),
      resolveStepTimeout(deadlineAt - Date.now(), 5_000)
    );
    if (!resendControl) {
      throw new PlaywrightStepError(message, "timeout", true, {
        emailStatus: classifyEmailFailureStatus(message),
        unusualLoginCodeRequested: false
      });
    }
    resendUsed = true;
    const resendRequestedAt = new Date(Date.now() - 5_000);
    await clickVisibleLocator(page, resendControl, resolveStepTimeout(deadlineAt - Date.now(), 10_000), job);
    try {
      code = await waitForVerificationCode({
        account: emailAccount,
        fromContains,
        since: resendRequestedAt,
        timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 60_000),
        pollIntervalMs: 5_000
      });
    } catch (resendError) {
      const resendMessage = resendError instanceof Error ? resendError.message : String(resendError);
      const resendTimeout = /not found|timeout|timed out/i.test(resendMessage);
      throw new PlaywrightStepError(resendMessage, resendTimeout ? "timeout" : "auth", resendTimeout, {
        emailStatus: classifyEmailFailureStatus(resendMessage),
        unusualLoginCodeRequested: resendUsed
      });
    }
  }

  if (!code) throw new PlaywrightStepError("Email verification code not found", "timeout", true);
  await assertLocatorFormSubmissionScope(codeInput, job, "before_unusual_login_code_fill");
  await codeInput.fill(code);
  code = "";
  const confirmControl = await firstVisibleEnabledLocator(
    page,
    [
      "button:text-is('Confirm')",
      "input[type='submit'][value='Confirm' i]",
      "input[type='button'][value='Confirm' i]"
    ].join(", "),
    resolveStepTimeout(deadlineAt - Date.now(), 10_000)
  );
  if (confirmControl) {
    await clickVisibleLocator(page, confirmControl, resolveStepTimeout(deadlineAt - Date.now(), 20_000), job);
  } else {
    await assertLocatorFormSubmissionScope(codeInput, job, "before_unusual_login_code_submit");
    await codeInput.press("Enter");
  }
  // A delayed interstitial ad can appear after the code arrives and leave the
  // site's exact Confirm click without a form request. Retry the same form once
  // through its focused code input; never target a generic page control.
  await page.waitForTimeout(Math.min(2_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  if (isExactWoWonderUnusualLoginUrl(page.url(), job.site.domain)) {
    await assertLocatorFormSubmissionScope(codeInput, job, "before_unusual_login_code_retry");
    await codeInput.press("Enter", { timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000) });
  }
  await waitForProfileCandidatePage(page, deadlineAt);
  if (isExactWoWonderUnusualLoginUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("Unusual-login confirmation was not accepted", "auth", false, {
      manualReviewCode: "unusual_login_code_rejected",
      manualReviewReason: "The exact unusual-login page remained after submitting the assigned mailbox code"
    });
  }
}


export async function openSafeLoginNavigation(page: Page, job: WorkerJobPayload, deadlineAt: number) {
  await dismissCommonOverlays(page, job);
  const links = page.locator("a[href]");
  const candidates = await links.evaluateAll((elements) => {
    const visible = (element: Element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    return elements.map((element, index) => {
      const link = element as HTMLAnchorElement;
      return {
        index,
        visible: visible(element),
        href: link.href,
        text: element.textContent ?? element.getAttribute("aria-label") ?? element.getAttribute("title") ?? ""
      };
    });
  });
  const matchIndex = selectSingleSafeLoginNavigationIndex(candidates, job.site.domain);
  if (matchIndex === null) {
    const derivedLoginUrl = deriveSameSiteLoginUrlFromRegistration(page.url(), job.site.domain);
    if (!derivedLoginUrl) return false;
    assertScenarioNavigationTargetScope(derivedLoginUrl, job, "before_derived_login_navigation");
    await page.goto(derivedLoginUrl, {
      waitUntil: "domcontentloaded",
      timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000)
    });
    assertCurrentPageSiteScope(page, job, "after_derived_login_navigation");
    await waitForProfileCandidatePage(page, deadlineAt);
    return true;
  }
  // A consent banner may appear after the initial scan. Reuse the guarded
  // click path so it gets one safe dismissal/retry before this read-only
  // navigation is classified as an authentication failure.
  await clickVisibleLocator(page, links.nth(matchIndex), resolveStepTimeout(deadlineAt - Date.now(), 10_000), job);
  await waitForProfileCandidatePage(page, deadlineAt);
  return true;
}


/** Opens only the exact DLE owner-profile edit panel; it never writes or submits. */
export async function openDleProfileEdit(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "openDleProfileEdit" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const username = job.registrationIdentity?.username?.trim();
  if (!state.authenticatedSession || !username) {
    throw new PlaywrightStepError("DLE profile mapping requires the assigned authenticated account", "auth", false);
  }
  if (!isExactDleOwnedProfileUrl(page.url(), job.site.domain, username) || !(await hasExactDleOwnedProfileForm(page, job))) {
    throw new PlaywrightStepError("DLE profile mapping did not match the exact owner form", "manual_review", false, {
      manualReviewCode: "dle_owner_profile_contract_mismatch",
      manualReviewReason: "The derived assigned-user page did not expose the exact hidden DLE userinfo form"
    });
  }

  const exactEditableFields =
    "form#userinfo[name='userinfo'] textarea[name='info'], form#userinfo[name='userinfo'] textarea[name='signature']";
  if (await firstVisibleLocator(page, exactEditableFields, Math.min(500, resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000)))) {
    if (await hasExactDleProfileForm(page, job)) return;
    throw new PlaywrightStepError("DLE profile mapping did not match the exact owner form", "manual_review", false, {
      manualReviewCode: "dle_owner_profile_contract_mismatch",
      manualReviewReason: "Editable fields were visible outside the exact assigned-user DLE form"
    });
  }

  const controls = page.locator([
    "a.js-openclose--options[href='javascript:void(0);']",
    "a[href=\"javascript:ShowOrHide('options')\"]",
    "span[onclick=\"javascript:ShowOrHide('options')\"]"
  ].join(", "));
  const matchingIndexes = await controls.evaluateAll((elements) => elements.flatMap((element, index) => {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const visible = style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    // These selectors are DLE's exact built-in owner-panel controls. Their
    // labels are theme-localized, so safety comes from the exact control
    // contract, unique visibility and the full form validation after click.
    return visible ? [index] : [];
  }));
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000);
  if (matchingIndexes.length === 1) {
    await clickVisibleLocator(page, controls.nth(matchingIndexes[0]), timeoutMs, job);
  } else if (matchingIndexes.length === 0) {
    const links = page.locator("a[href]");
    const settingsIndexes = await links.evaluateAll((elements) => elements.flatMap((element, index) => {
      if (!(element instanceof HTMLAnchorElement)) return [];
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const visible = style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!visible || text !== "настройки") return [];
      try {
        const url = new URL(element.href, location.href);
        return url.hostname === location.hostname && ["http:", "https:"].includes(url.protocol) ? [index] : [];
      } catch {
        return [];
      }
    }));
    if (settingsIndexes.length !== 1) {
      throw new PlaywrightStepError("DLE owner edit navigation is not unique", "manual_review", false, {
        manualReviewCode: "dle_owner_edit_control_not_unique",
        manualReviewReason: `Expected one exact DLE edit/settings control; found ${settingsIndexes.length}`
      });
    }
    await clickVisibleLocator(page, links.nth(settingsIndexes[0]), timeoutMs, job);
    await waitForProfileCandidatePage(page, Date.now() + timeoutMs);
  } else {
    throw new PlaywrightStepError("DLE owner edit control is not unique", "manual_review", false, {
      manualReviewCode: "dle_owner_edit_control_not_unique",
      manualReviewReason: `Expected one exact visible DLE owner edit control; found ${matchingIndexes.length}`
    });
  }
  const editableField = await firstVisibleLocator(
    page,
    exactEditableFields,
    timeoutMs
  );
  if (!editableField || !isSiteScopedNavigationUrl(page.url(), job.site.domain) || !(await hasExactDleProfileForm(page, job))) {
    throw new PlaywrightStepError("DLE owner profile edit panel did not open", "manual_review", false, {
      manualReviewCode: "dle_owner_edit_panel_missing",
      manualReviewReason: "The exact DLE owner form was not visible after opening its edit control"
    });
  }
}
