import { stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact, one-shot Sngine signup for the observed network-fixture-a.example contract. */
export function buildSngineNetworkASngineRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const neutralNameCorrection =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "snginenetworka_sngine_registration_v1" &&
    registrationProbe?.reason === "Registration form is still present after submission" &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  if (stringValue(registrationProbe?.status) && !neutralNameCorrection) return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    url.toString() !== "https://network-fixture-a.example/signup" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;
  const form = "form.js_ajax-forms[data-url='core/signup.php']";
  const loginUrl = "https://network-fixture-a.example/signin";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: neutralNameCorrection ? "snginenetworka_sngine_neutral_name_fix_v2" : "snginenetworka_sngine_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: url.toString() },
      { action: "waitForSelector", selector: form, timeoutMs: 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact sngine-network-a signup",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "fill", selector: `${form} input[name='first_name']`, value: "Alex" },
      { action: "fill", selector: `${form} input[name='last_name']`, value: "Morgan" },
      { action: "fill", selector: `${form} input[name='username']`, value: "{{uniqueUsername}}" },
      { action: "fill", selector: `${form} input[name='email']`, value: "{{email}}" },
      { action: "fill", selector: `${form} input[name='password']`, value: "{{sitePassword}}" },
      { action: "click", selector: `${form} button[type='submit']` },
      { action: "waitForTimeout", timeoutMs: 1_500 },
      { action: "selectOptionIfVisible", selector: `${form} select[name='gender']`, preferredValues: ["3"], timeoutMs: 2_000 },
      { action: "checkIfVisible", selector: `${form} input[name='privacy_agree']`, checked: true, timeoutMs: 2_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected before final sngine-network-a signup submit",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "clickIfVisible", selector: `${form} button[type='submit']`, timeoutMs: 2_000 },
      { action: "waitForTimeout", timeoutMs: 3_000 },
      { action: "registrationCheckpoint", registrationUrl: url.toString(), timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 60 },
      { action: "screenshot", name: "registration-probe-snginenetworka-sngine" }
    ],
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
