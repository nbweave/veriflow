import { exactForumRegistrationSchema, nonRetryableStagesFrom, exactForumRegistrationUrl, exactFormEvidence, exactSameOriginFormAction, hasUnsafeExactForumControls, forumQueryParameter, canonicalForumQuery, removeQueryParameters, type ExactForumRegistrationContract } from "./forum-shared";
import { exactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import { record, array, stringValue, exactSelector, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, PHPBB3_IMAGE_CAPTCHA_UNSUPPORTED_SELECTOR } from "./selectors";

export function buildPhpBb2EmailFailureRecoverySchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null,
  recovery: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!isPhpBb2RegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector)) return null;
  if (
    !["phpbb_emailer_failure", "phpbb_account_created_confirmation"].includes(String(recovery?.serverErrorCode ?? "")) ||
    registrationProbe?.status !== "failed" ||
    registrationProbe?.reason !== "Registration completion could not be confirmed" ||
    !String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint") ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "")
  ) return null;

  const registration = new URL(registrationUrl);
  registration.searchParams.delete("sid");
  const loginUrl = new URL("login.php", registration);
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "phpbb2_email_failure_login_recovery_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: loginUrl.toString() },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60000 },
      {
        action: "registrationCheckpoint",
        registrationUrl: registration.toString(),
        timeoutMs: 60000,
        allowLoginAfterRegistration: true
      },
      { action: "verifyFreshAuthenticatedSession", timeoutMs: 60000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-authenticated" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

/**
 * Legacy phpBB2 boards expose a stable profile.php registration contract even
 * though the sid query parameter changes on every visit. Their six-character
 * confirmation image is solved immediately before submit. The public website
 * field is deliberately left untouched until authenticated mapping proves the
 * account and its public profile URL.
 */
export function buildPhpBb2RegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
): Record<string, unknown> | null {
  if (!isPhpBb2RegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector)) return null;

  const normalizedRegistrationUrl = new URL(registrationUrl);
  normalizedRegistrationUrl.searchParams.delete("sid");
  normalizedRegistrationUrl.searchParams.set("mode", "register");
  normalizedRegistrationUrl.searchParams.set("agreed", "true");
  const form = "form[action^='profile.php']";
  const steps: Step[] = [
    { action: "goto", url: normalizedRegistrationUrl.toString() },
    { action: "waitForSelector", selector: form, timeoutMs: 30000 },
    { action: "fill", selector: "input[name='username']", value: "{{uniqueUsername}}" },
    { action: "fill", selector: "input[name='email']", value: "{{email}}" },
    { action: "fill", selector: "input[name='new_password']", value: "{{sitePassword}}" },
    { action: "fill", selector: "input[name='password_confirm']", value: "{{sitePassword}}" },
    {
      action: "solveImageCaptcha",
      imageSelector: `${form} img[src*='mode=confirm']`,
      responseSelector: `${form} input[name='confirm_code']`,
      timeoutMs: 120000,
      pollIntervalMs: 1000
    }
  ];
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: `${form} input[name='submit'][type='submit']` },
    { action: "waitForTimeout", timeoutMs: 3000 },
    {
      action: "registrationCheckpoint",
      registrationUrl: normalizedRegistrationUrl.toString(),
      timeoutMs: 120000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 60000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-authenticated" }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "phpbb2_image_captcha_v1",
    registrationMapVersion: registrationMap?.version,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

/** Exact phpBB3 registration contract. Modified/custom forms fail closed. */
export function buildPhpBb3StandardRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe && !isPhpBb3ConsentOverlayPreSubmitRetry(registrationProbe)) return null;
  // Read the broad CAPTCHA signal only long enough to decide whether the
  // narrow, browser-observed hCaptcha contract is present.  A normal phpBB
  // adapter must still reject every untyped challenge.
  const captchaTolerantContract = exactPhpBb3RegistrationContract(
    analysis,
    registrationMap,
    registrationUrl,
    fields,
    emailSelector,
    passwordSelector,
    { allowCaptcha: true }
  );
  if (!captchaTolerantContract) return null;
  const hcaptcha = exactHcaptchaRegistrationContract(
    analysis,
    registrationMap,
    captchaTolerantContract.registrationUrl,
    captchaTolerantContract.formSelector
  );
  const hcaptchaExecution = hcaptcha ? hcaptchaExecutionMetadata() : null;
  if (hcaptcha && !hcaptchaExecution) return null;
  const contract = hcaptcha
    ? captchaTolerantContract
    : exactPhpBb3RegistrationContract(
        analysis,
        registrationMap,
        registrationUrl,
        fields,
        emailSelector,
        passwordSelector,
        { allowImageCaptcha: false }
      );
  if (!contract) return null;

  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: contract.formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact phpBB3 hCaptcha registration"
        : "CAPTCHA or bot challenge detected during exact phpBB3 registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${contract.formSelector} input[name='username']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='email']`, value: "{{email}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='new_password']`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='password_confirm']`, value: "{{sitePassword}}" }
  ];
  if (hcaptcha && hcaptchaExecution) steps.push(hcaptchaSolveStep(hcaptcha, hcaptchaExecution.primaryProvider));
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: contract.submitSelector },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    {
      action: "registrationCheckpoint",
      registrationUrl: contract.registrationUrl,
      timeoutMs: 90_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-phpbb3-standard" }
  );
  return {
    ...exactForumRegistrationSchema(
      hcaptcha ? "phpbb3_standard_hcaptcha_v2" : "phpbb3_standard_v1",
      registrationMap?.version,
      steps,
      pointOfNoReturnIndex
    ),
    ...(hcaptcha
      ? {
          captchaExecution: hcaptchaExecution
        }
      : {})
  };
}

/**
 * phpBB3 visual-confirmation boards expose the same exact form as standard
 * phpBB3, but intake may pick the "refresh captcha" control as submit. Keep
 * this family-specific, solve only an in-form image challenge, and stop on
 * token/bot providers before any account submit.
 */
export function buildPhpBb3ImageCaptchaRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe && !isPhpBb3ConsentOverlayPreSubmitRetry(registrationProbe)) return null;
  if (!isLikelyPhpBb3ImageCaptchaRegistrationMap(analysis, registrationMap)) return null;
  const contract = exactPhpBb3RegistrationContract(
    analysis,
    registrationMap,
    registrationUrl,
    fields,
    emailSelector,
    passwordSelector,
    { allowImageCaptcha: true }
  );
  if (!contract) return null;

  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: contract.formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: PHPBB3_IMAGE_CAPTCHA_UNSUPPORTED_SELECTOR,
      message: "Unsupported CAPTCHA or bot challenge detected during exact phpBB3 image-CAPTCHA registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${contract.formSelector} input[name='username']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='email']`, value: "{{email}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='new_password']`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='password_confirm']`, value: "{{sitePassword}}" },
    {
      action: "solveImageCaptcha",
      imageSelector: `${contract.formSelector} img[src*='mode=confirm'], ${contract.formSelector} img[src*='confirm'], ${contract.formSelector} img[src*='captcha']`,
      responseSelector: `${contract.formSelector} input[name='confirm_code']`,
      timeoutMs: 120_000,
      pollIntervalMs: 1_000,
      optional: false
    }
  ];
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: contract.submitSelector },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    {
      action: "registrationCheckpoint",
      registrationUrl: contract.registrationUrl,
      timeoutMs: 120_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-phpbb3-image-captcha" }
  );
  return exactForumRegistrationSchema("phpbb3_image_captcha_v1", registrationMap?.version, steps, pointOfNoReturnIndex);
}

/**
 * Google Funding Choices can mark the otherwise visible phpBB form hidden
 * until consent is accepted. Permit one retry only for the exact historical
 * pre-submit failure observed before any credential fill or account write.
 */
function isPhpBb3ConsentOverlayPreSubmitRetry(registrationProbe: Record<string, unknown> | null) {
  return registrationProbe?.status === "failed" &&
    registrationProbe.registrationAdapter === "phpbb3_standard_v1" &&
    registrationProbe.errorType === "timeout" &&
    registrationProbe.stage === "playwright_steps:2:waitForSelector" &&
    Number(registrationProbe.automatedRetryCount ?? 0) === 0 &&
    typeof registrationProbe.screenshotPath === "string" &&
    /form#register[\s\S]*hidden|hidden[\s\S]*form#register/i.test(String(registrationProbe.reason ?? ""));
}

function exactPhpBb3RegistrationContract(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  options: { allowImageCaptcha?: boolean; allowCaptcha?: boolean } = {}
): ExactForumRegistrationContract | null {
  const registration = exactForumRegistrationUrl(registrationUrl);
  if (!registration || !isPhpBb3RegistrationRoute(registration.toString())) return null;
  if (
    registrationMap?.mode === "direct_submission" ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='new_password']" ||
    exactSelector(fields?.passwordConfirmation) !== "input[name='password_confirm']" ||
    exactSelector(fields?.username) !== "input[name='username']" ||
    hasUnsafeExactForumControls(analysis, registrationMap, {
      allowCaptcha: options.allowImageCaptcha === true || options.allowCaptcha === true
    })
  ) return null;

  const submit = record(registrationMap?.submit);
  const evidence = exactFormEvidence(submit?.evidence);
  const submitSelector = stringValue(submit?.selector);
  const submitControlAllowed = submitSelector === "input[name='submit']" ||
    (options.allowImageCaptcha === true && submitSelector === "input[name='refresh_vc']");
  if (
    !submitControlAllowed ||
    !evidence.formIds.includes("register") ||
    evidence.actions.length !== 1
  ) return null;
  const action = exactSameOriginFormAction(evidence.actions[0], registration);
  if (!action || !isPhpBb3RegistrationRoute(action.toString())) return null;
  if (action.pathname !== registration.pathname || canonicalForumQuery(action, ["sid"]) !== canonicalForumQuery(registration, ["sid"])) return null;

  removeQueryParameters(registration, ["sid"]);
  const formSelector = "form#register";
  return {
    registrationUrl: registration.toString(),
    formSelector,
    submitSelector: `${formSelector} input[name='submit'][type='submit']`
  };
}

function isLikelyPhpBb3ImageCaptchaRegistrationMap(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null
) {
  const submit = record(registrationMap?.submit);
  const submitSelector = stringValue(submit?.selector);
  const text = JSON.stringify({
    capabilities: analysis?.capabilities,
    blockers: registrationMap?.blockers,
    submit: submit?.evidence,
    fields: registrationMap?.fields
  }).toLowerCase();
  return submitSelector === "input[name='refresh_vc']" ||
    (/\bconfirm_code\b/.test(text) && /\b(?:visual confirmation|mode=confirm|captcha(?:image|_code)?)\b/.test(text));
}

export function isPhpBb3RegistrationRoute(input: string) {
  const url = exactForumRegistrationUrl(input);
  return Boolean(
    url &&
    url.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase() === "ucp.php" &&
    forumQueryParameter(url, "mode")?.toLowerCase() === "register"
  );
}

export function isPhpBb2RegistrationMap(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
) {
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return false;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.pathname.replace(/\/+$/, "").toLowerCase().endsWith("/profile.php") ||
    url.searchParams.get("mode") !== "register" ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='new_password']" ||
    exactSelector(fields?.passwordConfirmation) !== "input[name='password_confirm']" ||
    exactSelector(fields?.username) !== "input[name='username']" ||
    exactSelector(fields?.link) !== "input[name='website']"
  ) return false;

  const submit = record(registrationMap?.submit);
  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  const publicExamples = array(registrationMap?.discoveredEntryLinks)
    .map(record)
    .map((entry) => stringValue(entry?.url))
    .filter((value): value is string => Boolean(value));
  return (
    stringValue(submit?.selector) === "input[name='submit']" &&
    evidence.some((value) => /\bform\s+action=profile\.php(?:\?sid=\S+)?(?:\s|$)/i.test(value)) &&
    publicExamples.some((value) => /[?&]mode=viewprofile(?:&|$)/i.test(value) && /[?&]u=\d+(?:&|$)/i.test(value))
  );
}
