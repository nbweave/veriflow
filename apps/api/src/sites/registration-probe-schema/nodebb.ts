import { exactNodebbAllowedRawActionAttributes, exactNodebbRegistrationFamilyContract, type ExactNodebbRegistrationFamilyContract } from "../nodebb-family-contract";
import { exactForumRegistrationSchema } from "./forum-shared";
import { record, array, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * Exact Aceinna/stock-NodeBB local registration. There is deliberately no
 * target URL, profile editor or placement step. Every click-and-later stage
 * is non-retryable because a transport failure cannot prove whether NodeBB
 * created the account.
 */
export function buildNodebbStandardRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  hasPriorRegistrationAttempt: boolean
): Record<string, unknown> | null {
  const contract = exactNodebbRegistrationFamilyContract(registrationMap, registrationUrl);
  if (!contract || hasPriorRegistrationAttempt) return null;
  const engineMarkerSteps: Step[] = contract.engineMarkerSet === "modern_ajaxify"
    ? [{ action: "waitForSelector", selector: "script#ajaxify-data[type='application/json']", timeoutMs: 10_000 }]
    // NodeBB can emit a non-normalized raw attribute such as
    // /assets/src/modules/../client/register.js. CSS attribute selectors use
    // that raw value even though HTMLScriptElement.src is normalized, so the
    // stable same-file suffix is the strict runtime marker here.
    : [{ action: "waitForSelector", selector: "script[src*='/client/register.js']", timeoutMs: 10_000 }];
  const safeForm = exactNodebbRuntimeFormSelector(contract);
  const unsupportedRequiredSelector = `${safeForm} :is(input, select, textarea):required:not(#email):not(#username):not(#password):not(#password-confirm):not([type='hidden']):not([type='submit']):not([type='button'])`;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: "body.page-register", timeoutMs: 30_000 },
    ...engineMarkerSteps,
    { action: "waitForSelector", selector: "script[src*='/assets/nodebb.min.js']", timeoutMs: 10_000 },
    { action: "waitForSelector", selector: safeForm, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA or bot challenge detected during NodeBB registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    {
      action: "manualReviewIfSelector",
      selector: `${safeForm} #invite-code, ${safeForm} input[name='inviteCode'], ${safeForm} input[name='invite_code'], ${safeForm} input[name='invite']`,
      message: "Invite-only NodeBB registration requires an unobserved control",
      timeoutMs: 500,
      errorType: "manual_review"
    },
    {
      action: "manualReviewIfSelector",
      selector: unsupportedRequiredSelector,
      message: "NodeBB registration has an unsupported required control",
      timeoutMs: 500,
      errorType: "manual_review"
    },
    { action: "fill", selector: `${safeForm} ${contract.emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${safeForm} ${contract.usernameSelector}`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${safeForm} ${contract.passwordSelector}`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${safeForm} ${contract.passwordConfirmationSelector}`, value: "{{sitePassword}}" }
  ];
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: `${safeForm} ${contract.submitSelector}`, singleAttempt: true },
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
    { action: "screenshot", name: "registration-probe-nodebb-standard" }
  );
  return exactForumRegistrationSchema("nodebb_standard_registration_v1", registrationMap?.version, steps, pointOfNoReturnIndex);
}

function exactNodebbRuntimeFormSelector(contract: ExactNodebbRegistrationFamilyContract) {
  return `${contract.formSelector}[method='post' i]:is(${exactNodebbAllowedRawActionAttributes(contract.registrationActionUrl)
    .map((value) => `[action='${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`)
    .join(", ")})`;
}

export function hasRecordedNodebbRegistrationAttempt(
  analysis: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
) {
  if (registrationProbe && !isNodebbPreSubmitMarkerRetry(analysis, registrationProbe)) return true;
  return Boolean(record(analysis?.registrationAttempt)) ||
    array(analysis?.registrationAttempts).some((attempt) => Boolean(record(attempt)));
}

/**
 * One exact recovery for the production-discovered NodeBB marker bug. Both
 * allow-listed stages are before credentials are filled and before the sole
 * singleAttempt submit. Any outcome evidence, historical attempt, different
 * stage/marker, or a second automated retry remains permanently one-shot.
 */
export function isNodebbPreSubmitMarkerRetry(
  analysis: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null = record(analysis?.registrationProbe)
) {
  if (
    registrationProbe?.status !== "failed" ||
    registrationProbe.registrationAdapter !== "nodebb_standard_registration_v1" ||
    registrationProbe.errorType !== "timeout" ||
    Number(registrationProbe.automatedRetryCount ?? 0) !== 0 ||
    Object.keys(record(registrationProbe.evidence) ?? {}).length > 0 ||
    Boolean(record(analysis?.registrationAttempt)) ||
    array(analysis?.registrationAttempts).some((attempt) => Boolean(record(attempt)))
  ) return false;

  // Playwright escapes quotes inside the locator representation in its call
  // log. Normalize only those quoted characters and require the complete
  // locator token, so selector lists or crafted suffixes cannot match.
  const reason = String(registrationProbe.reason ?? "").replace(/\\(["'])/g, "$1");
  const containsExactLocator = (selector: string) =>
    reason.includes(`locator('${selector}')`) || reason.includes(`locator("${selector}")`);
  if (registrationProbe.stage === "playwright_steps:3:waitForSelector") {
    return containsExactLocator("script[src*='/assets/src/client/register.js']") ||
      containsExactLocator("script#ajaxify-data[type='application/json']");
  }
  return registrationProbe.stage === "playwright_steps:4:waitForSelector" &&
    containsExactLocator("script[src*='/assets/nodebb.min.js']");
}
