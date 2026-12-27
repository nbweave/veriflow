import type { WorkerJobPayload } from "../../api-client";
import type { Page, Locator } from "playwright";
import { waitForMagicLink } from "../../email-client";
import { safeUrl, addResolvedRecipeUrl, waitForProfileCandidatePage, normalizeHost, isRuntimePlaywrightPage } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlacementRecipe, PlaywrightStepLimits, RegistrationRepairResult, ExactObservedAuthenticatedLoginContract } from "./d0-0-authenticated-mapping-captcha-selector";
import type { PlaywrightStepState, PlaywrightScenarioStep } from "./d1-0-playwright-scenario-step";
import { resolveScenarioTemplate, buildWorkbookExampleSubmissionFallbackUrls, profileSlugCandidates, assertCurrentPageSiteScope, assertLocatorFormSubmissionScope, clickVisibleElementByText, hasExactDleOwnedProfileForm } from "./d3-0-collect-placement-instruction-candidate-urls";
import { isContentPlacementRecipe, rankPlacementInstructionUrls, isAllowedPlacementInstructionUrl, assertScenarioNavigationTargetScope, contentSlugCandidates, relatedProfileExampleUrls, ownerSegmentIndexes, contentSlugIndexes, inspectRegistrationCheckpoint } from "./d2-0-fill-required-registration-text-fields";
import { addAppPathCandidates, throwFormActionInspectionError, isRelatedProfileCandidateUrl, addSegmentPathVariants, isSiteScopedNavigationUrl } from "./d1-1-detect-profile-discovery-rate-limit";
import { resolveStepTimeout, PlaywrightStepError, buildJobIdSuffix, isKnownAuthenticatedProfileEditUrl, selectExactCareerPortalAAccountToggleIndex, selectExactCareerPortalAOwnedCompanyUrl, isExactCareerPortalAOwnerPageContract } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { normalizePathname, addPathCandidate, COMMON_OVERLAY_DISMISS_SELECTORS, COMMON_OVERLAY_DISMISS_TEXTS } from "./d0-1-placement-instruction-description-selectors";
import { buildUniqueProfileName, buildUniqueUsername, isExactSameSiteReadBlogComposer } from "./d2-1-parse-exact-observed-authenticated-login-contrac";
import { inspectExactObservedAuthenticatedLoginDocument } from "./d1-2-first-visible-enabled-locator";

export function buildPlacementInstructionSubmitUrls(
  currentUrl: string,
  recipe: PlacementRecipe,
  publicUrlExamples: string[],
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  strictRecipeRoutes = false
) {
  const candidates = new Set<string>();
  const baseUrl = safeUrl(currentUrl) ?? safeUrl(job.site.url);
  if (!baseUrl) return [];

  for (const url of recipe.submitUrls ?? []) {
    addResolvedRecipeUrl(candidates, baseUrl, resolveScenarioTemplate(url, job, state) ?? url);
  }
  for (const url of [...(recipe.editUrls ?? []), ...(recipe.contentSubmitUrls ?? [])]) {
    addResolvedRecipeUrl(candidates, baseUrl, resolveScenarioTemplate(url, job, state) ?? url);
  }
  for (const path of recipe.submitPaths ?? []) {
    addResolvedRecipeUrl(candidates, baseUrl, resolveScenarioTemplate(path, job, state) ?? path);
  }

  if (!strictRecipeRoutes) {
    for (const exampleFallback of buildWorkbookExampleSubmissionFallbackUrls(baseUrl.toString(), publicUrlExamples)) {
      addResolvedRecipeUrl(candidates, baseUrl, exampleFallback);
    }
  }

  if (!strictRecipeRoutes && (recipe.submitUrls?.length ?? 0) === 0 && (recipe.submitPaths?.length ?? 0) === 0) {
    candidates.add(baseUrl.toString());
  }

  const contentRecipe = isContentPlacementRecipe(recipe, publicUrlExamples);
  return rankPlacementInstructionUrls(
    [...candidates].filter((url) => isAllowedPlacementInstructionUrl(url, recipe, contentRecipe)),
    publicUrlExamples,
    contentRecipe
  ).slice(0, 64);
}


export function buildOwnedPublicProfileFallbackUrls(currentUrl: string, state: PlaywrightStepState, job: WorkerJobPayload) {
  try {
    const baseUrl = new URL(currentUrl);
    const candidates = new Set<string>();
    for (const slug of profileSlugCandidates(state, job)) {
      for (const path of [
        `/forums/users/${slug}/`,
        `/forums/users/${slug}`,
        `/members/${slug}/`,
        `/members/${slug}`,
        `/u/${slug}`,
        `/u/${slug}/summary`,
        `/users/${slug}`,
        `/user/${slug}`,
        `/profile/${slug}`,
        `/people/${slug}`,
        `/author/${slug}`,
        `/@${slug}`
      ]) {
        addAppPathCandidates(candidates, baseUrl, [path]);
      }
    }
    return [...candidates].slice(0, 32);
  } catch {
    return [];
  }
}


export async function attemptRegistrationEmailConfirmation(
  page: Page,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  deadlineAt: number
) {
  if (!job.email?.email || !job.email.password || deadlineAt - Date.now() <= 500) return false;
  try {
    const link = await waitForMagicLink({
      account: {
        email: job.email.email,
        password: job.email.password,
        provider: job.email.provider
      },
      urlContains: job.site.domain,
      timeoutMs: resolveStepTimeout(deadlineAt - Date.now(), 30_000),
      pollIntervalMs: 5_000
    });
    state.emailLink = link;
    assertScenarioNavigationTargetScope(link, job, "before_registration_email_navigation");
    await page.goto(link, {
      waitUntil: "domcontentloaded",
      timeout: resolveStepTimeout(deadlineAt - Date.now(), 30_000)
    });
    assertCurrentPageSiteScope(page, job, "after_registration_email_navigation");
    await waitForProfileCandidatePage(page, deadlineAt);
    return true;
  } catch {
    return false;
  }
}


/**
 * Fills only the exact TinyMCE body observed by a prior authenticated,
 * read-only mapping pass. The action is deliberately limited to /create-blog
 * and refuses content that does not contain this job's target URL.
 */
export async function fillTinyMceEditor(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "fillTinyMceEditor" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const value = resolveScenarioTemplate(step.value, job, state) ?? "";
  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 20_000);
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("TinyMCE editor is not on a valid site URL", "manual_review", false, {
      manualReviewCode: "tinymce_editor_scope_invalid"
    });
  }
  if (
    normalizeHost(current.hostname) !== normalizeHost(job.site.domain) ||
    normalizePathname(current.pathname) !== "/create-blog" ||
    !value.includes(targetUrl)
  ) {
    throw new PlaywrightStepError("TinyMCE editor scope or target content is invalid", "manual_review", false, {
      manualReviewCode: "tinymce_editor_scope_invalid"
    });
  }

  const body = page.frameLocator(step.frameSelector).locator("body#tinymce").first();
  await body.waitFor({ state: "visible", timeout: timeoutMs });
  const exactEditor = await body.evaluate((element) =>
    element instanceof HTMLBodyElement && element.id === "tinymce" && element.isContentEditable
  );
  if (!exactEditor) {
    throw new PlaywrightStepError("Exact TinyMCE editor body was not found", "manual_review", false, {
      manualReviewCode: "tinymce_editor_body_missing"
    });
  }
  const description = state.description ?? job.targetLink?.description ?? "";
  await body.evaluate((element, content) => {
    if (!(element instanceof HTMLBodyElement) || element.id !== "tinymce" || !element.isContentEditable) return;
    const descriptionParagraph = document.createElement("p");
    descriptionParagraph.textContent = content.description;
    const linkParagraph = document.createElement("p");
    const link = document.createElement("a");
    link.href = content.targetUrl;
    link.textContent = content.targetUrl;
    linkParagraph.appendChild(link);
    element.replaceChildren(descriptionParagraph, linkParagraph);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: content.targetUrl }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, { description, targetUrl });
  const retained = await body.evaluate((element, expectedUrl) => {
    if (!(element instanceof HTMLBodyElement)) return false;
    return Array.from(element.querySelectorAll("a[href]")).some((link) => {
      try {
        const actual = new URL(link.getAttribute("href") ?? "", document.baseURI);
        const expected = new URL(expectedUrl);
        actual.hash = "";
        expected.hash = "";
        return actual.toString().replace(/\/$/, "") === expected.toString().replace(/\/$/, "");
      } catch {
        return false;
      }
    });
  }, targetUrl);
  if (!retained) {
    throw new PlaywrightStepError("TinyMCE editor did not retain the target URL", "validation", false, {
      manualReviewCode: "tinymce_target_not_retained"
    });
  }
}


export async function fillMappedReadBlogTags(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "fillMappedReadBlogTags" }>,
  job: WorkerJobPayload,
  limits: PlaywrightStepLimits
) {
  let current: URL;
  try {
    current = new URL(page.url());
  } catch {
    throw new PlaywrightStepError("Read-blog tags are not on a valid site URL", "manual_review", false, {
      manualReviewCode: "read_blog_tags_scope_invalid"
    });
  }
  if (normalizeHost(current.hostname) !== normalizeHost(job.site.domain) || normalizePathname(current.pathname) !== "/create-blog") {
    throw new PlaywrightStepError("Read-blog tags scope is invalid", "manual_review", false, {
      manualReviewCode: "read_blog_tags_scope_invalid"
    });
  }

  const timeoutMs = resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000);
  const candidates = page.locator("input[type='text']");
  const matches: Locator[] = [];
  for (let index = 0; index < Math.min(await candidates.count(), 30); index += 1) {
    const candidate = candidates.nth(index);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const isTagInput = await candidate.evaluate((element) => {
      if (!(element instanceof HTMLInputElement) || element.type !== "text") return false;
      if (/search/i.test(`${element.name} ${element.id} ${element.className} ${element.placeholder}`)) return false;
      let ancestor: HTMLElement | null = element.parentElement;
      for (let depth = 0; ancestor && depth < 5; depth += 1, ancestor = ancestor.parentElement) {
        const text = (ancestor.innerText ?? ancestor.textContent ?? "").replace(/\s+/g, " ").trim();
        if (/^tags?(?:\s|$)/i.test(text)) return true;
      }
      return false;
    }).catch(() => false);
    if (isTagInput) matches.push(candidate);
  }
  if (matches.length !== 1) {
    throw new PlaywrightStepError("Exact read-blog tags input was not unique", "manual_review", false, {
      manualReviewCode: "read_blog_tags_input_not_unique",
      visibleTagInputs: matches.length
    });
  }

  const tagValue = "authorized-workflow";
  await assertLocatorFormSubmissionScope(matches[0], job, "before_read_blog_tag_enter");
  await matches[0].fill(tagValue, { timeout: timeoutMs });
  await matches[0].press("Enter", { timeout: timeoutMs });
  await page.waitForTimeout(Math.min(500, timeoutMs));
  const retained = await matches[0].evaluate((element, expected) => {
    if (!(element instanceof HTMLInputElement)) return false;
    let ancestor: HTMLElement | null = element.parentElement;
    for (let depth = 0; ancestor && depth < 5; depth += 1, ancestor = ancestor.parentElement) {
      const text = (ancestor.innerText ?? ancestor.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      if (text.includes(expected)) return true;
    }
    return Array.from(document.querySelectorAll("input[name*='tag' i]")).some((input) =>
      input instanceof HTMLInputElement && input.value.toLowerCase().includes(expected)
    );
  }, tagValue);
  if (!retained) {
    throw new PlaywrightStepError("Read-blog tags input did not retain the neutral tag", "validation", false, {
      manualReviewCode: "read_blog_tags_not_retained"
    });
  }
}


export async function assertFormSelectorSubmissionScope(
  page: Page,
  selector: string,
  job: WorkerJobPayload,
  phase: string
) {
  const locate = (page as { locator?: Page["locator"] }).locator;
  const runtimePage = isRuntimePlaywrightPage(page);
  if (typeof locate !== "function") {
    if (runtimePage) throwFormActionInspectionError(phase);
    return;
  }
  const forms = locate.call(page, selector);
  const count = (forms as { count?: Locator["count"] }).count;
  const nth = (forms as { nth?: Locator["nth"] }).nth;
  if (typeof count !== "function" || typeof nth !== "function") {
    if (runtimePage) throwFormActionInspectionError(phase);
    return;
  }
  let formCount: number;
  try {
    formCount = await count.call(forms);
  } catch {
    if (runtimePage) throwFormActionInspectionError(phase);
    return;
  }
  for (let index = 0; index < Math.min(formCount, 25); index += 1) {
    await assertLocatorFormSubmissionScope(nth.call(forms, index), job, phase);
  }
}


export function buildOwnedPublicPlacementUrlsFromExamples(currentUrl: string, exampleUrls: string[], state: PlaywrightStepState, job: WorkerJobPayload) {
  const candidates = new Set<string>();
  const slugs = profileSlugCandidates(state, job);
  const contentSlugs = contentSlugCandidates(state, job);
  const relatedExamples = relatedProfileExampleUrls(currentUrl, exampleUrls);

  for (const exampleUrl of relatedExamples) {
    try {
      const parsed = new URL(exampleUrl);
      const segments = parsed.pathname.split("/").filter(Boolean);
      const ownerIndexes = ownerSegmentIndexes(segments);
      const contentIndexes = contentSlugIndexes(segments);

      for (const ownerIndex of ownerIndexes) {
        for (const slug of slugs) {
          const replaced = [...segments];
          replaced[ownerIndex] = slug;
          addPathCandidate(candidates, parsed, `/${replaced.map(encodeURIComponent).join("/")}`);
        }
      }

      for (const contentIndex of contentIndexes) {
        for (const slug of contentSlugs) {
          const replaced = [...segments];
          replaced[contentIndex] = slug;
          addPathCandidate(candidates, parsed, `/${replaced.map(encodeURIComponent).join("/")}`);
        }
      }

      if (segments.length === 1 && segments[0]?.startsWith("@")) {
        for (const slug of slugs) addPathCandidate(candidates, parsed, `/@${encodeURIComponent(slug)}`);
      }
    } catch {
      // Ignore invalid workbook examples.
    }
  }

  return [...candidates].filter((url) => isRelatedProfileCandidateUrl(currentUrl, url)).slice(0, 32);
}


export function buildOwnedProfileFallbackUrls(currentUrl: string, state: PlaywrightStepState, job: WorkerJobPayload) {
  try {
    const baseUrl = new URL(currentUrl);
    const candidates = new Set<string>();
    for (const slug of profileSlugCandidates(state, job)) {
      for (const path of [
        `/forums/users/${slug}/edit/`,
        `/forums/users/${slug}/edit`,
        `/forums/users/${slug}/profile/edit/`,
        `/members/${slug}/profile/edit/`,
        `/members/${slug}/profile/edit/group/1/`,
        `/members/${slug}/settings/`,
        `/members/${slug}/edit/`,
        `/u/${slug}/preferences/profile`,
        `/u/${slug}/preferences/account`,
        `/u/${slug}/summary`,
        `/users/${slug}/edit/`,
        `/user/${slug}/edit/`,
        `/profile/${slug}/edit`
      ]) {
        addAppPathCandidates(candidates, baseUrl, [path]);
      }
    }
    return [...candidates].slice(0, 32);
  } catch {
    return [];
  }
}


export function buildOwnedProfileUrlsFromExample(exampleUrl: string, state: PlaywrightStepState, job: WorkerJobPayload) {
  try {
    const parsed = new URL(exampleUrl);
    const candidates = new Set<string>();
    const segments = parsed.pathname.split("/").filter(Boolean);
    const profileOwnerIndexes = ownerSegmentIndexes(segments);
    const slugs = profileSlugCandidates(state, job);

    for (const ownerIndex of profileOwnerIndexes) {
      for (const slug of slugs) {
        const replaced = [...segments];
        replaced[ownerIndex] = slug;
        addSegmentPathVariants(candidates, parsed, replaced);
      }
    }

    return [...candidates].slice(0, 48);
  } catch {
    return [];
  }
}


export async function stabilizeRegistrationSubmitBeforeClick(
  page: Page,
  submit: Locator,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  timeoutMs: number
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
  if (!job.email?.email || !job.siteAccount?.password || timeoutMs <= 500) return empty();
  assertCurrentPageSiteScope(page, job, "before_registration_submit_stabilization");
  await assertLocatorFormSubmissionScope(submit, job, "before_registration_submit_stabilization");

  const suffix = buildJobIdSuffix(job.id);
  const profileName = buildUniqueProfileName(state, suffix);
  const username = state.assignedUsername ?? job.registrationIdentity?.username ?? buildUniqueUsername(state, suffix);
  const nameParts = profileName.split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || "Alex";
  const lastName = nameParts.slice(1).join(" ") || "Morgan";

  const result = await submit.evaluate(
    (element, input) => {
      const result: RegistrationRepairResult = {
        attempted: false,
        changed: false,
        submitted: false,
        filledFields: [],
        selectedFields: [],
        checkedFields: [],
        blockedFields: []
      };
      const submitter = element instanceof HTMLButtonElement || element instanceof HTMLInputElement ? element : null;
      const form = submitter?.form ?? element.closest("form");
      if (!(form instanceof HTMLFormElement)) return result;
      const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
      const isVisible = (candidate: Element) => {
        const html = candidate as HTMLElement;
        const style = window.getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      const submitText = normalize(
        `${submitter?.textContent ?? ""} ${submitter instanceof HTMLInputElement ? submitter.value : ""} ${submitter?.name ?? ""}`
      ).toLowerCase();
      const formIdentity = normalize(`${form.action} ${form.id} ${form.name} ${form.className} ${form.textContent ?? ""}`).toLowerCase();
      const registrationLike =
        /sign.?up|register|registration|join|create.?account|create.?user|new.?account|\/signup/.test(`${submitText} ${formIdentity}`) &&
        !(/log.?in|sign.?in|authenticate/.test(`${submitText} ${formIdentity}`) && !/sign.?up|register|create.?account/.test(`${submitText} ${formIdentity}`));
      if (!registrationLike || !form.querySelector("input[type='password']")) return result;
      result.attempted = true;

      const contextFor = (control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => {
        const labels = control.labels
          ? Array.from(control.labels).map((label) => label.textContent ?? "").join(" ")
          : control.closest("label")?.textContent ?? "";
        return normalize([
          control.name,
          control.id,
          control.getAttribute("placeholder"),
          control.getAttribute("autocomplete"),
          control.getAttribute("aria-label"),
          labels
        ].filter(Boolean).join(" ")).toLowerCase();
      };
      const dispatch = (control: Element) => {
        for (const type of ["input", "change", "blur", "keyup"]) {
          try {
            const event = document.createEvent("Event");
            event.initEvent(type, true, false);
            control.dispatchEvent(event);
          } catch {
            // Legacy pages can replace event constructors; continue with other controls.
          }
        }
      };
      const setValue = (control: HTMLInputElement | HTMLTextAreaElement, value: string, context: string) => {
        if (!value || control.value.trim()) return;
        const maxLength = control.maxLength > 0 ? control.maxLength : value.length;
        const constrained = value.slice(0, maxLength);
        try {
          control.focus();
          const prototype = control instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          if (nativeSetter) nativeSetter.call(control, constrained);
          else control.value = constrained;
          dispatch(control);
          result.changed = true;
          result.filledFields.push(context.slice(0, 120));
        } catch {
          // One field should not abort safe preparation for the rest.
        }
      };

      const fields = Array.from(form.querySelectorAll("input, textarea")) as Array<HTMLInputElement | HTMLTextAreaElement>;
      for (const field of fields.slice(0, 40)) {
        if (!isVisible(field) || field.disabled) continue;
        const inputType = field instanceof HTMLInputElement ? field.type.toLowerCase() : "textarea";
        const context = contextFor(field);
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
            dispatch(checkbox);
            result.changed = true;
            result.checkedFields.push(context.slice(0, 120));
          }
          continue;
        }
        if (inputType === "radio" || field.value.trim()) continue;
        if (inputType === "email" || /e-?mail|mail address/.test(context)) {
          setValue(field, input.emailValue, context);
        } else if (inputType === "password" || /password|passwort|mot de passe|密码/.test(context)) {
          setValue(field, input.passwordValue, context);
        } else if (/user.?name|nickname|screen.?name|\blogin\b|昵称|ニックネーム/.test(context)) {
          setValue(field, input.usernameValue, context);
        } else if (/first.?name|given.?name|pr[eé]nom/.test(context)) {
          setValue(field, input.firstNameValue, context);
        } else if (/last.?name|family.?name|surname|nom de famille/.test(context)) {
          setValue(field, input.lastNameValue, context);
        } else if (isBirthField) {
          setValue(field, input.birthDateValue, context);
        } else if (/full.?name|display.?name|(^|\s)name(\s|$)|nom|名字|姓名/.test(context)) {
          setValue(field, input.profileNameValue, context);
        } else if (field.required || field.matches(":invalid") || field.getAttribute("aria-invalid") === "true") {
          setValue(field, input.profileNameValue, context);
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
        dispatch(select);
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
        dispatch(group[0]);
        result.changed = true;
        result.checkedFields.push(`${name} ${context}`.slice(0, 120));
      }
      return result;
    },
    {
      emailValue: job.email.email,
      passwordValue: job.siteAccount.password,
      usernameValue: username,
      profileNameValue: profileName,
      firstNameValue: firstName,
      lastNameValue: lastName,
      birthDateValue: "1990-01-01"
    }
  ).catch(() => empty());
  if (result.filledFields.some((field) => /user.?name|nickname|\blogin\b/i.test(field))) state.assignedUsername = username;
  return result;
}


export async function dismissCommonOverlays(page: Page, job?: WorkerJobPayload) {
  for (const selector of COMMON_OVERLAY_DISMISS_SELECTORS) {
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 3); index += 1) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const click = (candidate as { click?: Locator["click"] }).click;
      if (!click) continue;
      if (job) await assertLocatorFormSubmissionScope(candidate, job, "before_overlay_dismiss_click");
      await click.call(candidate, { timeout: 750 }).catch(() => undefined);
    }
  }
  await clickVisibleElementByText(page, COMMON_OVERLAY_DISMISS_TEXTS, job);
}


export async function assertExactObservedAuthenticatedLoginDocument(
  page: Page,
  job: WorkerJobPayload,
  contract: ExactObservedAuthenticatedLoginContract,
  phase: string
) {
  assertCurrentPageSiteScope(page, job, phase);
  const result = await page.evaluate(inspectExactObservedAuthenticatedLoginDocument, contract).catch(() => "mismatch" as const);
  if (result === "ok") return;
  if (result === "captcha") {
    throw new PlaywrightStepError("CAPTCHA blocks exact authenticated mapping", "captcha", false, {
      manualReviewReason: "A CAPTCHA or bot challenge appeared on the persisted exact login form before credentials were entered"
    });
  }
  throw new PlaywrightStepError("Observed authenticated login contract changed", "manual_review", false, {
    manualReviewCode: "authenticated_login_contract_mismatch",
    manualReviewReason: "The persisted login URL, POST form action, selectors, required controls, or unique submit control no longer match the live document"
  });
}


export async function verifyAuthenticatedMappingSession(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "verifyAuthenticatedMappingSession" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  const deadlineAt = Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 15_000);
  await waitForProfileCandidatePage(page, deadlineAt);
  const checkpoint = await inspectRegistrationCheckpoint(page);
  const allowedContentCaptcha = step.allowContentCaptcha === true && isExactSameSiteReadBlogComposer(page.url(), job.site.domain);
  if (checkpoint.captchaSelector && !allowedContentCaptcha) {
    throw new PlaywrightStepError("CAPTCHA blocks the final authenticated mapping page", "captcha", false, {
      manualReviewReason: "CAPTCHA appeared after authenticated profile navigation"
    });
  }
  const expectedProfileEditForm = isKnownAuthenticatedProfileEditUrl(page.url()) || await hasExactDleOwnedProfileForm(page, job);
  if (checkpoint.authenticationFailureSignal || checkpoint.loginForm || (checkpoint.registrationForm && !expectedProfileEditForm)) {
    throw new PlaywrightStepError("Authenticated mapping session was not preserved", "auth", false, {
      manualReviewReason: checkpoint.authenticationFailureSignal
        ? `The site rejected the assigned account: ${checkpoint.authenticationFailureSignal}`
        : "The final mapping page returned to a login or registration form"
    });
  }
  if (!state.authenticatedSession || !isSiteScopedNavigationUrl(page.url(), job.site.domain)) {
    throw new PlaywrightStepError("Authenticated mapping session could not be proved", "auth", false, {
      manualReviewReason: "The final mapping page is outside the authenticated same-site session"
    });
  }
}


/** Opens the one visible CareerPortalA owner-company link without submitting or writing. */
export async function openCareerPortalAOwnedCompany(
  page: Page,
  step: Extract<PlaywrightScenarioStep, { action: "openCareerPortalAOwnedCompany" }>,
  job: WorkerJobPayload,
  state: PlaywrightStepState,
  limits: PlaywrightStepLimits
) {
  if (!state.authenticatedSession) {
    throw new PlaywrightStepError("CareerPortalA owner mapping requires a confirmed session", "auth", false);
  }
  const assignedUsername = (state.assignedUsername ?? job.registrationIdentity?.username)?.trim();
  if (!assignedUsername) {
    throw new PlaywrightStepError("CareerPortalA owner mapping requires the assigned username", "auth", false);
  }
  const toggles = page.locator(".navbar li.dropdown.blog-item > a.dropdown-toggle[data-toggle='dropdown'][href='#']");
  const toggleCandidates = await toggles.evaluateAll((elements) => elements.map((element, index) => {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      index,
      visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
      text: element.textContent ?? element.getAttribute("aria-label") ?? ""
    };
  }));
  const toggleIndex = selectExactCareerPortalAAccountToggleIndex(toggleCandidates, assignedUsername);
  if (toggleIndex === null) {
    throw new PlaywrightStepError("CareerPortalA account menu is not unique", "manual_review", false, {
      manualReviewCode: "careerportala_account_menu_missing",
      manualReviewReason: "Expected one visible CareerPortalA account dropdown containing the assigned username"
    });
  }
  const toggle = toggles.nth(toggleIndex);
  const dropdown = toggle.locator("..");
  await toggle.click({ timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000) });
  const ownerLinks = dropdown.locator("ul.dropdown-menu[role='menu'] a[href]");
  const deadlineAt = Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000);
  const visibleHrefs: string[] = [];
  while (Date.now() < deadlineAt && visibleHrefs.length === 0) {
    const count = await ownerLinks.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const link = ownerLinks.nth(index);
      if (!(await link.isVisible().catch(() => false))) continue;
      const href = await link.getAttribute("href").catch(() => null);
      if (href) visibleHrefs.push(href);
    }
    if (visibleHrefs.length === 0) await page.waitForTimeout(Math.min(100, Math.max(25, deadlineAt - Date.now())));
  }
  const ownerUrl = selectExactCareerPortalAOwnedCompanyUrl(page.url(), job.site.domain, visibleHrefs);
  if (!ownerUrl) {
    throw new PlaywrightStepError("CareerPortalA owner-company navigation is not unique", "manual_review", false, {
      manualReviewCode: "careerportala_owner_navigation_missing",
      manualReviewReason: "Expected one visible same-site /company/{owner} navbar link"
    });
  }
  assertScenarioNavigationTargetScope(ownerUrl, job, "before_careerportala_owner_navigation");
  await page.goto(ownerUrl, {
    waitUntil: "domcontentloaded",
    timeout: resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000)
  });
  assertCurrentPageSiteScope(page, job, "after_careerportala_owner_navigation");
  await waitForProfileCandidatePage(page, Date.now() + resolveStepTimeout(limits.remainingMs, step.timeoutMs ?? 10_000));
  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (!isExactCareerPortalAOwnerPageContract(page.url(), ownerUrl, bodyText)) {
    throw new PlaywrightStepError("CareerPortalA owner-company page contract changed", "manual_review", false, {
      manualReviewCode: "careerportala_owner_page_contract_mismatch",
      manualReviewReason: "Expected the exact owner URL and CareerPortalA's authenticated company editor markers"
    });
  }
}
