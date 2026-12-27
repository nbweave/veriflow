import { exactMybbExtendedRegistrationContract } from "../mybb-family-contract";
import { exactForumRegistrationSchema } from "./forum-shared";
import type { Step } from "./primitives";

export function buildMybbStandardRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const contract = exactMybbExtendedRegistrationContract(registrationMap);
  const agreementScopeRetry = registrationProbe?.status === "failed" &&
    registrationProbe.registrationAdapter === "mybb_standard_image_captcha_v1" &&
    Number(registrationProbe.automatedRetryCount) === 0 &&
    registrationProbe.stage === "playwright_steps:2:completeMybbRegistrationAgreement" &&
    registrationProbe.errorType === "manual_review" &&
    /configured (?:https )?site scope|site scope/i.test(String(registrationProbe.reason ?? ""));
  if (!contract || (registrationProbe && !agreementScopeRetry)) return null;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "completeMybbRegistrationAgreement", timeoutMs: 30_000 },
    { action: "answerMybbSimpleSecurityQuestion", timeoutMs: 10_000 },
    {
      action: "manualReviewIfSelector",
      selector: "iframe[src*='challenges.cloudflare.com'], .cf-turnstile, iframe[src*='recaptcha'], .g-recaptcha, iframe[src*='hcaptcha'], .h-captcha",
      message: "Unsupported CAPTCHA or bot challenge detected after MyBB agreement",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: contract.usernameSelector, value: "{{uniqueUsername}}" },
    { action: "fill", selector: contract.emailSelector, value: "{{email}}" },
    { action: "fill", selector: contract.emailConfirmationSelector, value: "{{email}}" },
    { action: "fill", selector: contract.passwordSelector, value: "{{sitePassword}}" },
    { action: "fill", selector: contract.passwordConfirmationSelector, value: "{{sitePassword}}" },
    {
      action: "solveImageCaptcha",
      imageSelector: contract.captchaImageSelector,
      responseSelector: contract.captchaResponseSelector,
      timeoutMs: 120_000,
      pollIntervalMs: 1_000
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
    { action: "verifyFreshAuthenticatedSession", startUrl: contract.profileUrl, timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-mybb-standard" }
  );
  return exactForumRegistrationSchema("mybb_standard_image_captcha_v1", registrationMap?.version, steps, pointOfNoReturnIndex);
}
