import { normalizeDomain } from "@veriflow/shared";
import { detectCanonicalEngine } from "./engine-adapter-registry";
import type {
  CandidatePageSnapshot,
  DiscoveredForm,
  Discovery,
  SiteIntakeAnalysis,
  SiteIntakeDraftSchema,
  SiteRegistrationMap,
  SiteRegistrationMapField
} from "./site-intake-analysis-types";
import { isCredentialRecoveryControl } from "./site-intake-html";

export function buildAnalysis(snapshot: CandidatePageSnapshot, discovery: Discovery): SiteIntakeAnalysis {
  const form = discovery.form;
  const registrationSelectors = [
    form?.emailSelector,
    form?.passwordSelector,
    form?.passwordConfirmationSelector,
    form?.usernameSelector,
    ...(form?.requiredCheckboxSelectors ?? []),
    form?.submitSelector
  ].filter(isString);
  const descriptionSelector = discovery.descriptionSelector ?? form?.descriptionSelector;
  const linkSelector = discovery.linkSelector ?? form?.linkSelector;
  const confidence = resolveConfidence(discovery);
  const fetched = snapshot.source === "html_fetch";
  const observedEngine = fetched && snapshot.html
    ? detectCanonicalEngine(snapshot.url, snapshot.html)
    : "unknown";
  const registrationMap = buildRegistrationMap(snapshot, discovery, confidence);

  return {
    version: 3,
    analyzer: fetched ? "mvp4_html_registration_map" : "mvp4_url_fallback_registration_map",
    confidence,
    source: snapshot.source,
    fetchedUrl: snapshot.url,
    httpStatus: snapshot.status,
    pageTitle: discovery.title,
    ...(observedEngine !== "unknown" ? { engine: observedEngine } : {}),
    registrationMap,
    stages: [
      {
        stage: "registration",
        status: form ? "form_detected" : "needs_discovery",
        selectors: registrationSelectors,
        url: form?.pageUrl ?? snapshot.url,
        evidence: form?.evidence
      },
      {
        stage: "email_confirmation",
        status: discovery.emailConfirmationLikely ? "likely_required" : form?.emailSelector ? "possible" : "not_detected",
        selectors: discovery.emailConfirmationLikely ? ["waitForEmailLink"] : []
      },
      {
        stage: "profile",
        status: discovery.profileUrl ? "profile_url_detected" : "needs_discovery_after_registration",
        selectors: [],
        url: discovery.profileUrl
      },
      {
        stage: "description_field",
        status: descriptionSelector ? "selector_detected" : "draft_selector_created",
        selectors: [descriptionSelector ?? fallbackSelector("description")].filter(isString)
      },
      {
        stage: "link_field",
        status: linkSelector ? "selector_detected" : "draft_selector_created",
        selectors: [linkSelector ?? fallbackSelector("link")].filter(isString)
      }
    ],
    capabilities: {
      registrationFormDetected: Boolean(form),
      emailConfirmationLikely: discovery.emailConfirmationLikely,
      profileUrlDetected: Boolean(discovery.profileUrl),
      descriptionFieldDetected: Boolean(descriptionSelector),
      linkFieldDetected: Boolean(linkSelector),
      captchaDetected: discovery.captchaDetected,
      botChallengeDetected: discovery.botChallengeDetected,
      indexingBlockedDetected: discovery.indexingBlockedDetected,
      publicPostingUnavailableDetected: discovery.publicPostingUnavailableDetected,
      authWallDetected: discovery.authWallDetected,
      unsupportedRequiredFieldDetected: discovery.unsupportedRequiredFieldDetected
    },
    manualReviewRequired:
      registrationMap.blockers.some((blocker) => blocker.severity === "manual_review") ||
      confidence !== "high" ||
      discovery.captchaDetected ||
      discovery.botChallengeDetected ||
      discovery.indexingBlockedDetected ||
      discovery.publicPostingUnavailableDetected ||
      discovery.authWallDetected ||
      discovery.unsupportedRequiredFieldDetected,
    reason: fetched
      ? "Fetched candidate HTML, built a registration map and generated a draft scenario from detected forms, fields and profile links. Active status still requires 10 passed tests and operator promotion."
      : `Could not fetch candidate HTML; created URL-based fallback draft. ${snapshot.error ?? ""}`.trim(),
    ...(snapshot.browserObservation ? { browserAnalysis: snapshot.browserObservation } : {})
  };
}

function buildRegistrationMap(snapshot: CandidatePageSnapshot, discovery: Discovery, confidence: "high" | "medium" | "low"): SiteRegistrationMap {
  const form = discovery.form;
  const directSubmission = form?.mode === "direct_submission";
  const selectorsAreFetched = snapshot.source === "html_fetch";
  const descriptionDetected = Boolean(discovery.descriptionSelector || form?.descriptionSelector);
  const linkDetected = Boolean(discovery.linkSelector || form?.linkSelector);
  const descriptionSelector = discovery.descriptionSelector ?? form?.descriptionSelector ?? fallbackSelector("description");
  const linkSelector = discovery.linkSelector ?? form?.linkSelector ?? fallbackSelector("link");
  const publishSelector = "button[type='submit'], input[type='submit'], button[name*='save' i], button[name*='publish' i]";
  const registrationUrl = form?.pageUrl ?? snapshot.url;
  const fields: SiteRegistrationMap["fields"] = {};
  const mybbContract = form?.extendedRegistration?.kind === "mybb_standard_image_captcha_v1"
    ? form.extendedRegistration
    : null;
  const wordpressContract = form?.extendedRegistration?.kind === "wordpress_standard_password_reset_v1" ||
    form?.extendedRegistration?.kind === "wordpress_buddypress_standard_v1"
    ? form.extendedRegistration
    : null;

  // The MyBB intake page is an agreement-only form. Its exact extended
  // contract names the registration controls that the worker verifies after
  // accepting that agreement, so preserve those selectors as detected rather
  // than replacing them with broad fallback selectors from the agreement DOM.
  if (mybbContract) {
    fields.email = { selector: mybbContract.emailSelector, kind: "email", required: true, source: "detected" };
    fields.password = { selector: mybbContract.passwordSelector, kind: "password", required: true, source: "detected" };
    fields.username = { selector: mybbContract.usernameSelector, kind: "username", required: false, source: "detected" };
    fields.passwordConfirmation = {
      selector: mybbContract.passwordConfirmationSelector,
      kind: "password_confirmation",
      required: false,
      source: "detected"
    };
  } else if (wordpressContract) {
    fields.email = { selector: wordpressContract.emailSelector, kind: "email", required: true, source: "detected" };
    fields.username = { selector: wordpressContract.usernameSelector, kind: "username", required: true, source: "detected" };
    if (wordpressContract.kind === "wordpress_buddypress_standard_v1") {
      fields.password = { selector: wordpressContract.passwordSelector, kind: "password", required: true, source: "detected" };
      fields.passwordConfirmation = {
        selector: wordpressContract.passwordConfirmationSelector,
        kind: "password_confirmation",
        required: true,
        source: "detected"
      };
    }
  } else if (form?.emailSelector) {
    fields.email = {
      selector: form.emailSelector,
      kind: "email",
      required: true,
      source: selectorsAreFetched ? "detected" : "fallback"
    };
  } else if (!mybbContract && !directSubmission) {
    fields.email = { selector: fallbackSelector("email"), kind: "email", required: true, source: "fallback" };
  }

  if (!mybbContract && !wordpressContract && form?.passwordSelector && !directSubmission) {
    fields.password = {
      selector: form.passwordSelector,
      kind: "password",
      required: true,
      source: selectorsAreFetched ? "detected" : "fallback"
    };
  } else if (!mybbContract && !wordpressContract && !directSubmission) {
    fields.password = { selector: fallbackSelector("password"), kind: "password", required: true, source: "fallback" };
  }

  if (!mybbContract && !wordpressContract && form?.usernameSelector) {
    fields.username = {
      selector: form.usernameSelector,
      kind: "username",
      required: false,
      source: selectorsAreFetched ? "detected" : "fallback"
    };
  }
  if (!mybbContract && !wordpressContract && form?.passwordConfirmationSelector) {
    fields.passwordConfirmation = {
      selector: form.passwordConfirmationSelector,
      kind: "password_confirmation",
      required: false,
      source: selectorsAreFetched ? "detected" : "fallback"
    };
  }
  fields.description = {
    selector: descriptionSelector,
    kind: "description",
    required: true,
    source: selectorsAreFetched && descriptionDetected ? "detected" : "fallback"
  };
  fields.link = {
    selector: linkSelector,
    kind: "link",
    required: true,
    source: selectorsAreFetched && linkDetected ? "detected" : "fallback"
  };

  const blockers = buildRegistrationMapBlockers(snapshot, discovery, fields, directSubmission);
  const emailConfirmationStatus = discovery.emailConfirmationLikely ? "likely_required" : form?.emailSelector ? "possible" : "not_detected";

  return {
    version: 1,
    mode: directSubmission ? "direct_submission" : "registration",
    entryUrl: snapshot.entryUrl,
    registrationUrl,
    source: snapshot.source,
    confidence,
    discoveredEntryLinks: snapshot.discoveredEntryLinks ?? [],
    fields,
    requiredCheckboxes: (form?.requiredCheckboxSelectors ?? []).map((selector) => ({
      selector,
      evidence: form?.evidence ?? []
    })),
    submit: selectorsAreFetched && (wordpressContract?.submitSelector ?? form?.submitSelector)
      ? {
          selector: wordpressContract?.submitSelector ?? form!.submitSelector!,
          evidence: [
            ...(form?.evidence ?? []),
            ...(snapshot.browserVerifiedTermsSubmitToggle && form?.submitSelector === "#sign_submit"
              ? ["browser verified accept_terms enables #sign_submit"]
              : [])
          ]
        }
      : undefined,
    ...(form?.genericExactRegistration ? { genericExactRegistration: form.genericExactRegistration } : {}),
    ...(form?.extendedRegistration ? { extendedRegistration: form.extendedRegistration } : {}),
    postRegistration: {
      emailConfirmation: {
        status: emailConfirmationStatus,
        instruction:
          emailConfirmationStatus === "likely_required"
            ? "Poll the assigned mailbox, open the confirmation or magic-link URL, then continue."
            : emailConfirmationStatus === "possible"
              ? "Continue after submit; if the site requests confirmation, use waitForEmailLink."
              : "No email confirmation signal was detected in the fetched HTML."
      },
      profile: {
        status: discovery.profileUrl ? "profile_url_detected" : "needs_discovery_after_registration",
        url: discovery.profileUrl,
        instruction: discovery.profileUrl
          ? "Open the detected profile/settings page after registration."
          : "After registration, discover profile/settings URL from the authenticated page."
      },
      placement: {
        strategy: descriptionDetected && linkDetected ? "detected_selectors" : "runtime_discovery",
        descriptionSelector,
        linkSelector,
        publishSelector,
        successCheck: "Assert that the resulting page contains the requested anchor."
      }
    },
    blockers,
    instructions: buildRegistrationInstructions(registrationUrl, fields, selectorsAreFetched ? form?.submitSelector : undefined, discovery, directSubmission),
    verification: {
      requiredPassedTests: 10,
      smokeRequired: true,
      promotionGate: "Candidate can be promoted only after all requested intake tests pass and the latest scenario smoke status is succeeded."
    }
  };
}

function buildRegistrationMapBlockers(
  snapshot: CandidatePageSnapshot,
  discovery: Discovery,
  fields: SiteRegistrationMap["fields"],
  directSubmission: boolean
): SiteRegistrationMap["blockers"] {
  const blockers: SiteRegistrationMap["blockers"] = [];
  if (discovery.captchaDetected) {
    blockers.push({
      type: "captcha",
      severity: "manual_review",
      message: "CAPTCHA or bot-check markup was detected."
    });
  }
  if (snapshot.source === "url_fallback" || !discovery.form) {
    blockers.push({
      type: "missing_registration_form",
      severity: "manual_review",
      message: "No registration form was detected in the fetched candidate page."
    });
  }
  if (isUnsafePageLevelRegistrationForm(snapshot, discovery.form)) {
    blockers.push({
      type: "missing_registration_form",
      severity: "manual_review",
      message: "Page-level registration controls were detected outside a form on a non-registration URL; a trigger or modal step must be confirmed before smoke tests."
    });
  }
  if (!directSubmission && fields.email?.source === "fallback") {
    blockers.push({
      type: "missing_email",
      severity: "manual_review",
      message: "Email field selector is fallback-only and must be confirmed by an operator."
    });
  }
  if (fields.password?.source === "fallback") {
    blockers.push({
      type: "missing_password",
      severity: "manual_review",
      message: "Password field selector is fallback-only and must be confirmed by an operator."
    });
  }
  if (fields.description?.source === "fallback") {
    blockers.push({
      type: "missing_description",
      severity: "warning",
      message: "Description field selector was not detected; draft uses a broad fallback selector."
    });
  }
  if (fields.link?.source === "fallback") {
    blockers.push({
      type: "missing_link",
      severity: "warning",
      message: "Link field selector was not detected; draft uses a broad fallback selector."
    });
  }
  for (const blocker of findDuplicateRequiredFieldBlockers(fields)) {
    if (!blockers.some((existing) => existing.type === blocker.type)) blockers.push(blocker);
  }
  return blockers;
}

function isUnsafePageLevelRegistrationForm(snapshot: CandidatePageSnapshot, form: DiscoveredForm | undefined) {
  if (form?.source !== "page_level") return false;
  return !isExplicitRegistrationOrSubmissionUrl(form.pageUrl ?? snapshot.url);
}

function isExplicitRegistrationOrSubmissionUrl(input: string) {
  try {
    const url = new URL(input);
    const haystack = `${url.pathname} ${url.search}`.toLowerCase();
    return /signup|sign-up|register|registration|join|create.?account|new.?account|account\/signup|account\/register|user\/register|submit|add.?listing|add.?tool|add.?resource|get.?listed|list.?your/.test(
      haystack
    );
  } catch {
    return false;
  }
}

function findDuplicateRequiredFieldBlockers(fields: SiteRegistrationMap["fields"]): SiteRegistrationMap["blockers"] {
  const selectorOwners = new Map<string, Array<keyof SiteRegistrationMap["fields"]>>();
  for (const [kind, field] of Object.entries(fields) as Array<[keyof SiteRegistrationMap["fields"], SiteRegistrationMapField | undefined]>) {
    if (!field?.required || !field.selector) continue;
    const owners = selectorOwners.get(field.selector) ?? [];
    owners.push(kind);
    selectorOwners.set(field.selector, owners);
  }

  const blockers: SiteRegistrationMap["blockers"] = [];
  for (const [selector, owners] of selectorOwners.entries()) {
    if (owners.length < 2) continue;
    for (const owner of owners) {
      const blockerType = duplicateFieldBlockerType(owner);
      if (!blockerType || blockers.some((blocker) => blocker.type === blockerType)) continue;
      blockers.push({
        type: blockerType,
        severity: "manual_review",
        message: `Selector ${selector} is assigned to multiple required fields: ${owners.join(", ")}.`
      });
    }
  }
  return blockers;
}

function duplicateFieldBlockerType(kind: keyof SiteRegistrationMap["fields"]): SiteRegistrationMap["blockers"][number]["type"] | null {
  if (kind === "email") return "missing_email";
  if (kind === "password") return "missing_password";
  if (kind === "description") return "missing_description";
  if (kind === "link") return "missing_link";
  return null;
}

function buildRegistrationInstructions(
  registrationUrl: string,
  fields: SiteRegistrationMap["fields"],
  submitSelector: string | undefined,
  discovery: Discovery,
  directSubmission: boolean
): SiteRegistrationMap["instructions"] {
  const instructions: SiteRegistrationMap["instructions"] = [{ step: 1, action: "goto", target: registrationUrl }];
  let step = 2;
  if (directSubmission) {
    if (fields.email) {
      instructions.push({ step, action: "fill", target: fields.email.selector, value: "{{email}}", note: fieldNote(fields.email) });
      step += 1;
    }
    instructions.push({ step, action: "fill", target: fields.description?.selector, value: "{{description}}", note: fieldNote(fields.description) });
    step += 1;
    if (fields.username) {
      instructions.push({ step, action: "fillIfVisible", target: fields.username.selector, value: "{{anchor}}", note: "detected submission title/name field" });
      step += 1;
    }
    instructions.push({ step, action: "fill", target: fields.link?.selector, value: "{{plainUrl}}", note: fieldNote(fields.link) });
    step += 1;
    for (const selector of discovery.form?.requiredCheckboxSelectors ?? []) {
      instructions.push({ step, action: "check", target: selector, note: "required submission checkbox detected" });
      step += 1;
    }
    instructions.push({ step, action: "click", target: submitSelector ?? fallbackSubmitSelector(), note: submitSelector ? "detected submit control" : "fallback submit control" });
    step += 1;
    instructions.push({ step, action: "verify", value: "{{plainUrl}}", note: "submission result should contain the requested URL or require operator review" });
    return instructions;
  }
  if (fields.username) {
    instructions.push({
      step,
      action: discovery.form?.genericExactRegistration?.kind === "generic_exact_registration_token_captcha_v2" ? "fill" : "fillIfVisible",
      target: fields.username.selector,
      value: "{{uniqueUsername}}",
      note: fieldNote(fields.username)
    });
    step += 1;
  }
  if (fields.email) {
    instructions.push({ step, action: "fill", target: fields.email.selector, value: "{{email}}", note: fieldNote(fields.email) });
    step += 1;
  }
  if (fields.password) {
    instructions.push({ step, action: "fill", target: fields.password.selector, value: "{{sitePassword}}", note: fieldNote(fields.password) });
    step += 1;
  }
  if (fields.passwordConfirmation) {
    instructions.push({ step, action: "fill", target: fields.passwordConfirmation.selector, value: "{{sitePassword}}", note: fieldNote(fields.passwordConfirmation) });
    step += 1;
  }
  for (const selector of discovery.form?.requiredCheckboxSelectors ?? []) {
    instructions.push({ step, action: "check", target: selector, note: "required registration checkbox detected" });
    step += 1;
  }
  const tokenCaptcha = discovery.form?.genericExactRegistration?.kind === "generic_exact_registration_token_captcha_v2"
    ? discovery.form.genericExactRegistration.tokenCaptcha
    : null;
  if (tokenCaptcha) {
    instructions.push({ step, action: "solveCaptcha", target: tokenCaptcha.siteKeySelector, note: `${tokenCaptcha.kind} provider solve required immediately before submit` });
    step += 1;
  }
  instructions.push({ step, action: "click", target: submitSelector ?? fallbackSubmitSelector(), note: submitSelector ? "detected submit control" : "fallback submit control" });
  step += 1;
  if (discovery.emailConfirmationLikely) {
    instructions.push({ step, action: "waitForEmailLink", value: "{{emailLink}}", note: "email confirmation likely required" });
    step += 1;
  }
  instructions.push({
    step,
    action: discovery.profileUrl ? "goto" : "discover",
    target: discovery.profileUrl,
    note: discovery.profileUrl ? "detected profile/settings URL" : "find profile/settings URL after authenticated registration"
  });
  step += 1;
  instructions.push({ step, action: "fill", target: fields.description?.selector, value: "{{description}}", note: fieldNote(fields.description) });
  step += 1;
  instructions.push({ step, action: "setHtml", target: fields.link?.selector, value: "{{linkHtml}}", note: fieldNote(fields.link) });
  step += 1;
  instructions.push({ step, action: "verify", value: "{{anchor}}", note: "page must contain requested anchor after publish/save" });
  return instructions;
}

function fieldNote(field: SiteRegistrationMapField | undefined): string | undefined {
  if (!field) return undefined;
  return field.source === "detected" ? "detected selector" : "fallback selector; operator confirmation required";
}

function resolveConfidence(discovery: Discovery): "high" | "medium" | "low" {
  if (discovery.form?.mode === "direct_submission") {
    if ((discovery.descriptionSelector || discovery.form.descriptionSelector) && (discovery.linkSelector || discovery.form.linkSelector)) {
      return "high";
    }
    if (discovery.form.emailSelector && ((discovery.descriptionSelector || discovery.form.descriptionSelector) || (discovery.linkSelector || discovery.form.linkSelector))) {
      return "medium";
    }
    return "low";
  }
  if (discovery.form?.emailSelector && discovery.form.passwordSelector && (discovery.linkSelector || discovery.form.linkSelector) && (discovery.descriptionSelector || discovery.form.descriptionSelector)) {
    return "high";
  }
  if (discovery.form?.emailSelector && discovery.form.passwordSelector) return "medium";
  return "low";
}

export function createDraftScenarioSchema(url: string, discovery: Discovery, analysis: SiteIntakeAnalysis): SiteIntakeDraftSchema {
  const form = discovery.form;
  const directSubmission = analysis.registrationMap.mode === "direct_submission";
  const descriptionSelector = discovery.descriptionSelector ?? form?.descriptionSelector ?? fallbackSelector("description");
  const linkSelector = discovery.linkSelector ?? form?.linkSelector ?? fallbackSelector("link");
  const useRuntimePlacementDiscovery = analysis.registrationMap.postRegistration.placement.strategy === "runtime_discovery";
  const steps: Array<Record<string, unknown>> = [
    { action: "goto", url: form?.pageUrl ?? url },
    {
      action: "manualReviewIfSelector",
      selector:
        "iframe[src*='captcha'], iframe[src*='challenges.cloudflare.com'], .captcha, .cf-turnstile, [class*='captcha' i], [id*='captcha' i], [class*='turnstile' i], [id*='cf-chl' i], [class*='cf-chl' i], input[name='cf-turnstile-response']",
      message: "CAPTCHA detected during candidate analysis",
      timeoutMs: 1000,
      errorType: "captcha"
    },
    { action: "waitForSelector", selector: "body", timeoutMs: 10000 }
  ];

  if (form?.emailSelector) steps.push({ action: "fill", selector: form.emailSelector, value: "{{email}}" });
  else if (!directSubmission) steps.push({ action: "manualReview", message: "MVP4 analysis did not find an email field for registration", errorType: "manual_review" });

  if (directSubmission) {
    if (form?.usernameSelector) {
      steps.push({ action: "fillIfVisible", selector: form.usernameSelector, value: "{{anchor}}", timeoutMs: 2000 });
    }
    if (form?.descriptionSelector || discovery.descriptionSelector) {
      steps.push({ action: "fill", selector: descriptionSelector, value: "{{description}}" });
    } else {
      steps.push({ action: "manualReview", message: "MVP4 analysis did not find a description field for direct submission", errorType: "manual_review" });
    }
    if (form?.linkSelector || discovery.linkSelector) {
      steps.push({ action: "fill", selector: linkSelector, value: "{{plainUrl}}" });
    } else {
      steps.push({ action: "manualReview", message: "MVP4 analysis did not find a URL/link field for direct submission", errorType: "manual_review" });
    }
    for (const selector of form?.requiredCheckboxSelectors ?? []) {
      steps.push({ action: "check", selector, checked: true });
    }
    if (form?.submitSelector) steps.push({ action: "click", selector: form.submitSelector });
    steps.push({ action: "waitForTimeout", timeoutMs: 3000 });
    steps.push({ action: "assertPageContains", value: "{{plainUrl}}" });
    steps.push({ action: "saveCurrentUrl", saveAs: "placedUrl" });
    steps.push({ action: "screenshot", name: "mvp4-direct-submission-after-submit" });
    return {
      kind: "playwright_steps",
      mvp4Draft: true,
      analysisVersion: analysis.version,
      analysisSource: analysis.source,
      registrationMapVersion: analysis.registrationMap.version,
      registrationMap: analysis.registrationMap,
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      steps,
      success: {
        placedUrl: "{{placedUrl}}"
      }
    };
  }

  if (form?.passwordSelector) steps.push({ action: "fill", selector: form.passwordSelector, value: "{{sitePassword}}" });
  if (form?.passwordConfirmationSelector) steps.push({ action: "fill", selector: form.passwordConfirmationSelector, value: "{{sitePassword}}" });
  if (form?.usernameSelector) steps.push({ action: "fillIfVisible", selector: form.usernameSelector, value: "{{uniqueUsername}}", timeoutMs: 2000 });
  if (form?.optionalRadioSelector) {
    steps.push({ action: "checkIfVisible", selector: form.optionalRadioSelector, checked: true, timeoutMs: 2000 });
  }
  if (useRuntimePlacementDiscovery && form?.descriptionSelector) {
    steps.push({
      action: "fillIfVisible",
      selector: form.descriptionSelector,
      value: "{{description}}\n\n{{plainUrl}}",
      timeoutMs: 2000
    });
  }
  for (const selector of form?.requiredCheckboxSelectors ?? []) {
    steps.push({ action: "check", selector, checked: true });
  }
  if (form?.submitSelector) {
    steps.push({ action: "click", selector: form.submitSelector });
    steps.push({ action: "waitForTimeout", timeoutMs: 5000 });
  }

  if (analysis.capabilities.emailConfirmationLikely) {
    steps.push({ action: "waitForEmailLink", urlContains: normalizeDomain(url), timeoutMs: 120000, saveAs: "emailLink", open: true });
  }

  steps.push({
    action: "registrationCheckpoint",
    registrationUrl: form?.pageUrl ?? url,
    timeoutMs: 45000,
    allowLoginAfterRegistration: true
  });

  if (discovery.profileUrl && (!useRuntimePlacementDiscovery || isSafeRuntimeDiscoveryStartUrl(discovery.profileUrl))) {
    steps.push({ action: "goto", url: discovery.profileUrl });
  }
  if (useRuntimePlacementDiscovery) {
    steps.push({ action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 30000 });
  } else {
    steps.push({ action: "fill", selector: descriptionSelector, value: "{{description}}" });
    steps.push({ action: "setHtml", selector: linkSelector, value: "{{linkHtml}}" });
    steps.push({ action: "click", selector: "button[type='submit'], input[type='submit'], button[name*='save' i], button[name*='publish' i]" });
  }
  steps.push({ action: "waitForTimeout", timeoutMs: 3000 });
  steps.push({ action: "assertPageContains", value: useRuntimePlacementDiscovery ? "{{plainUrl}}" : "{{anchor}}" });
  steps.push({ action: "saveCurrentUrl", saveAs: "placedUrl" });
  steps.push({ action: "screenshot", name: "mvp4-candidate-after-placement" });

  return {
    kind: "playwright_steps",
    mvp4Draft: true,
    analysisVersion: analysis.version,
    analysisSource: analysis.source,
    registrationMapVersion: analysis.registrationMap.version,
    registrationMap: analysis.registrationMap,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    steps,
    success: {
      placedUrl: "{{placedUrl}}"
    }
  };
}

function isSafeRuntimeDiscoveryStartUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const href = parsed.href.toLowerCase();
    if (/login|logmein|signin|signup|register|oauth|authorize|account_type=/.test(href)) return false;
    if (isCredentialRecoveryControl(href)) return false;
    if (/user=&|username=&|member=&/.test(href)) return false;
    if (parsed.hash && ["#signup", "#register", "#login"].includes(parsed.hash.toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

function fallbackSelector(kind: "email" | "password" | "username" | "description" | "link"): string {
  if (kind === "email") return "input[type='email'], input[name*='email' i]";
  if (kind === "password") return "input[type='password'], input:not([type])[name*='password' i], input[type='text'][name*='password' i]";
  if (kind === "username") return "input[name*='user' i], input[name*='login' i], input[name*='pseudo' i], input[name*='name' i]";
  if (kind === "description") return "textarea[name*='description' i], textarea[name*='bio' i], input[name*='description' i]";
  return "input[type='url'], input[name*='url' i], input[name*='website' i], input[name*='link' i], [contenteditable='true']";
}

function fallbackSubmitSelector(): string {
  return "button[type='submit'], input[type='submit'], button";
}

function isString(input: unknown): input is string {
  return typeof input === "string" && input.length > 0;
}
