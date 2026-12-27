import { exactForumRegistrationSchema } from "./forum-shared";
import { record, array, stringValue, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

interface ExactElggStandardRegistrationContract {
  registrationUrl: string;
  formSelector: string;
  csrfTokenSelector: string;
  csrfTimestampSelector: string;
  nameSelector: string;
  emailSelector: string;
  usernameSelector: string;
  passwordSelector: string;
  passwordConfirmationSelector: string;
  submitSelector: string;
}

/**
 * Stock Elgg form ids are installation/build details (`#elgg-field-*`) and
 * must not be used as an adapter contract. The observed Elgg contract is
 * instead tied to the registration form, both fresh CSRF controls, and the
 * semantic field names that Elgg submits to `/action/register`.
 *
 * This family is intentionally opt-in through `extendedRegistration`: an
 * arbitrary page with similarly named inputs is not sufficient evidence to
 * create a public account. No resume path exists because a new CSRF pair is
 * not proof that the first registration did not reach the server.
 */
function exactElggStandardRegistrationContract(
  registrationMap: Record<string, unknown> | null
): ExactElggStandardRegistrationContract | null {
  const contract = record(registrationMap?.extendedRegistration);
  const submit = record(registrationMap?.submit);
  const registrationUrlRaw = stringValue(contract?.registrationUrl) ?? stringValue(registrationMap?.registrationUrl);
  const actionUrlRaw = stringValue(contract?.registrationActionUrl);
  if (!contract || !registrationUrlRaw || !actionUrlRaw) return null;

  const expected = {
    formSelector: "form.elgg-form-register",
    csrfTokenSelector: "input[name='__elgg_token']",
    csrfTimestampSelector: "input[name='__elgg_ts']",
    nameSelector: "input[name='name']",
    emailSelector: "input[name='email']",
    usernameSelector: "input[name='username']",
    passwordSelector: "input[name='password']",
    passwordConfirmationSelector: "input[name='password2']",
    submitSelector: "input[type='submit']"
  } as const;
  if (
    registrationMap?.mode !== "registration" ||
    contract.kind !== "elgg_standard_registration_v1" ||
    Object.entries(expected).some(([key, value]) => contract[key] !== value) ||
    submit?.selector !== expected.submitSelector
  ) return null;

  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (!evidence.includes("elgg standard registration form observed")) return null;

  try {
    const registrationUrl = new URL(registrationUrlRaw);
    const actionUrl = new URL(actionUrlRaw);
    const actionPath = `/${actionUrl.pathname.split("/").filter(Boolean).join("/")}`.toLowerCase();
    if (
      !["http:", "https:"].includes(registrationUrl.protocol) ||
      registrationUrl.username ||
      registrationUrl.password ||
      registrationUrl.hash ||
      actionUrl.origin !== registrationUrl.origin ||
      actionUrl.username ||
      actionUrl.password ||
      actionUrl.search ||
      actionUrl.hash ||
      !actionPath.endsWith("/action/register")
    ) return null;

    return {
      registrationUrl: registrationUrl.toString(),
      ...expected
    };
  } catch {
    return null;
  }
}

export function isTypedElggRegistrationContract(registrationMap: Record<string, unknown> | null) {
  return record(registrationMap?.extendedRegistration)?.kind === "elgg_standard_registration_v1";
}

export function buildElggStandardRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  hasPriorRegistrationAttempt: boolean
): Record<string, unknown> | null {
  const contract = exactElggStandardRegistrationContract(registrationMap);
  // A post-submit error cannot distinguish a failed request from an account
  // that was already created. There is therefore no retry or generic fallback.
  if (!contract || hasPriorRegistrationAttempt) return null;

  const form = contract.formSelector;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA or bot challenge detected during Elgg registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    // Do not fill, forge, or cache these values. Their presence on the form
    // proves that this browser page load supplied Elgg's anti-CSRF pair.
    { action: "waitForSelector", selector: `${form} ${contract.csrfTokenSelector}`, timeoutMs: 10_000 },
    { action: "waitForSelector", selector: `${form} ${contract.csrfTimestampSelector}`, timeoutMs: 10_000 },
    { action: "fill", selector: `${form} ${contract.nameSelector}`, value: "{{uniqueProfileName}}" },
    { action: "fill", selector: `${form} ${contract.emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${form} ${contract.usernameSelector}`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${form} ${contract.passwordSelector}`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${form} ${contract.passwordConfirmationSelector}`, value: "{{sitePassword}}" }
  ];
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: `${form} ${contract.submitSelector}` },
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
    { action: "screenshot", name: "registration-probe-elgg-standard" }
  );
  return exactForumRegistrationSchema("elgg_standard_registration_v1", registrationMap?.version, steps, pointOfNoReturnIndex);
}

export function hasRecordedElggRegistrationAttempt(
  analysis: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
) {
  if (registrationProbe) return true;
  // `registrationAttempt(s)` is not a reusable resume protocol. If an intake
  // migration recorded either shape, preserve the one-shot invariant instead
  // of trying the fresh CSRF form a second time.
  return Boolean(record(analysis?.registrationAttempt)) ||
    array(analysis?.registrationAttempts).some((attempt) => Boolean(record(attempt)));
}
