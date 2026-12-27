import { exactWordpressRegistrationFamilyContract } from "../wordpress-buddypress-family-contract";
import { nonRetryableStagesFrom } from "./forum-shared";
import { exactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import type { Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * Standard MyBB starts on an agreement page. The worker accepts it with a
 * bounded, exact action that proves the returned registration form before any
 * credentials are filled. CAPTCHA remains the existing image flow and the
 * registration submit is one-shot.
 */
export function buildWordpressRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const contract = exactWordpressRegistrationFamilyContract(registrationMap);
  // A post-submit outcome cannot distinguish a rejected request from an
  // account already created by WordPress. These families are strictly one-shot.
  if (!contract || registrationProbe) return null;
  const hcaptcha = exactHcaptchaRegistrationContract(
    analysis,
    registrationMap,
    contract.registrationUrl,
    contract.formSelector
  );
  const hcaptchaExecution = hcaptcha ? hcaptchaExecutionMetadata() : null;
  if (hcaptcha && !hcaptchaExecution) return null;
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl },
    { action: "waitForSelector", selector: contract.formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact WordPress-family registration"
        : "CAPTCHA or bot challenge detected during exact WordPress-family registration",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: contract.usernameSelector, value: "{{uniqueUsername}}" },
    { action: "fill", selector: contract.emailSelector, value: "{{email}}" }
  ];
  if (contract.kind === "wordpress_buddypress_standard_v1") {
    steps.push(
      { action: "fill", selector: contract.passwordSelector, value: "{{sitePassword}}" },
      { action: "fill", selector: contract.passwordConfirmationSelector, value: "{{sitePassword}}" }
    );
  }
  if (hcaptcha && hcaptchaExecution) steps.push(hcaptchaSolveStep(hcaptcha, hcaptchaExecution.primaryProvider));
  const pointOfNoReturnIndex = steps.length;
  steps.push({ action: "click", selector: contract.submitSelector }, { action: "waitForTimeout", timeoutMs: 3_000 });
  if (contract.kind === "wordpress_standard_password_reset_v1") {
    steps.push(
      {
        action: "waitForEmailLink",
        urlContains: contract.passwordResetUrlContains,
        saveAs: "emailLink",
        open: true,
        timeoutMs: 300_000,
        pollIntervalMs: 5_000,
        lookbackMs: 24 * 60 * 60_000
      },
      { action: "waitForSelector", selector: contract.resetFormSelector, timeoutMs: 30_000 },
      { action: "fill", selector: contract.resetPasswordSelector, value: "{{sitePassword}}" },
      { action: "fill", selector: contract.resetPasswordConfirmationSelector, value: "{{sitePassword}}" },
      { action: "click", selector: contract.resetSubmitSelector },
      { action: "goto", url: contract.loginUrl }
    );
  }
  steps.push(
    { action: "registrationCheckpoint", registrationUrl: contract.registrationUrl, timeoutMs: 90_000, allowLoginAfterRegistration: true, allowRegistrationRepair: false },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000, startUrl: contract.loginUrl },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: `registration-probe-${contract.kind}` }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: hcaptcha
      ? contract.kind === "wordpress_standard_password_reset_v1"
        ? "wordpress_standard_password_reset_hcaptcha_v2"
        : "wordpress_buddypress_standard_hcaptcha_v2"
      : contract.kind,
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
