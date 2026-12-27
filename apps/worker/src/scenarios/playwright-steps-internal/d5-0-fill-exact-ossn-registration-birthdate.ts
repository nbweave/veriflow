import type { Page } from "playwright";
import type { WorkerJobPayload } from "../../api-client";
import { assertFormSelectorSubmissionScope, buildOwnedPublicProfileFallbackUrls, buildOwnedPublicPlacementUrlsFromExamples, dismissCommonOverlays } from "./d4-0-build-placement-instruction-submit-urls";
import { PlaywrightStepError, resolveStepTimeout, buildJobIdSuffix } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { isLikelyPublicPlacementUrl } from "./d1-0-playwright-scenario-step";
import type { PlaywrightScenarioStep, PlaywrightStepState } from "./d1-0-playwright-scenario-step";
import { solveMybbSimpleSecurityArithmeticQuestion, waitForProfileCandidatePage } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepLimits, RegistrationRepairResult } from "./d0-0-authenticated-mapping-captcha-selector";
import { requireVisibleLocator } from "./d1-2-first-visible-enabled-locator";
import { assertLocatorFormSubmissionScope, examplePublicPathHints, buildPublicProfileUrlsFromCurrentUrl, assertCurrentPageSiteScope } from "./d3-0-collect-placement-instruction-candidate-urls";
import { uniqueStrings } from "./d0-1-placement-instruction-description-selectors";
import { isRelatedProfileCandidateUrl, isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { buildUniqueUsername, buildUniqueProfileName } from "./d2-1-parse-exact-observed-authenticated-login-contrac";
import { assertScenarioNavigationTargetScope } from "./d2-0-fill-required-registration-text-fields";

export async function fillExactOssnRegistrationBirthdate(
  page: Page,
  value: "01/01/1990",
  job: WorkerJobPayload
) {
  const formSelector = "form#ossn-home-signup";
  await assertFormSelectorSubmissionScope(page, formSelector, job, "before_ossn_birthdate_fill");
  const result = await page.evaluate((birthdate) => {
    const forms = Array.from(document.querySelectorAll("form#ossn-home-signup"));
    if (forms.length !== 1 || !(forms[0] instanceof HTMLFormElement)) return "form_mismatch";
    const form = forms[0];
    try {
      const action = new URL(form.action, location.href);
      const actionPath = `/${action.pathname.split("/").filter(Boolean).join("/")}`.toLowerCase();
      if (action.origin !== location.origin || !actionPath.endsWith("/action/user/register")) return "action_mismatch";
    } catch {
      return "action_mismatch";
    }
    const exact = (selector: string) => form.querySelectorAll(selector).length === 1;
    if (![
      "input[name='firstname']",
      "input[name='lastname']",
      "input[name='email']",
      "input[name='email_re']",
      "input[name='username']",
      "input[name='password'][type='password']",
      "input[name='gender'][type='radio'][value='male']",
      "input[name='gender'][type='radio'][value='female']",
      "input#ossn-submit-button[type='submit']"
    ].every(exact)) return "field_mismatch";
    const fields = form.querySelectorAll("input[name='birthdate'][type='text'][readonly]");
    if (fields.length !== 1 || !(fields[0] instanceof HTMLInputElement)) return "birthdate_mismatch";
    const field = fields[0];
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (nativeSetter) nativeSetter.call(field, birthdate);
    else field.value = birthdate;
    for (const type of ["input", "change"]) {
      const event = document.createEvent("Event");
      event.initEvent(type, true, false);
      field.dispatchEvent(event);
    }
    return field.value === birthdate ? "filled" : "fill_failed";
  }, value);
  if (result !== "filled") {
    throw new PlaywrightStepError("OSSN registration contract changed before birthdate fill", "manual_review", false, {
      manualReviewCode: "ossn_registration_contract_mismatch",
      manualReviewReason: result
    });
  }
}


/**
 * MyBB's agreement is not account creation. It is nevertheless a stateful
 * transition, so accept it only when the exact stock agreement is on the
 * current same-site page. Then prove the exact do_register form before later
 * steps are allowed to fill credentials or solve a CAPTCHA.
 */
export async function completeMybbRegistrationAgreement(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "completeMybbRegistrationAgreement" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  const agreementSelector = "form[action='member.php']:has(input[name='action'][value='register'])";
  await assertFormSelectorSubmissionScope(page, agreementSelector, job, "before_mybb_agreement_submit");
  const agreementResult = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form[action='member.php']"));
    const matching = forms.filter((form) =>
      form.querySelectorAll("input[name='action'][type='hidden'][value='register']").length === 1 &&
      form.querySelectorAll("input[name='agree'][type='submit']").length === 1
    );
    if (matching.length !== 1 || !(matching[0] instanceof HTMLFormElement)) return "agreement_form_mismatch";
    const form = matching[0];
    let action: URL;
    try {
      action = new URL(form.getAttribute("action") ?? "", location.href);
    } catch {
      return "agreement_action_invalid";
    }
    if (action.origin !== location.origin || action.pathname !== location.pathname || action.search || action.hash) {
      return "agreement_action_mismatch";
    }
    const submit = form.querySelector("input[name='agree'][type='submit']");
    if (!(submit instanceof HTMLInputElement)) return "agreement_submit_mismatch";
    form.requestSubmit(submit);
    return "submitted";
  });
  if (agreementResult !== "submitted") {
    throw new PlaywrightStepError("MyBB agreement contract is not exact", "manual_review", false, {
      manualReviewCode: "mybb_agreement_contract_mismatch",
      manualReviewReason: agreementResult
    });
  }

  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 30_000);
  await page.locator("form[action='member.php']:has(input[name='action'][value='do_register'])").waitFor({
    state: "visible",
    timeout: timeoutMs
  });
  const registrationResult = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form[action='member.php']"));
    const matching = forms.filter((form) => form.querySelectorAll("input[name='action'][type='hidden'][value='do_register']").length === 1);
    if (matching.length !== 1 || !(matching[0] instanceof HTMLFormElement)) return "registration_form_mismatch";
    const form = matching[0];
    let action: URL;
    try {
      action = new URL(form.getAttribute("action") ?? "", location.href);
    } catch {
      return "registration_action_invalid";
    }
    if (action.origin !== location.origin || action.pathname !== location.pathname || action.search || action.hash) {
      return "registration_action_mismatch";
    }
    const exact = (selector: string) => form.querySelectorAll(selector).length === 1;
    if (![
      "input[name='username']:not([type]), input[name='username'][type='text']",
      "input[name='email'][type='email'], input[name='email'][type='text']",
      "input[name='email2'][type='email'], input[name='email2'][type='text']",
      "input[name='password'][type='password']",
      "input[name='password2'][type='password']",
      "img[src*='captcha.php?action=regimage']",
      "input[name='imagestring']",
      "input[name='regsubmit'][type='submit']"
    ].every(exact)) return "registration_field_mismatch";
    const knownRequired = new Set([
      "action", "regcheck", "postkey", "my_post_key", "imagestring", "username", "email", "email2", "password", "password2", "regsubmit"
    ]);
    const unknownRequired = Array.from(form.querySelectorAll("input[required], select[required], textarea[required]"))
      .filter((element) => !knownRequired.has(element.getAttribute("name") ?? ""));
    // A single required free-text field is deferred to the next exact MyBB
    // action, which reads its visible label/context and accepts only bounded
    // arithmetic. Any other required control remains fail-closed here.
    const deferredSimpleQuestion = unknownRequired.length === 1 &&
      unknownRequired[0] instanceof HTMLInputElement &&
      ["text", "search", ""].includes(unknownRequired[0].type.toLowerCase());
    return unknownRequired.length > 0 && !deferredSimpleQuestion ? "unknown_required_control" : "ready";
  });
  if (registrationResult !== "ready") {
    throw new PlaywrightStepError("MyBB registration form changed after agreement", "manual_review", false, {
      manualReviewCode: "mybb_registration_contract_mismatch",
      manualReviewReason: registrationResult
    });
  }
}


export async function answerMybbSimpleSecurityQuestion(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "answerMybbSimpleSecurityQuestion" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  const formSelector = "form[action='member.php']:has(input[name='action'][value='do_register'])";
  await assertFormSelectorSubmissionScope(page, formSelector, job, "before_mybb_security_question_fill");
  const question = await page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("form[action='member.php']"));
    const matching = forms.filter((form) => form.querySelectorAll("input[name='action'][type='hidden'][value='do_register']").length === 1);
    if (matching.length !== 1 || !(matching[0] instanceof HTMLFormElement)) return { status: "form_mismatch" };
    const form = matching[0];
    const known = new Set(["action", "regcheck", "postkey", "my_post_key", "imagestring", "username", "email", "email2", "password", "password2", "regsubmit"]);
    const candidates = Array.from(form.querySelectorAll("input"))
      .filter((element) => element instanceof HTMLInputElement)
      .filter((element) => !known.has(element.name) && !element.disabled && !element.readOnly)
      .filter((element) => ["text", "search", ""].includes(element.type.toLowerCase()))
      .map((element) => {
        const id = element.id.trim();
        const labels = id
          ? Array.from(document.querySelectorAll("label")).filter((label) => label.htmlFor === id).map((label) => label.textContent ?? "")
          : [];
        const nearby = element.closest("dd, td, li, p, .formbit_field, .formbit, .row")?.textContent ?? element.parentElement?.textContent ?? "";
        const context = [...labels, nearby, element.getAttribute("aria-label") ?? "", element.placeholder ?? ""].join(" ").replace(/\s+/g, " ").trim();
        const hinted = /security|question|answer|math|human|verify|captcha|(?:what\s+(?:is|does)|calculate|solve)\s+\d{1,3}\s*(?:\+|-|\*|x|×|\/|÷|plus|minus|times|multiplied by|divided by)/i
          .test(`${element.name} ${element.id} ${context}`);
        return { element, context, hinted };
      })
      .filter(({ element, hinted }) => element.required || hinted);
    if (candidates.length === 0) return { status: "no_question" };
    if (candidates.length !== 1) return { status: "ambiguous_question" };
    const candidate = candidates[0]!;
    const selector = candidate.element.id && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(candidate.element.id)
      ? `#${candidate.element.id}`
      : /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(candidate.element.name)
        ? `input[name='${candidate.element.name}']`
        : null;
    return selector ? { status: "question", selector, context: candidate.context } : { status: "unsupported_selector" };
  });
  if (question.status === "no_question") return;
  if (question.status !== "question" || typeof question.selector !== "string" || typeof question.context !== "string") {
    throw new PlaywrightStepError("MyBB security question is unsupported or ambiguous", "manual_review", false, {
      manualReviewCode: "mybb_security_question_unsupported",
      manualReviewReason: question.status
    });
  }
  const answer = solveMybbSimpleSecurityArithmeticQuestion(question.context);
  if (!answer) {
    throw new PlaywrightStepError("MyBB security question is unsupported or ambiguous", "manual_review", false, {
      manualReviewCode: "mybb_security_question_unsupported",
      manualReviewReason: "non_simple_arithmetic_question"
    });
  }
  const field = await requireVisibleLocator(
    page,
    question.selector,
    { remainingMs: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000) },
    "answerMybbSimpleSecurityQuestion"
  );
  await assertLocatorFormSubmissionScope(field, job, "before_mybb_security_question_fill");
  await field.fill(answer);
}


export async function collectPublicPlacementCandidateUrls(
  page: Page,
  currentUrl: string,
  state: PlaywrightStepState,
  job: WorkerJobPayload,
  exampleUrls: string[] = []
) {
  const pathHints = examplePublicPathHints(currentUrl, exampleUrls);
  const linkedUrls = await page
    .locator("a[href]")
    .evaluateAll((links, input) => {
      const seen = new Set<string>();
      const result: string[] = [];
      const current = new URL(window.location.href);
      const hints = Array.isArray(input?.pathHints) ? input.pathHints : [];
      for (const link of links) {
        const href = link.getAttribute("href");
        if (!href) continue;
        const text = `${href} ${link.textContent ?? ""} ${link.getAttribute("aria-label") ?? ""} ${link.id ?? ""} ${link.className ?? ""}`.toLowerCase();
        if (/support|help|privacy|terms|login|signin|oauth|authorize|logout|delete|edit|settings|preferences|dashboard|admin|submit/.test(text)) {
          continue;
        }
        try {
          const url = new URL(href, window.location.href);
          if (url.hostname !== current.hostname) continue;
          const normalizedPath = `${url.pathname.replace(/\/+$/, "")}/`.toLowerCase();
          const matchesExamplePath = hints.some((hint) => normalizedPath.startsWith(String(hint).toLowerCase()));
          if (
            !matchesExamplePath &&
            !/view|preview|public|profile|permalink|published|live|open|share|visit|post|article|blog|story|read|page|listing|details|member|user|author|\/u\/|\/users?\//.test(
              text
            )
          ) {
            continue;
          }
          const normalized = url.toString();
          if (!seen.has(normalized)) {
            seen.add(normalized);
            result.push(normalized);
          }
        } catch {
          // Ignore invalid hrefs.
        }
      }
      return result.slice(0, 16);
    }, { pathHints })
    .catch(() => []);

  return uniqueStrings([
    ...linkedUrls,
    ...buildPublicProfileUrlsFromCurrentUrl(currentUrl),
    ...buildOwnedPublicProfileFallbackUrls(currentUrl, state, job),
    ...buildOwnedPublicPlacementUrlsFromExamples(currentUrl, exampleUrls, state, job)
  ])
    .filter((url) => isRelatedProfileCandidateUrl(currentUrl, url) && isLikelyPublicPlacementUrl(url))
    .slice(0, 32);
}


export async function attemptProfileDiscoveryLogin(
  page: Page,
  job: WorkerJobPayload,
  retryUrl: string | undefined,
  deadlineAt: number,
  state: PlaywrightStepState = {},
  options: { forceEmailIdentifier?: boolean } = {}
): Promise<boolean> {
  const emailIdentifier = job.email?.email?.trim();
  const usernameIdentifier = options.forceEmailIdentifier
    ? emailIdentifier
    : job.registrationIdentity?.username ?? state.assignedUsername ?? buildUniqueUsername(state, buildJobIdSuffix(job.id));
  const password = job.siteAccount?.password;
  if (!emailIdentifier || !password || deadlineAt - Date.now() <= 500) return false;
  assertCurrentPageSiteScope(page, job, "before_assigned_credential_submit");
  await assertFormSelectorSubmissionScope(
    page,
    "form:has(input[type='password'])",
    job,
    "before_assigned_credential_submit"
  );

  const submitted = await page
    .evaluate(
      ({ emailValue, usernameValue, passwordValue }) => {
        const passwordInputs = Array.from(document.querySelectorAll("form input[type='password']")) as HTMLInputElement[];
        for (const passwordInput of passwordInputs) {
          const form = passwordInput.closest("form") as HTMLFormElement | null;
          if (!form || passwordInput.disabled || passwordInput.readOnly) continue;
          if (form.querySelector("[name*='captcha' i], [id*='captcha' i], .captcha, .cf-turnstile, [name='cf-turnstile-response']")) continue;

          const identifierInput = form.querySelector(
            "input[type='email'], input[autocomplete='email'], input[autocomplete='username'], input[name='alias'], input[id='alias'], input[name*='email' i], input[id*='email' i], input[name*='login' i], input[id*='login' i], input[name*='user' i], input[id*='user' i]"
          ) as HTMLInputElement | null;
          if (!identifierInput || identifierInput.disabled || identifierInput.readOnly || identifierInput.type === "hidden") continue;

          const identity = `${identifierInput.type} ${identifierInput.name} ${identifierInput.id} ${identifierInput.autocomplete}`.toLowerCase();
          const identifierValue = /email|mail/.test(identity) ? emailValue : usernameValue || emailValue;

          const update = (input: HTMLInputElement, value: string) => {
            input.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
            if (nativeSetter) nativeSetter.call(input, value);
            else input.value = value;
            for (const type of ["input", "change"]) {
              const event = document.createEvent("Event");
              event.initEvent(type, true, false);
              input.dispatchEvent(event);
            }
          };
          update(identifierInput, identifierValue);
          update(passwordInput, passwordValue);

          const submit = form.querySelector(
            "button[type='submit'], input[type='submit'], input[type='image'][name*='sign' i], input[type='image'][id*='sign' i], input[type='image'][name*='login' i], button[name*='login' i], button[name='submit'], input[name='submit']"
          ) as HTMLButtonElement | HTMLInputElement | null;
          if (submit?.disabled) continue;
          if (typeof form.requestSubmit === "function") {
            form.requestSubmit(submit ?? undefined);
          } else if (submit) {
            submit.click();
          } else {
            form.submit();
          }
          return true;
        }
        return false;
      },
      { emailValue: emailIdentifier, usernameValue: usernameIdentifier, passwordValue: password }
    )
    .catch(() => false);
  if (!submitted) return false;

  await page.waitForTimeout(Math.min(2_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  if (deadlineAt - Date.now() <= 250) return true;
  // Registration and fresh-session checks start on the login page itself. In
  // that case the post-submit redirect is the authentication evidence; going
  // straight back to /login can render another login form even with a valid
  // session and creates a false failure. Profile discovery still supplies its
  // protected retry URL and keeps the historical behavior below.
  if (!retryUrl) {
    await waitForProfileCandidatePage(page, deadlineAt);
    return true;
  }
  assertScenarioNavigationTargetScope(retryUrl, job, "before_profile_login_retry_navigation");
  await page
    .goto(retryUrl, { waitUntil: "domcontentloaded", timeout: resolveStepTimeout(deadlineAt - Date.now(), 10_000) })
    .catch(() => undefined);
  await waitForProfileCandidatePage(page, deadlineAt);
  return true;
}


/**
 * Runs one bounded registration-only repair when the live form exposes extra
 * identity fields that were absent from intake. Phone, URL/profile/content,
 * CAPTCHA, OTP, and marketing fields are deliberately excluded.
 */
export async function attemptSafeRegistrationRepair(
  page: Page,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  deadlineAt: number
): Promise<RegistrationRepairResult> {
  const empty = (): RegistrationRepairResult => ({
    attempted: false,
    changed: false,
    submitted: false,
    filledFields: [],
    selectedFields: [],
    checkedFields: [],
    blockedFields: []
  });
  if (!job.email?.email || !job.siteAccount?.password || deadlineAt - Date.now() <= 1_000) return empty();
  assertCurrentPageSiteScope(page, job, "before_registration_repair_credentials");
  await assertFormSelectorSubmissionScope(
    page,
    "form:has(input[type='password'])",
    job,
    "before_registration_repair_credentials"
  );

  await dismissCommonOverlays(page, job);
  const suffix = buildJobIdSuffix(job.id);
  const profileName = buildUniqueProfileName(state, suffix);
  const username = state.assignedUsername ?? job.registrationIdentity?.username ?? buildUniqueUsername(state, suffix);
  const nameParts = profileName.split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || "Alex";
  const lastName = nameParts.slice(1).join(" ") || "Morgan";

  const repaired = await page.evaluate(
    ({ emailValue, passwordValue, usernameValue, profileNameValue, firstNameValue, lastNameValue }) => {
      const result: RegistrationRepairResult = {
        attempted: false,
        changed: false,
        submitted: false,
        filledFields: [],
        selectedFields: [],
        checkedFields: [],
        blockedFields: []
      };
      const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
      const isVisible = (element: Element) => {
        const html = element as HTMLElement;
        const style = window.getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      const contextFor = (element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => {
        const labels = element.labels
          ? Array.from(element.labels).map((label) => label.textContent ?? "").join(" ")
          : element.closest("label")?.textContent ?? "";
        return normalize([
          element.name,
          element.id,
          element.getAttribute("placeholder"),
          element.getAttribute("autocomplete"),
          element.getAttribute("aria-label"),
          labels
        ].filter(Boolean).join(" ")).toLowerCase();
      };
      const dispatchFormEvent = (element: Element, type: string) => {
        try {
          const event = document.createEvent("Event");
          event.initEvent(type, true, false);
          element.dispatchEvent(event);
        } catch {
          // Some legacy pages replace global Event/InputEvent constructors.
        }
      };

      const forms = (Array.from(document.querySelectorAll("form")) as HTMLFormElement[]).filter(isVisible);
      const scored = forms.map((form) => {
        const identity = normalize(`${form.action} ${form.id} ${form.name} ${form.className}`).toLowerCase();
        const controls = normalize(Array.from(form.querySelectorAll("button, input[type='submit']"))
          .map((control) => `${control.textContent ?? ""} ${control.getAttribute("value") ?? ""}`)
          .join(" ")).toLowerCase();
        const registrationSignal = /sign.?up|register|registration|join|create.?account|create.?user|new.?account|\/signup/.test(`${identity} ${controls}`);
        const loginOnly = /log.?in|sign.?in|authenticate/.test(`${identity} ${controls}`) && !registrationSignal;
        return {
          form,
          score: (registrationSignal ? 10 : 0) + form.querySelectorAll("input[type='password']").length * 2 - (loginOnly ? 12 : 0)
        };
      }).sort((left, right) => right.score - left.score);
      const form = scored[0]?.score >= 8 ? scored[0].form : null;
      // This repair runs only after the checkpoint has found a concrete
      // validation problem. A CAPTCHA widget may coexist with missing identity
      // fields, so its presence must not suppress the bounded field repair.
      if (!form) return result;
      result.attempted = true;

      const setValue = (field: HTMLInputElement | HTMLTextAreaElement, value: string, context: string) => {
        if (!value || field.value.trim()) return;
        const maxLength = field.maxLength > 0 ? field.maxLength : value.length;
        const constrained = value.slice(0, maxLength);
        try {
          field.focus();
          const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          if (nativeSetter) nativeSetter.call(field, constrained);
          else field.value = constrained;
          // Older platforms such as MooTools replace window.InputEvent with an
          // incompatible constructor. A standard bubbling Event updates these
          // forms and modern reactive forms without invoking that override.
          dispatchFormEvent(field, "input");
          dispatchFormEvent(field, "change");
          result.changed = true;
          result.filledFields.push(context.slice(0, 120));
        } catch {
          // One legacy control must not abort repairs for the other fields.
        }
      };

      const fields = Array.from(form.querySelectorAll("input, textarea")) as Array<HTMLInputElement | HTMLTextAreaElement>;
      for (const field of fields.slice(0, 40)) {
        if (!isVisible(field) || field.disabled) continue;
        const context = contextFor(field);
        const inputType = field instanceof HTMLInputElement ? field.type.toLowerCase() : "textarea";
        const isBirthField = inputType === "date" || /birth|birthday|date of birth|geburt/.test(context);
        if (field.readOnly && !isBirthField) continue;
        if (["hidden", "submit", "button", "reset", "image", "file"].includes(inputType)) continue;
        if (/captcha|security|verification.?code|otp|one.?time|phone|mobile|telephone|t[eé]l[eé]phone|telefon|電話|携帯/.test(context)) {
          if (!field.value.trim() && (field.required || field.matches(":invalid"))) result.blockedFields.push(context.slice(0, 120));
          continue;
        }
        if (/website|url|link|twitter|facebook|instagram|social|bio|about|description|newsletter|marketing|promo/.test(context)) continue;

        if (inputType === "checkbox") {
          const checkbox = field as HTMLInputElement;
          if (!checkbox.checked && !/newsletter|marketing|promo|contact/.test(context) && (checkbox.required || /terms|privacy|condition|agree|consent|policy|utilisation|利用規約|同意/.test(context))) {
            checkbox.click();
            result.changed = true;
            result.checkedFields.push(context.slice(0, 120));
          }
          continue;
        }
        if (inputType === "radio" || field.value.trim()) continue;
        if (inputType === "email" || /e-?mail|mail address/.test(context)) {
          setValue(field, emailValue, context);
        } else if (inputType === "password" || /password|passwort|mot de passe|密码/.test(context)) {
          setValue(field, passwordValue, context);
        } else if (/user.?name|nickname|screen.?name|\blogin\b|昵称|ニックネーム/.test(context)) {
          setValue(field, usernameValue, context);
        } else if (/first.?name|given.?name|pr[eé]nom/.test(context)) {
          setValue(field, firstNameValue, context);
        } else if (/last.?name|family.?name|surname|nom de famille/.test(context)) {
          setValue(field, lastNameValue, context);
        } else if (isBirthField) {
          setValue(field, inputType === "date" ? "1990-01-01" : "01/01/1990", context);
        } else if (/full.?name|display.?name|(^|\s)name(\s|$)|nom|名字|姓名/.test(context)) {
          setValue(field, profileNameValue, context);
        } else if (field.required || field.matches(":invalid") || field.getAttribute("aria-invalid") === "true") {
          setValue(field, profileNameValue, context);
        }
      }

      const selects = Array.from(form.querySelectorAll("select")) as HTMLSelectElement[];
      for (const select of selects.slice(0, 12)) {
        if (!isVisible(select) || select.disabled) continue;
        const currentOption = select.selectedOptions[0];
        const currentValue = select.value.trim();
        const hasMeaningfulValue = Boolean(currentValue && currentValue !== "0" && normalize(currentOption?.textContent));
        if (hasMeaningfulValue) continue;
        const context = contextFor(select);
        if (/newsletter|marketing|promo/.test(context)) continue;
        if (!(select.required || /gender|sex|state|canton|country|region|birth|birthday|day|month|year|genre|性别|性別/.test(context))) continue;
        const available = Array.from(select.options).filter((option) => !option.disabled && option.value.trim());
        if (!available.length) continue;
        const preferred = /year/.test(context)
          ? available.find((option) => /1990/.test(`${option.value} ${option.text}`))
          : /month/.test(context)
            ? available.find((option) => /^(?:1|01|jan|january)$/i.test(normalize(option.value)) || /january|janvier/i.test(option.text))
            : /day/.test(context)
              ? available.find((option) => /^(?:1|01)$/.test(normalize(option.value)))
              : /gender|sex|genre|性别|性別/.test(context)
                ? available.find((option) => /female|other|woman|femme|weiblich|女性|女|^(?:f|2)$/i.test(normalize(`${option.value} ${option.text}`)))
                : undefined;
        select.value = (preferred ?? available[0]).value;
        dispatchFormEvent(select, "input");
        dispatchFormEvent(select, "change");
        result.changed = true;
        result.selectedFields.push(context.slice(0, 120));
      }

      const radios = Array.from(form.querySelectorAll("input[type='radio']")) as HTMLInputElement[];
      const radioGroups = new Map<string, HTMLInputElement[]>();
      for (const radio of radios) {
        if (!isVisible(radio) || radio.disabled || !radio.name) continue;
        const group = radioGroups.get(radio.name) ?? [];
        group.push(radio);
        radioGroups.set(radio.name, group);
      }
      for (const [name, group] of radioGroups) {
        if (group.some((radio) => radio.checked)) continue;
        const context = contextFor(group[0]);
        if (!(group.some((radio) => radio.required) || /gender|sex|genre|性别|性別/.test(`${name} ${context}`))) continue;
        group[0].click();
        result.changed = true;
        result.checkedFields.push(`${name} ${context}`.slice(0, 120));
      }

      if (result.blockedFields.length > 0) return result;
      const controls = Array.from(form.querySelectorAll("button, input[type='submit'], input[type='button']")) as Array<HTMLButtonElement | HTMLInputElement>;
      const submit = controls.find((control) => {
        if (!isVisible(control) || control.disabled) return false;
        const text = normalize(`${control.textContent ?? ""} ${control.value ?? ""} ${control.name ?? ""}`).toLowerCase();
        return control.type === "submit" || /register|sign.?up|create|join|continue|next|save|submit|start/.test(text);
      });
      if (!submit) return result;
      submit.click();
      result.submitted = true;
      return result;
    },
    {
      emailValue: job.email.email,
      passwordValue: job.siteAccount.password,
      usernameValue: username,
      profileNameValue: profileName,
      firstNameValue: firstName,
      lastNameValue: lastName
    }
  ).catch(() => empty());

  if (repaired.filledFields.some((field) => /user.?name|nickname|\blogin\b/i.test(field))) state.assignedUsername = username;
  if (repaired.submitted) {
    await page.waitForTimeout(Math.min(3_000, Math.max(250, deadlineAt - Date.now()))).catch(() => undefined);
  }
  return repaired;
}


/**
 * Some WoWonder themes keep the real publisher control hidden while exposing
 * the composer through a modal. Trigger only the platform's exact Share
 * control after proving that the same form contains this job's target URL and
 * no CAPTCHA challenge. This intentionally does not fall back to a generic
 * hidden-element click.
 */
export async function submitWoWonderFeedPost(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "submitWoWonderFeedPost" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 20_000);
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const submitLabel = step.submitLabel ?? "Share";
  await assertFormSelectorSubmissionScope(
    page,
    "form#publisher-box-focus",
    job,
    "before_wowonder_feed_submit"
  );
  const outcome = await page.evaluate(({ expectedUrl, expectedLabel }) => {
    const form = document.querySelector("form#publisher-box-focus");
    if (!(form instanceof HTMLFormElement)) return "form_missing";
    if (form.querySelector("iframe[src*='captcha'], .captcha, .g-recaptcha, .h-captcha, .cf-turnstile")) {
      return "captcha_present";
    }

    const textarea = form.querySelector("textarea[name='postText']");
    if (!(textarea instanceof HTMLTextAreaElement) || !textarea.value.includes(expectedUrl)) {
      return "target_missing";
    }

    const button = form.querySelector("button#publisher-button");
    if (!(button instanceof HTMLButtonElement)) return "button_missing";
    const label = (button.textContent ?? "").replace(/\s+/g, " ").trim();
    if (label !== expectedLabel || button.disabled || button.type !== "button") {
      return "button_mismatch";
    }

    const existingPermalinks = Array.from(document.querySelectorAll("article, [id^='post-'], .post-container, .post, .post-list"))
      .filter((container) => (container.textContent ?? "").includes(expectedUrl) || Array.from(container.querySelectorAll("a[href]")).some((anchor) => {
        try {
          return new URL((anchor as HTMLAnchorElement).href, window.location.href).toString() === new URL(expectedUrl).toString();
        } catch {
          return false;
        }
      }))
      .flatMap((container) => Array.from(container.querySelectorAll("a[href]")))
      .map((anchor) => (anchor as HTMLAnchorElement).href)
      .filter((href) => {
        try {
          const url = new URL(href, window.location.href);
          return url.origin === window.location.origin && /^\/post\/\d+(?:_[^/?#]*)?(?:\.html)?\/?$/i.test(url.pathname);
        } catch {
          return false;
        }
      });

    button.click();
    return { status: "submitted", existingPermalinks: [...new Set(existingPermalinks)] };
  }, { expectedUrl: targetUrl, expectedLabel: submitLabel });

  if (typeof outcome === "string") {
    const captchaPresent = outcome === "captcha_present";
    throw new PlaywrightStepError(
      captchaPresent ? "CAPTCHA detected in WoWonder publisher" : "Exact WoWonder publisher control was not ready",
      captchaPresent ? "captcha" : "manual_review",
      false,
      {
        manualReviewCode: captchaPresent ? "wowonder_publisher_captcha" : "wowonder_publisher_not_ready",
        manualReviewReason: outcome
      }
    );
  }

  const deadlineAt = Date.now() + timeoutMs;
  let placedUrl: string | null = null;
  while (!placedUrl && Date.now() < deadlineAt) {
    await page.waitForTimeout(Math.min(1_000, Math.max(100, deadlineAt - Date.now())));
    placedUrl = await page.evaluate(({ expectedUrl, existingPermalinks }) => {
      const existing = new Set(existingPermalinks);
      const candidates = Array.from(document.querySelectorAll("article, [id^='post-'], .post-container, .post, .post-list"))
        .filter((container) => (container.textContent ?? "").includes(expectedUrl) || Array.from(container.querySelectorAll("a[href]")).some((anchor) => {
          try {
            return new URL((anchor as HTMLAnchorElement).href, window.location.href).toString() === new URL(expectedUrl).toString();
          } catch {
            return false;
          }
        }));
      for (const container of candidates) {
        for (const anchor of Array.from(container.querySelectorAll("a[href]"))) {
          try {
            const url = new URL((anchor as HTMLAnchorElement).href, window.location.href);
            if (
              url.origin === window.location.origin &&
              /^\/post\/\d+(?:_[^/?#]*)?(?:\.html)?\/?$/i.test(url.pathname) &&
              !existing.has(url.toString())
            ) return url.toString();
          } catch {
            // Ignore malformed links inside the exact new post container.
          }
        }
      }
      return null;
    }, { expectedUrl: targetUrl, existingPermalinks: outcome.existingPermalinks });
  }
  if (!placedUrl || !isSiteScopedNavigationUrl(placedUrl, job.site.domain)) {
    throw new PlaywrightStepError("WoWonder publisher did not expose a new public post URL", "manual_review", false, {
      manualReviewCode: "wowonder_public_post_url_missing",
      manualReviewReason: "The exact publisher was submitted, but no new same-site /post/ permalink containing this target appeared"
    });
  }
  state.placedUrl = placedUrl;
  state.profileUrl = placedUrl;
}
