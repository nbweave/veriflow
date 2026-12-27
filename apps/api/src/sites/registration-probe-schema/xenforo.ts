import { isDetectedField, canonicalForumPath, exactForumRegistrationSchema, exactForumRegistrationUrl, exactFormEvidence, exactSameOriginFormAction, type ExactForumRegistrationContract } from "./forum-shared";
import { exactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import { record, array, stringValue, exactSelector, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

interface ExactXenForoRegistrationContract extends ExactForumRegistrationContract {
  emailSelector: string;
  usernameSelector: string;
  passwordSelector: string;
  passwordConfirmationSelector: string | null;
  acceptSelector: string | null;
  accountDetailsUrl: string;
}

/** Exact standard XenForo 2 registration contract. Dynamic anti-spam field names are accepted only when detected. */
export function buildXenForoStandardRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe) return null;
  const contract = exactXenForoRegistrationContract(
    analysis,
    registrationMap,
    registrationUrl,
    fields,
    emailSelector,
    passwordSelector
  );
  if (!contract) return null;

  const hcaptcha = exactHcaptchaRegistrationContract(analysis, registrationMap, contract.registrationUrl, contract.formSelector);
  const hcaptchaExecution = hcaptcha ? hcaptchaExecutionMetadata() : null;
  if (hcaptcha && !hcaptchaExecution) return null;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: contract.formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact XenForo registration"
        : "CAPTCHA or bot challenge detected during exact XenForo registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${contract.formSelector} ${contract.usernameSelector}`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${contract.formSelector} ${contract.emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${contract.formSelector} ${contract.passwordSelector}`, value: "{{sitePassword}}" }
  ];
  if (contract.passwordConfirmationSelector) {
    steps.push({ action: "fillIfVisible", selector: `${contract.formSelector} ${contract.passwordConfirmationSelector}`, value: "{{sitePassword}}", timeoutMs: 2_000 });
  }
  if (contract.acceptSelector) {
    steps.push({ action: "checkIfVisible", selector: `${contract.formSelector} ${contract.acceptSelector}`, checked: true, timeoutMs: 2_000 });
  }
  if (hcaptcha && hcaptchaExecution) steps.push(hcaptchaSolveStep(hcaptcha, hcaptchaExecution.primaryProvider));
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
    { action: "verifyFreshAuthenticatedSession", startUrl: contract.accountDetailsUrl, timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-xenforo-standard" }
  );
  return {
    ...exactForumRegistrationSchema("xenforo_standard_v1", registrationMap?.version, steps, pointOfNoReturnIndex),
    ...(hcaptcha
      ? {
          captchaExecution: hcaptchaExecution
        }
      : {})
  };
}

function exactXenForoRegistrationContract(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
): ExactXenForoRegistrationContract | null {
  const registration = exactForumRegistrationUrl(registrationUrl);
  if (!registration || !isXenForoRegistrationRoute(registration.toString())) return null;
  const usernameSelector = exactSelector(fields?.username);
  const passwordConfirmationSelector = exactSelector(fields?.passwordConfirmation);
  if (
    registrationMap?.mode === "direct_submission" ||
    !emailSelector ||
    !passwordSelector ||
    !usernameSelector ||
    !isDetectedField(fields?.email) ||
    !isDetectedField(fields?.password) ||
    !isDetectedField(fields?.username) ||
    (passwordConfirmationSelector !== null && !isDetectedField(fields?.passwordConfirmation)) ||
    hasUnsafeXenForoControls(analysis, registrationMap)
  ) return null;

  const submit = record(registrationMap?.submit);
  const evidence = exactFormEvidence(submit?.evidence);
  const submitSelector = stringValue(submit?.selector);
  if (submitSelector !== "#js-signUpButton" || evidence.actions.length !== 1) return null;
  const action = exactSameOriginFormAction(evidence.actions[0], registration);
  if (!action || !isXenForoRegistrationSubmitRoute(action, registration)) return null;

  const acceptSelector = xenForoAcceptSelector(registrationMap);
  const formSelector = "form:has(#js-signUpButton)";
  const accountDetailsUrl = xenForoAccountRoute(registration, "/account/account-details");
  return {
    registrationUrl: registration.toString(),
    formSelector,
    submitSelector: `${formSelector} ${submitSelector}`,
    emailSelector,
    usernameSelector,
    passwordSelector,
    passwordConfirmationSelector,
    acceptSelector,
    accountDetailsUrl
  };
}

export function isLikelyXenForoRegistrationMap(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string
) {
  const registration = exactForumRegistrationUrl(registrationUrl);
  if (!registration || !isXenForoRegistrationRoute(registration.toString())) return false;
  const submit = record(registrationMap?.submit);
  const submitSelector = stringValue(submit?.selector);
  const evidence = exactFormEvidence(submit?.evidence);
  const hasXenForoSubmitAction = evidence.actions.some((value) => {
    const action = exactSameOriginFormAction(value, registration);
    return Boolean(action && isXenForoRegistrationSubmitRoute(action, registration));
  });
  const engineValues = [
    stringValue(record(analysis?.admission)?.engine),
    stringValue(analysis?.engine),
    stringValue(analysis?.family),
    stringValue(registrationMap?.engine),
    stringValue(registrationMap?.family)
  ].map((value) => value?.toLowerCase());
  return submitSelector === "#js-signUpButton" ||
    hasXenForoSubmitAction ||
    engineValues.includes("xenforo");
}

export function isXenForoRegistrationRoute(input: string) {
  const url = exactForumRegistrationUrl(input);
  if (!url) return false;
  const path = canonicalForumPath(url.pathname);
  const search = url.search.replace(/^\?/, "").replace(/\/+$/, "").toLowerCase();
  return /\/register\/?$/i.test(path) || (path.endsWith("/index.php/") && search === "register");
}

function isXenForoRegistrationSubmitRoute(action: URL, registration: URL) {
  if (action.origin !== registration.origin) return false;
  const path = canonicalForumPath(action.pathname);
  const search = action.search.replace(/^\?/, "").replace(/\/+$/, "").toLowerCase();
  return /\/register\/register\/?$/i.test(path) || (path.endsWith("/index.php/") && search === "register/register");
}

function xenForoAccountRoute(registration: URL, path: string) {
  const base = registration.pathname.endsWith("/index.php")
    ? registration.pathname.slice(0, -"index.php".length)
    : registration.pathname.replace(/\/register\/?$/i, "/");
  return new URL(`${base.replace(/\/?$/, "/")}${path.replace(/^\/+/, "")}`, registration.origin).toString();
}

function hasUnsafeXenForoControls(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null
) {
  const capabilities = record(analysis?.capabilities);
  const blockers = array(registrationMap?.blockers).map(record);
  const unsupportedByCaptchaOnly =
    capabilities?.unsupportedRequiredFieldDetected === true &&
    blockers.some((entry) => entry?.type === "captcha") &&
    !blockers.some((entry) => entry?.severity === "manual_review" && entry.type !== "captcha");
  const unsupportedRequiredField = capabilities?.unsupportedRequiredFieldDetected === true && !unsupportedByCaptchaOnly;
  return capabilities?.botChallengeDetected === true ||
    unsupportedRequiredField ||
    blockers.some((entry) => ["missing_registration_form", "missing_email", "missing_password"].includes(String(entry?.type ?? ""))) ||
    hasUnknownXenForoRequiredCheckbox(registrationMap);
}

function xenForoAcceptSelector(registrationMap: Record<string, unknown> | null) {
  const selectors = array(registrationMap?.requiredCheckboxes)
    .map(record)
    .map((entry) => stringValue(entry?.selector))
    .filter((value): value is string => Boolean(value));
  return selectors.includes("input[name='accept']") ? "input[name='accept']" : null;
}

function hasUnknownXenForoRequiredCheckbox(registrationMap: Record<string, unknown> | null) {
  const allowed = new Set(["input[name='accept']", "input[name='username']", "input[name='email_hp']"]);
  return array(registrationMap?.requiredCheckboxes)
    .map(record)
    .map((entry) => stringValue(entry?.selector))
    .filter((value): value is string => Boolean(value))
    .some((selector) => !allowed.has(selector));
}
