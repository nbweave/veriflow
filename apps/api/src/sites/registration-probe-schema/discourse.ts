import { exactDiscourseRegistrationFamilyContract } from "../discourse-family-contract";
import { exactForumRegistrationSchema } from "./forum-shared";
import { record, array, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * The browser-observed Discourse contract is intentionally one-shot. A
 * transport error after clicking Create Account cannot prove whether the SPA
 * request reached `/u`, so the only safe recovery is manual review or a
 * separately observed login/activation flow.
 */
export function buildDiscourseStandardRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  hasPriorRegistrationAttempt: boolean
): Record<string, unknown> | null {
  const contract = exactDiscourseRegistrationFamilyContract(registrationMap, registrationUrl);
  if (!contract || hasPriorRegistrationAttempt) return null;

  const form = contract.formSelector;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA or bot challenge detected during Discourse registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${form} ${contract.emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${form} ${contract.usernameSelector}`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${form} ${contract.passwordSelector}`, value: "{{sitePassword}}" }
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
    { action: "verifyFreshAuthenticatedSession", startUrl: contract.profilePreferencesUrl, timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-discourse-standard" }
  );
  return exactForumRegistrationSchema("discourse_standard_signup_v1", registrationMap?.version, steps, pointOfNoReturnIndex);
}

export function hasRecordedDiscourseRegistrationAttempt(
  analysis: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
) {
  if (registrationProbe) return true;
  return Boolean(record(analysis?.registrationAttempt)) ||
    array(analysis?.registrationAttempts).some((attempt) => Boolean(record(attempt)));
}
