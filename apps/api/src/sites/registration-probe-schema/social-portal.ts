import { stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact SocialEngine registration for SocialPortalA's dynamic email field. */
export function buildSocialPortalASocialEngineRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const isOptionalNameResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "socialportala_socialengine_dynamic_email_v1" &&
    registrationProbe?.errorType === "manual_review" &&
    /input#name\[name='name'\]/i.test(stringValue(registrationProbe?.reason) ?? "");
  if (stringValue(registrationProbe?.status) && !isOptionalNameResume) return null;
  if (!emailSelector || passwordSelector !== "input[name='password']") return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    !["social-fixture-a.example", "social-fixture-a.example"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) return null;

  const signupUrl = "https://social-fixture-a.example/signup";
  const loginUrl = "https://social-fixture-a.example/login";
  const form = "form#signup_account_form[action='/signup']";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: isOptionalNameResume ? "socialportala_socialengine_optional_name_v2" : "socialportala_socialengine_dynamic_email_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: signupUrl },
      { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact SocialPortalA signup",
        timeoutMs: 1_500,
        errorType: "captcha"
      },
      { action: "fillIfVisible", selector: `${form} input#name[name='name']`, value: "VeriFlow Technical Verification", timeoutMs: 1_000 },
      { action: "fill", selector: `${form} input[type='email']:not([type='hidden'])`, value: "{{email}}" },
      { action: "fill", selector: `${form} input#password[name='password']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input#passconf[name='passconf']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input#username[name='username']`, value: "{{uniqueUsername}}" },
      { action: "selectOption", selector: `${form} select#timezone[name='timezone']`, value: "Europe/Moscow" },
      { action: "check", selector: `${form} input#terms[name='terms']`, checked: true },
      { action: "click", selector: `${form} button#submit[name='submit']` },
      { action: "waitForTimeout", timeoutMs: 3_000 },
      { action: "registrationCheckpoint", registrationUrl: signupUrl, timeoutMs: 120_000, allowLoginAfterRegistration: true },
      {
        action: "openEmailLinkIfAvailable",
        urlContains: "social-fixture-a.example",
        timeoutMs: 45_000,
        pollIntervalMs: 5_000,
        lookbackMs: 300_000,
        open: true
      },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 90_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 80 },
      { action: "screenshot", name: "registration-probe-socialportala" }
    ],
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
