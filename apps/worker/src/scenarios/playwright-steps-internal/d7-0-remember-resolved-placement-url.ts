import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import { waitForMagicLink, waitForVerificationCode } from "../../email-client";
import type { CaptchaConfig } from "../../captcha-client";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { resolvePublicPlacementUrlFromPage, openSafeLoginNavigation, retryAssignedEmailLoginAfterRejectedUsername, completeWoWonderUnusualLogin } from "./d6-0-resolve-public-placement-url-from-page";
import { waitForProfileCandidatePage, isLikelyEmailConfirmationUrl, normalizeHost, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits } from "./d0-0-authenticated-mapping-captcha-selector";
import { PlaywrightStepError, resolveStepTimeout, classifyEmailFailureStatus } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { isExactSiteActivationUrl, isSiteScopedNavigationUrl, isExactWoWonderStartUpUrl, isExactWoWonderPasswordResetUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { inspectRegistrationCheckpoint, assertScenarioNavigationTargetScope, solveWoWonderPasswordRecoveryCaptchaIfPresent, analyzeCurrentPostRegistrationAuth } from "./d2-0-fill-required-registration-text-fields";
import { attemptProfileDiscoveryLogin } from "./d5-0-fill-exact-ossn-registration-birthdate";
import { dismissCommonOverlays, assertFormSelectorSubmissionScope } from "./d4-0-build-placement-instruction-submit-urls";
import { firstVisibleEnabledLocator, firstVisibleFillableLocator, requireVisibleLocator } from "./d1-2-first-visible-enabled-locator";
import { assertLocatorFormSubmissionScope, resolveScenarioTemplate, assertCurrentPageSiteScope, confirmAuthenticatedMappingLogin } from "./d3-0-collect-placement-instruction-candidate-urls";
import { clickVisibleLocator, attemptExactOssnAssignedCredentialLogin } from "./d5-1-build-workbook-example-profile-fallback-urls";
import { isExactWoWonderUnusualLoginUrl, solveExactAuthenticatedLoginCaptcha, isExactSameSiteLoginEntryUrl } from "./d2-1-parse-exact-observed-authenticated-login-contrac";
import { firstVisibleLocator } from "./d0-1-placement-instruction-description-selectors";

export async function rememberResolvedPlacementUrl(
  page: Page,
  plainUrl: string,
  state: PlaywrightStepState,
  job: WorkerJobPayload,
  deadlineAt: number
) {
  const placedUrl = await resolvePublicPlacementUrlFromPage(page, plainUrl, state, job, deadlineAt);
  state.profileUrl = placedUrl;
  state.placedUrl = placedUrl;
}


/**
 * WoWonder can turn the first activation link into a second, numeric-code
 * challenge. This action is intentionally platform-specific and bounded: it
 * only operates on the assigned site's exact activation path, uses the
 * assigned mailbox, and never exposes the code through scenario state/logs.
 */
export async function completeWoWonderEmailActivation(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "completeWoWonderEmailActivation" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  if (!job.email?.email || !job.email.password) {
    throw new PlaywrightStepError("Email account with password is required for activation-code confirmation", "auth", false, {
      emailStatus: "available"
    });
  }

  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 300_000);
  const deadlineAt = Date.now() + timeoutMs;
  if (!isExactSiteActivationUrl(page.url(), job.site.domain, step.activationPath)) {
    if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
      throw new PlaywrightStepError("WoWonder activation recovery left the site scope", "manual_review", false, {
        manualReviewCode: "unexpected_activation_origin",
        manualReviewReason: "Activation recovery cannot enter credentials outside the assigned site"
      });
    }
    const currentCheckpoint = await inspectRegistrationCheckpoint(page);
    const activationLinkReachedOnboarding = Boolean(state.emailLink) && isExactWoWonderStartUpUrl(page.url(), job.site.domain);
    const alreadyAuthenticated = Boolean(currentCheckpoint.authenticatedSignal);
    if (
      (activationLinkReachedOnboarding || alreadyAuthenticated) &&
      !currentCheckpoint.authenticationFailureSignal &&
      !currentCheckpoint.loginForm &&
      !currentCheckpoint.registrationForm
    ) {
      return;
    }
    let submitted = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, {});
    if (!submitted && await openSafeLoginNavigation(page, job, deadlineAt)) {
      submitted = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, {});
    }
    if (submitted) await waitForProfileCandidatePage(page, deadlineAt);
    if (submitted && await retryAssignedEmailLoginAfterRejectedUsername(page, job, deadlineAt, {})) {
      await waitForProfileCandidatePage(page, deadlineAt);
    }
    if (submitted && !isExactSiteActivationUrl(page.url(), job.site.domain, step.activationPath)) {
      const checkpoint = await inspectRegistrationCheckpoint(page);
      const activatedSession =
        isSiteScopedNavigationUrl(page.url(), job.site.domain) &&
        !isLikelyEmailConfirmationUrl(page.url()) &&
        !checkpoint.authenticationFailureSignal &&
        !checkpoint.loginForm &&
        !checkpoint.registrationForm;
      if (activatedSession) return;
    }
    if (!submitted || !isExactSiteActivationUrl(page.url(), job.site.domain, step.activationPath)) {
      throw new PlaywrightStepError("WoWonder assigned login did not open the expected activation path", "auth", false, {
        manualReviewCode: "activation_login_route_missing",
        manualReviewReason: "The inactive assigned account did not reach the exact configured activation path",
        activationPath: step.activationPath,
        currentUrl: page.url()
      });
    }
  }

  await dismissCommonOverlays(page, job);
  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (!/account\s+is\s+not\s+activated|activate\s+(?:your\s+)?account/i.test(bodyText)) {
    throw new PlaywrightStepError("WoWonder activation page did not expose the expected account state", "manual_review", false, {
      manualReviewCode: "unexpected_activation_page",
      manualReviewReason: "The expected not-activated account wording was absent"
    });
  }

  const sendControl = await firstVisibleEnabledLocator(
    page,
    [
      "button:has-text('Send Confirmation Code')",
      "button:has-text('Send Code')",
      "input[type='submit'][value*='confirmation code' i]",
      "input[type='button'][value*='confirmation code' i]"
    ].join(", "),
    resolveStepTimeout(deadlineAt - Date.now(), 20_000)
  );
  const emailInput = await firstVisibleFillableLocator(
    page,
    "input[type='email'], input[name*='email' i], input[id*='email' i], input[placeholder*='mail' i]",
    resolveStepTimeout(deadlineAt - Date.now(), 20_000)
  );
  if (!sendControl || !emailInput) {
    throw new PlaywrightStepError("WoWonder confirmation-code request form was not found", "manual_review", false, {
      manualReviewCode: "activation_request_form_missing",
      manualReviewReason: "A visible email field and exact send-code control were not both present"
    });
  }

  await assertLocatorFormSubmissionScope(emailInput, job, "before_activation_email_fill");
  await emailInput.fill(job.email.email);
  const codeRequestedAt = new Date();
  await clickVisibleLocator(page, sendControl, resolveStepTimeout(deadlineAt - Date.now(), 20_000), job);

  const codeInput = await firstVisibleFillableLocator(
    page,
    [
      "input[name*='code' i]",
      "input[id*='code' i]",
      "input[placeholder*='code' i]",
      "input[autocomplete='one-time-code']"
    ].join(", "),
    resolveStepTimeout(deadlineAt - Date.now(), 5_000)
  );
  if (!codeInput) {
    const deliveryText = await page.locator("body").innerText().catch(() => "");
    if (/e-?mail\s+has\s+been\s+sent\s+successfully[\s\S]{0,160}activation\s+link/i.test(deliveryText)) {
      try {
        const activationLink = await waitForMagicLink({
          account: {
            email: job.email.email,
            password: job.email.password,
            provider: job.email.provider
          },
          urlContains: job.site.domain,
          fromContains: resolveScenarioTemplate(step.fromContains, job, {}) ?? job.site.domain,
          subjectContains: resolveScenarioTemplate(step.subjectContains, job, {}),
          since: codeRequestedAt,
          timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 180_000),
          pollIntervalMs: step.pollIntervalMs ?? 5_000
        });
        assertScenarioNavigationTargetScope(activationLink, job, "before_activation_email_navigation");
        await page.goto(activationLink, {
          waitUntil: "domcontentloaded",
          timeout: resolveStepTimeout(deadlineAt - Date.now(), 60_000)
        });
        assertCurrentPageSiteScope(page, job, "after_activation_email_navigation");
        await waitForProfileCandidatePage(page, deadlineAt);
        return;
      } catch (error) {
        if (error instanceof PlaywrightStepError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const isTimeout = /not found|timeout|timed out/i.test(message);
        throw new PlaywrightStepError(message, isTimeout ? "timeout" : "auth", isTimeout, {
          emailStatus: classifyEmailFailureStatus(message),
          activationLinkRequested: true
        });
      }
    }
    throw new PlaywrightStepError("WoWonder activation-code input did not appear", "validation", false, {
      manualReviewCode: "activation_code_form_missing",
      manualReviewReason: "The site exposed neither a code input nor a confirmed activation-link delivery state"
    });
  }

  let code: string;
  try {
    code = await waitForVerificationCode({
      account: {
        email: job.email.email,
        password: job.email.password,
        provider: job.email.provider
      },
      fromContains: resolveScenarioTemplate(step.fromContains, job, {}) ?? job.site.domain,
      subjectContains: resolveScenarioTemplate(step.subjectContains, job, {}),
      since: codeRequestedAt,
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 180_000),
      pollIntervalMs: step.pollIntervalMs ?? 5_000
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = /not found|timeout|timed out/i.test(message);
    throw new PlaywrightStepError(message, isTimeout ? "timeout" : "auth", isTimeout, {
      emailStatus: classifyEmailFailureStatus(message),
      activationCodeRequested: true
    });
  }

  await assertLocatorFormSubmissionScope(codeInput, job, "before_activation_code_fill");
  await codeInput.fill(code);
  code = "";
  const confirmationControl = await firstVisibleEnabledLocator(
    page,
    [
      "button:has-text('Confirm Code')",
      "button:has-text('Confirm')",
      "button:has-text('Verify')",
      "button:has-text('Activate')",
      "input[type='submit'][value*='confirm' i]",
      "input[type='submit'][value*='verify' i]",
      "input[type='submit'][value*='activate' i]"
    ].join(", "),
    resolveStepTimeout(deadlineAt - Date.now(), 10_000)
  );
  if (confirmationControl) {
    await clickVisibleLocator(page, confirmationControl, resolveStepTimeout(deadlineAt - Date.now(), 20_000), job);
  } else {
    await assertLocatorFormSubmissionScope(codeInput, job, "before_activation_code_submit");
    await codeInput.press("Enter");
  }
  await waitForProfileCandidatePage(page, deadlineAt);
}


/**
 * Recovers only the assigned account after a confirmed WoWonder activation
 * produced a usable onboarding session but the platform rejected the same
 * credentials in a cookie-cleared login. The action is restricted to the
 * exact forgot-password form, a newly delivered same-site reset link and the
 * assigned password; it never touches profile or placement fields.
 */
export async function completeWoWonderPasswordRecovery(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "completeWoWonderPasswordRecovery" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits,
  captchaConfig?: CaptchaConfig
) {
  if (!job.email?.email || !job.email.password || !job.siteAccount?.password) {
    throw new PlaywrightStepError("Mailbox and site-account credentials are required for password recovery", "auth", false, {
      emailStatus: "available"
    });
  }
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 300_000);
  const deadlineAt = Date.now() + timeoutMs;
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("WoWonder password recovery URL is invalid", "manual_review", false);
  }
  if (normalizeHost(current.hostname) !== normalizeHost(job.site.domain) || current.pathname.replace(/\/+$/, "") !== "/forgot-password") {
    throw new PlaywrightStepError("WoWonder password recovery did not start on the exact forgot-password route", "manual_review", false, {
      manualReviewCode: "password_recovery_route_mismatch"
    });
  }

  const forgotFormStatus = await page.evaluate(() => {
    const form = document.querySelector("form#forgot-form.recover_password_by_email");
    if (!(form instanceof HTMLFormElement)) return "form_missing";
    const email = form.querySelector("input#recoveremail[name='recoveremail'][type='email']");
    if (!(email instanceof HTMLInputElement)) return "email_missing";
    const controls = Array.from(form.querySelectorAll("button[type='submit'], input[type='submit']"))
      .filter((control) => {
        const html = control as HTMLElement;
        const style = window.getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      });
    return controls.length === 1 ? "ready" : "submit_mismatch";
  });
  if (forgotFormStatus !== "ready") {
    throw new PlaywrightStepError("Exact WoWonder password recovery form was not found", "manual_review", false, {
      manualReviewReason: forgotFormStatus
    });
  }

  await solveWoWonderPasswordRecoveryCaptchaIfPresent(page, step.captchaProvider, job, captchaConfig, deadlineAt);

  const emailInput = await requireVisibleLocator(page, "form#forgot-form.recover_password_by_email input#recoveremail[name='recoveremail'][type='email']", { remainingMs: deadlineAt - Date.now() }, "password recovery email");
  await assertLocatorFormSubmissionScope(emailInput, job, "before_password_recovery_email_fill");
  await emailInput.fill(job.email.email);
  const requestedAt = new Date();
  const recoverButton = await requireVisibleLocator(page, "form#forgot-form.recover_password_by_email button[type='submit']", { remainingMs: deadlineAt - Date.now() }, "password recovery submit");
  await clickVisibleLocator(page, recoverButton, resolveStepTimeout(deadlineAt - Date.now(), 20_000), job);

  let recoveryRequestAccepted = false;
  for (let attempt = 0; attempt < 10 && deadlineAt - Date.now() > 500; attempt += 1) {
    const outcome = await page.locator("form#forgot-form .errors").evaluate((element) => ({
      success: element.classList.contains("success"),
      message: element.textContent ?? ""
    })).catch(() => ({ success: false, message: "" }));
    if (outcome.success || /e-?mail (?:has been sent successfully|successfully sent)|email telah berhasil terkirim/i.test(outcome.message)) {
      recoveryRequestAccepted = true;
      break;
    }
    await page.waitForTimeout(500).catch(() => undefined);
  }
  if (!recoveryRequestAccepted) {
    throw new PlaywrightStepError("WoWonder password recovery request was not accepted", "validation", false, {
      manualReviewCode: "password_recovery_request_rejected"
    });
  }

  let resetLink: string;
  try {
    resetLink = await waitForMagicLink({
      account: {
        email: job.email.email,
        password: job.email.password,
        provider: job.email.provider
      },
      urlContains: job.site.domain,
      fromContains: resolveScenarioTemplate(step.fromContains, job, state) ?? job.site.domain,
      subjectContains: resolveScenarioTemplate(step.subjectContains, job, state),
      since: requestedAt,
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 180_000),
      pollIntervalMs: step.pollIntervalMs ?? 5_000
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = /not found|timeout|timed out/i.test(message);
    throw new PlaywrightStepError(message, isTimeout ? "timeout" : "auth", isTimeout, {
      emailStatus: classifyEmailFailureStatus(message),
      passwordResetRequested: true
    });
  }
  if (!isExactWoWonderPasswordResetUrl(resetLink, job.site.domain)) {
    throw new PlaywrightStepError("WoWonder password reset email did not contain the expected same-site reset route", "manual_review", false, {
      manualReviewCode: "password_reset_link_mismatch"
    });
  }
  state.emailLink = resetLink;
  assertScenarioNavigationTargetScope(resetLink, job, "before_password_reset_navigation");
  await page.goto(resetLink, {
    waitUntil: "domcontentloaded",
    timeout: resolveStepTimeout(deadlineAt - Date.now(), 60_000)
  });
  assertCurrentPageSiteScope(page, job, "after_password_reset_navigation");
  await waitForProfileCandidatePage(page, deadlineAt);
  if (!isExactWoWonderPasswordResetUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("WoWonder password reset link left the expected reset route", "manual_review", false, {
      manualReviewCode: "password_reset_redirect_mismatch"
    });
  }
  await solveWoWonderPasswordRecoveryCaptchaIfPresent(page, step.captchaProvider, job, captchaConfig, deadlineAt);

  await assertFormSelectorSubmissionScope(
    page,
    "form#reset-form, form:has(input[type='password'])",
    job,
    "before_password_reset_submit"
  );

  const resetOutcome = await page.evaluate((passwordValue) => {
    const visible = (element: Element) => {
      const html = element as HTMLElement;
      const style = window.getComputedStyle(html);
      const rect = html.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const exactResetForm = document.querySelector("form#reset-form");
    if (exactResetForm instanceof HTMLFormElement) {
      const exactPassword = exactResetForm.querySelector("input#password[name='password']");
      const exactSubmits = Array.from(exactResetForm.querySelectorAll("button[type='submit'], input[type='submit']"))
        .filter(visible);
      if (!(exactPassword instanceof HTMLInputElement)) return "exact_password_missing";
      if (exactSubmits.length !== 1) return "exact_submit_mismatch";
      exactPassword.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(exactPassword, passwordValue);
      else exactPassword.value = passwordValue;
      exactPassword.dispatchEvent(new Event("input", { bubbles: true }));
      exactPassword.dispatchEvent(new Event("change", { bubbles: true }));
      exactResetForm.requestSubmit(exactSubmits[0] as HTMLButtonElement | HTMLInputElement);
      return "submitted";
    }
    const forms = exactResetForm instanceof HTMLFormElement
      ? [exactResetForm]
      : Array.from(document.querySelectorAll("form")).filter(visible) as HTMLFormElement[];
    const candidates = forms.map((form) => ({
      form,
      passwords: (form.id === "reset-form"
        ? Array.from(form.querySelectorAll("input#password[name='password']")).filter((input) => {
            const type = (input.getAttribute("type") ?? "text").toLowerCase();
            return visible(input) && ["text", "password"].includes(type);
          })
        : Array.from(form.querySelectorAll("input[type='password']")).filter(visible)) as HTMLInputElement[]
    })).filter(({ form, passwords }) => {
      if (passwords.length < 1 || passwords.length > 3) return false;
      const text = `${form.id} ${form.className} ${form.getAttribute("action") ?? ""} ${form.textContent ?? ""}`.replace(/\s+/g, " ");
      return /reset|recover|new password|change password|create password/i.test(text) || /reset|recover|password/i.test(window.location.pathname);
    });
    if (candidates.length !== 1) return "form_ambiguous";
    const { form, passwords } = candidates[0];
    const submits = Array.from(form.querySelectorAll("button[type='submit'], input[type='submit']"))
      .filter(visible)
      .filter((control) => /reset|save|change|update|submit/i.test(`${control.textContent ?? ""} ${control.getAttribute("value") ?? ""}`));
    if (submits.length !== 1) return "submit_ambiguous";
    const update = (input: HTMLInputElement) => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(input, passwordValue);
      else input.value = passwordValue;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    passwords.forEach(update);
    form.requestSubmit(submits[0] as HTMLButtonElement | HTMLInputElement);
    return "submitted";
  }, job.siteAccount.password);
  if (resetOutcome !== "submitted") {
    throw new PlaywrightStepError("Exact WoWonder password reset form was not ready", "manual_review", false, {
      manualReviewReason: resetOutcome
    });
  }
  await page.waitForTimeout(Math.min(3_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);

  const welcomeUrl = new URL("/welcome", current).toString();
  assertScenarioNavigationTargetScope(welcomeUrl, job, "before_password_recovery_welcome_navigation");
  await page.goto(welcomeUrl, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(deadlineAt - Date.now(), 30_000) });
  assertCurrentPageSiteScope(page, job, "after_password_recovery_welcome_navigation");
  await waitForProfileCandidatePage(page, deadlineAt);
  let checkpoint = await inspectRegistrationCheckpoint(page);
  const resetKeptAuthenticatedSession =
    isSiteScopedNavigationUrl(page.url(), job.site.domain) &&
    !checkpoint.captchaSelector &&
    !checkpoint.authenticationFailureSignal &&
    !checkpoint.loginForm &&
    !checkpoint.registrationForm;
  if (!resetKeptAuthenticatedSession) {
    const loggedIn = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state, { forceEmailIdentifier: true });
    if (!loggedIn) {
      throw new PlaywrightStepError("WoWonder password recovery did not expose a usable login form", "auth", false);
    }
  }
  if (isExactWoWonderUnusualLoginUrl(page.url(), job.site.domain)) {
    await completeWoWonderUnusualLogin(page, job, deadlineAt);
  }
  checkpoint = await inspectRegistrationCheckpoint(page);
  if (checkpoint.captchaSelector || checkpoint.authenticationFailureSignal || checkpoint.loginForm || checkpoint.registrationForm) {
    throw new PlaywrightStepError("WoWonder recovered credentials did not establish an authenticated session", "auth", false, {
      manualReviewCode: "password_recovery_login_failed"
    });
  }
  if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("WoWonder password recovery left the site scope", "manual_review", false);
  }
  state.authenticatedSession = true;
  state.registrationCompleted = true;
  state.registrationCheckpointUrl = page.url();
}


/**
 * Reuses credentials of the account that completed the earlier registration
 * probe. It is deliberately internal: a mapping schema cannot contain a
 * generic fill or submit action, and CAPTCHA stops the run before credentials
 * are entered.
 */
export async function authenticateWithAssignedCredentials(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "authenticateWithAssignedCredentials" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits,
  captchaConfig?: CaptchaConfig
) {
  const deadlineAt = Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 20_000);
  await dismissCommonOverlays(page, job);
  // A fresh verification may intentionally return to the exact registration
  // page after cookies are cleared. Its CAPTCHA belongs to account creation,
  // not login. Never solve or resubmit that form: continue only through the
  // unique guarded login navigation below.
  let initialCheckpoint = await inspectRegistrationCheckpoint(page);
  const initialPostRegistrationAuth = await analyzeCurrentPostRegistrationAuth(
    page,
    state.registrationUrl ?? state.registrationCheckpointUrl,
    initialCheckpoint,
    job,
    state
  );
  if (initialPostRegistrationAuth.outcome === "authenticated_session_confirmed") {
    state.authenticatedSession = true;
    state.registrationCheckpointUrl = page.url();
    return;
  }
  let captcha = await firstVisibleLocator(page, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR, Math.min(1_000, Math.max(250, deadlineAt - Date.now())));
  if (captcha && !initialCheckpoint.registrationForm && !initialCheckpoint.loginForm) {
    if (!(await openSafeLoginNavigation(page, job, deadlineAt))) {
      throw new PlaywrightStepError("CAPTCHA blocks authenticated mapping", "captcha", false, {
        manualReviewReason: "CAPTCHA detected before authenticated mapping credentials were entered"
      });
    }
    initialCheckpoint = await inspectRegistrationCheckpoint(page);
    captcha = await firstVisibleLocator(page, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR, Math.min(1_000, Math.max(250, deadlineAt - Date.now())));
  }
  if (captcha && !initialCheckpoint.registrationForm) {
    if (!step.allowLoginCaptcha || !initialCheckpoint.loginForm) {
      throw new PlaywrightStepError("CAPTCHA blocks authenticated mapping", "captcha", false, {
        manualReviewReason: "CAPTCHA detected before authenticated mapping credentials were entered"
      });
    }
    await solveExactAuthenticatedLoginCaptcha(page, step.captchaProvider, captchaConfig, deadlineAt);
  }

  // Never let an authenticated mapping submit a registration form. A fresh
  // verification may start on the historical registration URL, so first use
  // an exact internal login route when such a form is still visible.
  let submitted = initialCheckpoint.registrationForm ? false : await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state);
  if (!submitted && step.loginUrl) {
    if (!isExactSameSiteLoginEntryUrl(step.loginUrl, job.site.domain)) {
      throw new PlaywrightStepError("Authenticated mapping login route is unsafe", "manual_review", false, {
        manualReviewReason: "The family-provided login route is not an exact same-site HTTPS /login page"
      });
    }
    assertScenarioNavigationTargetScope(step.loginUrl, job, "before_exact_mapping_login_navigation");
    await page.goto(step.loginUrl, {
      waitUntil: "domcontentloaded",
      timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000)
    });
    assertCurrentPageSiteScope(page, job, "after_exact_mapping_login_navigation");
    await waitForProfileCandidatePage(page, deadlineAt);
    const loginCaptcha = await firstVisibleLocator(page, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR, Math.min(1_000, Math.max(250, deadlineAt - Date.now())));
    if (loginCaptcha) {
      if (!step.allowLoginCaptcha) {
        throw new PlaywrightStepError("CAPTCHA blocks authenticated mapping login", "captcha", false, {
          manualReviewReason: "CAPTCHA detected on the exact family sign-in page before credentials were entered"
        });
      }
      await solveExactAuthenticatedLoginCaptcha(page, step.captchaProvider, captchaConfig, deadlineAt);
    }
    submitted = await attemptExactOssnAssignedCredentialLogin(page, job, deadlineAt);
  }
  if (!submitted && await openSafeLoginNavigation(page, job, deadlineAt)) {
    const loginCaptcha = await firstVisibleLocator(page, AUTHENTICATED_MAPPING_CAPTCHA_SELECTOR, Math.min(1_000, Math.max(250, deadlineAt - Date.now())));
    if (loginCaptcha) {
      if (!step.allowLoginCaptcha) {
        throw new PlaywrightStepError("CAPTCHA blocks authenticated mapping login", "captcha", false, {
          manualReviewReason: "CAPTCHA detected on the observed sign-in page before credentials were entered"
        });
      }
      await solveExactAuthenticatedLoginCaptcha(page, step.captchaProvider, captchaConfig, deadlineAt);
    }
    submitted = await attemptProfileDiscoveryLogin(page, job, undefined, deadlineAt, state);
  }
  if (!submitted) {
    throw new PlaywrightStepError("No usable login form for authenticated mapping", "auth", false, {
      manualReviewReason: "The mapping probe did not find a CAPTCHA-free login form with assigned credentials",
      postRegistrationAuth: state.postRegistrationAuth
    });
  }

  if (await retryAssignedEmailLoginAfterRejectedUsername(page, job, deadlineAt, state)) {
    await waitForProfileCandidatePage(page, deadlineAt);
  }

  if (isExactWoWonderUnusualLoginUrl(page.url(), job.site.domain)) {
    await completeWoWonderUnusualLogin(page, job, deadlineAt);
  }

  await confirmAuthenticatedMappingLogin(page, job, state, deadlineAt);
}
