import { exactForumRegistrationSchema, exactForumRegistrationUrl, exactFormEvidence, exactSameOriginFormAction, hasUnsafeExactForumControls, forumQueryParameter, canonicalForumQuery, removeQueryParameters, type ExactForumRegistrationContract } from "./forum-shared";
import { exactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import { record, stringValue, exactSelector, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact standard SMF registration contract. Custom profile fields are blocked. */
export function buildSmfStandardRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe) return null;
  const captchaTolerantContract = exactSmfRegistrationContract(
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
    : exactSmfRegistrationContract(
        analysis,
        registrationMap,
        registrationUrl,
        fields,
        emailSelector,
        passwordSelector
      );
  if (!contract) return null;

  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: contract.formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact SMF hCaptcha registration"
        : "CAPTCHA or bot challenge detected during exact SMF registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${contract.formSelector} input[name='user']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='email']`, value: "{{email}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='passwrd1']`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${contract.formSelector} input[name='passwrd2']`, value: "{{sitePassword}}" }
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
    { action: "screenshot", name: "registration-probe-smf-standard" }
  );
  return {
    ...exactForumRegistrationSchema(
      hcaptcha ? "smf_standard_hcaptcha_v2" : "smf_standard_v1",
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

function exactSmfRegistrationContract(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  options: { allowCaptcha?: boolean } = {}
): ExactForumRegistrationContract | null {
  const registration = exactForumRegistrationUrl(registrationUrl);
  if (!registration || !isSmfRegistrationRoute(registration.toString())) return null;
  if (
    registrationMap?.mode === "direct_submission" ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='passwrd1']" ||
    exactSelector(fields?.passwordConfirmation) !== "input[name='passwrd2']" ||
    exactSelector(fields?.username) !== "input[name='user']" ||
    hasUnsafeExactForumControls(analysis, registrationMap, options)
  ) return null;

  const submit = record(registrationMap?.submit);
  const evidence = exactFormEvidence(submit?.evidence);
  if (
    stringValue(submit?.selector) !== "input[name='regSubmit']" ||
    !evidence.formIds.includes("registration") ||
    !evidence.formNames.includes("registration") ||
    evidence.actions.length !== 1
  ) return null;
  const action = exactSameOriginFormAction(evidence.actions[0], registration);
  if (!action || action.pathname !== registration.pathname) return null;
  const entryAction = forumQueryParameter(registration, "action")?.toLowerCase();
  const submitAction = forumQueryParameter(action, "action")?.toLowerCase();
  if (!entryAction || submitAction !== `${entryAction}2`) return null;
  if (canonicalForumQuery(action, ["action", "phpsessid"]) !== canonicalForumQuery(registration, ["action", "phpsessid"])) return null;

  removeQueryParameters(registration, ["phpsessid"]);
  const formSelector = "form#registration[name='registration']";
  return {
    registrationUrl: registration.toString(),
    formSelector,
    submitSelector: `${formSelector} input[name='regSubmit'][type='submit']`
  };
}

export function isSmfRegistrationRoute(input: string) {
  const url = exactForumRegistrationUrl(input);
  const action = url ? forumQueryParameter(url, "action")?.toLowerCase() : null;
  return Boolean(
    url &&
    url.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase() === "index.php" &&
    ["register", "signup"].includes(action ?? "")
  );
}
