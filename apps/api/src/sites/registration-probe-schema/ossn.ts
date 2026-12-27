import { exactOssnRegistrationFamilyContract } from "../ossn-family-contract";
import { nonRetryableStagesFrom } from "./forum-shared";
import { exactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import { stringValue, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact, reusable OSSN signup for the observed standard family contract. */
export function buildOssnStandardRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const contract = exactOssnRegistrationFamilyContract(registrationMap, registrationUrl);
  if (!contract) return null;

  const emailConfirmationResume =
    registrationProbe?.status === "failed" &&
    ["ossn_standard_registration_v1", "ossn_standard_hcaptcha_registration_v2"].includes(String(registrationProbe.registrationAdapter ?? "")) &&
    registrationProbe.reason === "Email confirmation is required before registration can continue" &&
    registrationProbe.errorType === "auth" &&
    String(registrationProbe.stage ?? "").endsWith(":registrationCheckpoint") &&
    /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe.assignedUsername) ?? "");
  const activationEmailRetry =
    registrationProbe?.status === "failed" &&
    registrationProbe.registrationAdapter === "ossn_email_confirmation_resume_v2" &&
    registrationProbe.reason === "Magic link not found" &&
    registrationProbe.errorType === "timeout" &&
    String(registrationProbe.stage ?? "").endsWith(":waitForEmailLink") &&
    /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe.assignedUsername) ?? "");

  if (emailConfirmationResume || activationEmailRetry) {
    const home = new URL(contract.homeUrl);
    const applicationPath = home.pathname.replace(/\/home\/?$/, "");
    const activationPrefix = new URL(`${applicationPath}/uservalidate/activate/`, home.origin).toString();
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "ossn_email_confirmation_resume_v2",
      registrationMapVersion: registrationMap?.version,
      steps: [
        {
          action: "waitForEmailLink",
          urlContains: activationPrefix,
          saveAs: "emailLink",
          open: true,
          timeoutMs: 300_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA or bot challenge detected after opening the OSSN activation link",
          timeoutMs: 1_500,
          errorType: "captcha"
        },
        { action: "verifyFreshAuthenticatedSession", startUrl: contract.homeUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-ossn-email-confirmed" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  }

  if (registrationProbe) return null;

  const form = "form#ossn-home-signup";
  const hcaptcha = exactHcaptchaRegistrationContract(analysis, registrationMap, contract.registrationUrl, form);
  const hcaptchaExecution = hcaptcha ? hcaptchaExecutionMetadata() : null;
  if (hcaptcha && !hcaptchaExecution) return null;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact OSSN hCaptcha registration"
        : "CAPTCHA or bot challenge detected during exact OSSN registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${form} input[name='firstname']`, value: "{{uniqueProfileName}}" },
    { action: "fill", selector: `${form} input[name='lastname']`, value: "{{uniqueProfileName}}" },
    { action: "fill", selector: `${form} input[name='email']`, value: "{{email}}" },
    { action: "fill", selector: `${form} input[name='email_re']`, value: "{{email}}" },
    { action: "fill", selector: `${form} input[name='username']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${form} input[name='password']`, value: "{{sitePassword}}" },
    { action: "fillOssnRegistrationBirthdate", value: "01/01/1990" },
    { action: "check", selector: `${form} input[name='gender'][value='female']`, checked: true },
    { action: "checkIfVisible", selector: `${form} input[name='gdpr_agree']`, checked: true, timeoutMs: 1_000 }
  ];
  if (hcaptcha && hcaptchaExecution) steps.push(hcaptchaSolveStep(hcaptcha, hcaptchaExecution.primaryProvider));
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: `${form} #ossn-submit-button` },
    { action: "waitForTimeout", timeoutMs: 15_000 },
    {
      action: "registrationCheckpoint",
      registrationUrl: contract.registrationUrl,
      timeoutMs: 60_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", startUrl: contract.homeUrl, timeoutMs: 45_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-ossn-standard" }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: hcaptcha ? "ossn_standard_hcaptcha_registration_v2" : "ossn_standard_registration_v1",
    registrationMapVersion: registrationMap?.version,
    ...(hcaptcha
      ? {
          captchaExecution: hcaptchaExecution
        }
      : {}),
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
