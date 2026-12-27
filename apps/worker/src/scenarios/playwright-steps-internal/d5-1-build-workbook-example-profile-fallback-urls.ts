import type { WorkerJobPayload } from "../../api-client";
import type { Page, Locator } from "playwright";
import { type PlaywrightLocatorInput, describePlaywrightLocator } from "../semantic-locator";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { relatedProfileExampleUrls, buildPlatformSpecificProfileFallbackUrls, fallbackFillSelector } from "./d2-0-fill-required-registration-text-fields";
import { buildOwnedProfileFallbackUrls, buildOwnedProfileUrlsFromExample, dismissCommonOverlays, assertExactObservedAuthenticatedLoginDocument, assertFormSelectorSubmissionScope } from "./d4-0-build-placement-instruction-submit-urls";
import { buildContextualProfileFallbackUrls, isRelatedProfileCandidateUrl, isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { waitForProfileCandidatePage } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, ExactObservedAuthenticatedLoginContract } from "./d0-0-authenticated-mapping-captcha-selector";
import { resolveStepTimeout, PlaywrightStepError } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { firstVisibleFillableLocatorInRegistrationForm, firstVisibleFillableLocator } from "./d1-2-first-visible-enabled-locator";
import { revealEmailRegistrationForm, isDisabledControl, clickEnabledElementByDom, firstAttachedCheckableLocator, firstVisibleLocator } from "./d0-1-placement-instruction-description-selectors";
import { assertLocatorFormSubmissionScope } from "./d3-0-collect-placement-instruction-candidate-urls";
import { hasExactDleProfileForm } from "./d2-1-parse-exact-observed-authenticated-login-contrac";

export function buildWorkbookExampleProfileFallbackUrls(currentUrl: string, exampleUrls: string[], state: PlaywrightStepState, job: WorkerJobPayload) {
  const candidates = new Set<string>();
  const relatedExamples = relatedProfileExampleUrls(currentUrl, exampleUrls);

  for (const exampleUrl of relatedExamples) {
    for (const candidate of [
      ...buildPlatformSpecificProfileFallbackUrls(exampleUrl),
      ...buildOwnedProfileFallbackUrls(exampleUrl, state, job),
      ...buildOwnedProfileUrlsFromExample(exampleUrl, state, job),
      ...buildContextualProfileFallbackUrls(exampleUrl)
    ]) {
      if (isRelatedProfileCandidateUrl(currentUrl, candidate)) candidates.add(candidate);
    }
  }

  return [...candidates].slice(0, 64);
}


export async function requireFillLocator(
  page: Page,
  selector: PlaywrightLocatorInput,
  valueTemplate: string,
  limits: PlaywrightStepLimits,
  job: WorkerJobPayload
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, 30_000);
  const stringSelector = typeof selector === "string" ? selector : undefined;
  const fallbackSelector = stringSelector ? fallbackFillSelector(valueTemplate, stringSelector) : undefined;
  await dismissCommonOverlays(page, job);
  if (fallbackSelector && stringSelector) {
    const registrationPrimary = await firstVisibleFillableLocatorInRegistrationForm(page, stringSelector);
    if (registrationPrimary) return registrationPrimary;
    const registrationFallback = await firstVisibleFillableLocatorInRegistrationForm(page, fallbackSelector);
    if (registrationFallback) return registrationFallback;
  }
  const primaryProbeMs = fallbackSelector ? Math.min(timeoutMs, 250) : timeoutMs;
  const primary = await firstVisibleFillableLocator(page, selector, primaryProbeMs);
  if (primary) return primary;

  if (fallbackSelector) {
    if (await revealEmailRegistrationForm(page, Math.min(5_000, Math.max(500, timeoutMs - primaryProbeMs)))) {
      const revealedPrimary = stringSelector ? await firstVisibleFillableLocatorInRegistrationForm(page, stringSelector) : null;
      if (revealedPrimary) return revealedPrimary;
      const revealedFallback = await firstVisibleFillableLocatorInRegistrationForm(page, fallbackSelector);
      if (revealedFallback) return revealedFallback;
    }
    const combinedSelector = `${stringSelector}, ${fallbackSelector}`;
    const fallback = await firstVisibleFillableLocator(page, combinedSelector, Math.max(250, timeoutMs - primaryProbeMs));
    if (fallback) return fallback;
  }

  const description = describePlaywrightLocator(selector);
  throw new PlaywrightStepError(`Visible target not found for fill: ${description}`, "manual_review", false, {
    manualReviewCode: "bad_registration_selector",
    manualReviewReason: "Scenario selector did not resolve to a visible element",
    selector: description,
    fallbackSelector,
    action: "fill"
  });
}


export async function clickVisibleLocator(page: Page, locator: Locator, timeoutMs: number, job?: WorkerJobPayload) {
  if (job) await assertLocatorFormSubmissionScope(locator, job, "before_click");
  try {
    await locator.click({ timeout: Math.min(timeoutMs, 10_000) });
    return;
  } catch (firstError) {
    if (await isDisabledControl(locator)) throw firstError;
    await dismissCommonOverlays(page, job);
    try {
      if (job) await assertLocatorFormSubmissionScope(locator, job, "before_click_retry");
      await locator.click({ timeout: Math.min(timeoutMs, 5_000) });
      return;
    } catch (secondError) {
      if (await isDisabledControl(locator)) throw secondError;
      try {
        if (job) await assertLocatorFormSubmissionScope(locator, job, "before_dom_click_fallback");
        await clickEnabledElementByDom(locator);
        return;
      } catch {
        throw secondError;
      }
    }
  }
}


export async function checkLocator(page: Page, selector: PlaywrightLocatorInput, checked: boolean, limits: PlaywrightStepLimits, job: WorkerJobPayload) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, 30_000);
  await dismissCommonOverlays(page, job);
  const attached = await firstAttachedCheckableLocator(page, selector, timeoutMs);

  const visible = await firstVisibleLocator(page, selector, Math.min(timeoutMs, 1_500));
  if (visible) {
    try {
      await assertLocatorFormSubmissionScope(visible, job, "before_check");
      await visible.setChecked(checked, { timeout: Math.min(timeoutMs, 3_000) });
      return;
    } catch {
      // Styled registration checkboxes are often overlaid by labels. Fall back to DOM events below.
    }
  }

  try {
    await assertLocatorFormSubmissionScope(attached, job, "before_check_dom_fallback");
    await attached.evaluate((element, value) => {
      const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : "";
      if (type !== "checkbox" && type !== "radio") {
        throw new Error("Target is not a checkbox or radio input");
      }
      if (type === "radio" && !value) return;
      const input = element as HTMLInputElement;
      input.checked = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, checked);
  } catch (error) {
    const description = describePlaywrightLocator(selector);
    throw new PlaywrightStepError(`Could not check ${description}`, "manual_review", false, {
      manualReviewCode: "bad_registration_selector",
      manualReviewReason: "Scenario checkbox/radio selector could not be checked",
      selector: description,
      action: "check",
      cause: error instanceof Error ? error.message : String(error)
    });
  }
}


/**
 * One strict login submission for a persisted GET-only contract. This path
 * deliberately has no navigation discovery, alternate identifier retry,
 * CAPTCHA solver, or DOM fallback: any mismatch stops before a credential is
 * entered.
 */
export async function attemptExactObservedAssignedCredentialLogin(
  page: Page,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  contract: ExactObservedAuthenticatedLoginContract,
  deadlineAt: number
) {
  const email = job.email?.email?.trim();
  const username = job.registrationIdentity?.username?.trim();
  const password = job.siteAccount?.password;
  const identifier = contract.identifierKind === "email"
    ? email
    : contract.identifierKind === "username"
      ? username
      : username || email;
  if (!identifier || !password || deadlineAt - Date.now() <= 1_000) {
    throw new PlaywrightStepError("Exact authenticated mapping credentials are unavailable", "auth", false, {
      manualReviewReason: "The persisted exact login contract requires the assigned identifier and site-account password"
    });
  }

  const timeoutMs = resolveStepTimeout(deadlineAt - Date.now(), 10_000);
  await assertExactObservedAuthenticatedLoginDocument(page, job, contract, "before_exact_observed_login_identifier_fill");
  await page.locator(contract.identifierSelector).fill(identifier, { timeout: timeoutMs });
  await assertExactObservedAuthenticatedLoginDocument(page, job, contract, "before_exact_observed_login_password_fill");
  await page.locator(contract.passwordSelector).fill(password, { timeout: timeoutMs });
  await assertExactObservedAuthenticatedLoginDocument(page, job, contract, "before_exact_observed_login_submit");
  await page.locator(contract.submitSelector).click({ timeout: timeoutMs });
  await page.waitForTimeout(Math.min(2_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  await waitForProfileCandidatePage(page, deadlineAt);
  state.authenticatedSession = false;
}


/**
 * OSSN login forms use a same-site POST action, but several installations
 * reject a programmatic form.requestSubmit() with a 406. Keep this path
 * intentionally narrow: verify the complete public login contract and use a
 * real Playwright click on its unique Login submit control.
 */
export async function attemptExactOssnAssignedCredentialLogin(
  page: Page,
  job: WorkerJobPayload,
  deadlineAt: number
) {
  const username = job.registrationIdentity?.username?.trim();
  const password = job.siteAccount?.password;
  if (!username || !password || deadlineAt - Date.now() <= 1_000) {
    throw new PlaywrightStepError("OSSN authenticated mapping credentials are unavailable", "auth", false, {
      manualReviewReason: "The exact OSSN login adapter requires the registered username and site-account password"
    });
  }
  await assertFormSelectorSubmissionScope(page, "form#ossn-login", job, "before_exact_ossn_login_submit");
  const contract = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form#ossn-login"));
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return false;
    const form = forms[0];
    let action: URL;
    try {
      action = new URL(form.action || location.href, location.href);
    } catch {
      return false;
    }
    const segments = action.pathname.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment).toLowerCase());
    if (action.origin !== location.origin || segments.slice(-3).join("/") !== "action/user/login") return false;
    const exact = (selector: string) => form.querySelectorAll(selector).length === 1;
    return exact("input[name='ossn_ts'][type='hidden']") &&
      exact("input[name='ossn_token'][type='hidden']") &&
      exact("input[name='username'][type='text']") &&
      exact("input[name='password'][type='password']") &&
      exact("input[type='submit']");
  }).catch(() => false);
  if (!contract) {
    throw new PlaywrightStepError("OSSN login contract changed", "manual_review", false, {
      manualReviewCode: "ossn_login_contract_mismatch",
      manualReviewReason: "Expected one same-site OSSN login form with CSRF token, username, password and submit controls"
    });
  }

  const timeoutMs = resolveStepTimeout(deadlineAt - Date.now(), 10_000);
  await page.locator("form#ossn-login input[name='username'][type='text']").fill(username, { timeout: timeoutMs });
  await page.locator("form#ossn-login input[name='password'][type='password']").fill(password, { timeout: timeoutMs });
  await page.locator("form#ossn-login input[type='submit']").click({ timeout: timeoutMs });
  await page.waitForTimeout(Math.min(2_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  await waitForProfileCandidatePage(page, deadlineAt);
  return true;
}


export async function acceptDleRegistrationRulesIfPresent(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "acceptDleRegistrationRulesIfPresent" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  await assertFormSelectorSubmissionScope(
    page,
    "form#registration[name='registration']",
    job,
    "before_dle_registration_rules_submit"
  );
  const result = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form#registration[name='registration']"))
      .filter((form) => form.querySelector("input[name='dle_rules_accept'][value='yes']"));
    if (forms.length === 0) return "absent";
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return "ambiguous";
    const form = forms[0];
    const rules = form.querySelectorAll("input[name='dle_rules_accept'][value='yes']");
    const submits = form.querySelectorAll("button[type='submit'], input[type='submit']");
    if (rules.length !== 1 || submits.length !== 1) return "contract_mismatch";
    const rule = rules[0];
    if (rule instanceof HTMLInputElement && ["checkbox", "radio"].includes(rule.type)) rule.checked = true;
    const submit = submits[0];
    if (!(submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement)) return "contract_mismatch";
    form.requestSubmit(submit);
    return "submitted";
  });
  if (result === "absent") return;
  if (result !== "submitted") {
    throw new PlaywrightStepError("DLE registration rules contract is not exact", "manual_review", false, {
      manualReviewCode: "dle_registration_rules_contract_mismatch",
      manualReviewReason: result
    });
  }
  await page.waitForTimeout(Math.min(resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000), 1_000));
}


export async function submitDleRegistration(page: Page, job: WorkerJobPayload) {
  await assertFormSelectorSubmissionScope(
    page,
    "form#registration[name='registration']",
    job,
    "before_dle_registration_submit"
  );
  const result = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form#registration[name='registration']"));
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return "form_mismatch";
    const form = forms[0];
    const required = [
      "input[name='name']",
      "input[name='password1'][type='password']",
      "input[name='password2'][type='password']",
      "input[name='email']"
    ];
    if (!required.every((selector) => form.querySelectorAll(selector).length === 1)) return "field_mismatch";
    if (form.querySelector("input[name='dle_rules_accept']")) return "rules_form_still_present";
    const submits = form.querySelectorAll(
      "button[name='submit'][type='submit'], input[name='submit'][type='submit'], input[name='submit'][type='image']"
    );
    if (submits.length !== 1) return "submit_mismatch";
    const submit = submits[0];
    if (!(submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement)) return "submit_mismatch";
    form.requestSubmit(submit);
    return "submitted";
  });
  if (result !== "submitted") {
    throw new PlaywrightStepError("DLE registration submit contract is not exact", "manual_review", false, {
      manualReviewCode: "dle_registration_submit_contract_mismatch",
      manualReviewReason: result
    });
  }
}


export async function submitDleProfile(
  page: Page,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits,
  requestedTimeoutMs?: number
) {
  if (!state.authenticatedSession || !(await hasExactDleProfileForm(page, job))) {
    throw new PlaywrightStepError("DLE profile submit requires the exact authenticated owner form", "auth", false);
  }
  await assertFormSelectorSubmissionScope(
    page,
    "form#userinfo[name='userinfo']",
    job,
    "before_dle_profile_submit"
  );
  const result = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form#userinfo[name='userinfo']"));
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return "form_mismatch";
    const form = forms[0];
    const submits = form.querySelectorAll(
      "button[name='submit'][type='submit'], input[name='submit'][type='submit'], input[name='submit'][type='image']"
    );
    if (submits.length !== 1) return "submit_mismatch";
    const submit = submits[0];
    if (!(submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement)) return "submit_mismatch";
    form.requestSubmit(submit);
    return "submitted";
  });
  if (result !== "submitted") {
    throw new PlaywrightStepError("DLE profile submit contract is not exact", "manual_review", false, {
      manualReviewCode: "dle_profile_submit_contract_mismatch",
      manualReviewReason: result
    });
  }
  const deadlineAt = Date.now() + resolveStepTimeout(limits.remainingMs, requestedTimeoutMs ?? 15_000);
  await waitForProfileCandidatePage(page, deadlineAt);
  if (!isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("DLE profile save left the site scope", "manual_review", false);
  }
}
