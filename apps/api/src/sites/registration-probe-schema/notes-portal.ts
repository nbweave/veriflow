import { stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact free-account registration for Notes Portal's documented API workflow. */
export function buildNotesPortalARegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const previousAdapter = stringValue(registrationProbe?.registrationAdapter);
  const isCloudflareTimeoutResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.errorType === "timeout" &&
    previousAdapter === "notesportala_exact_registration_v1" &&
    /form#register-form/i.test(stringValue(registrationProbe?.reason) ?? "");
  if (stringValue(registrationProbe?.status) && !isCloudflareTimeoutResume) return null;
  if (emailSelector !== "input[name='email']" || passwordSelector !== "input[name='password']") return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "notes-fixture-a.example" ||
    url.pathname !== "/account/register" ||
    url.username ||
    url.password ||
    url.hash
  ) return null;

  const freeRegistrationUrl = "https://notes-fixture-a.example/account/register";
  const loginUrl = "https://notes-fixture-a.example/account/login";
  const form = "form#register-form";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: isCloudflareTimeoutResume ? "notesportala_cloudflare_turnstile_v2" : "notesportala_exact_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: freeRegistrationUrl },
      ...(isCloudflareTimeoutResume
        ? [
            { action: "waitForTimeout", timeoutMs: 2_500 },
            {
              action: "solveTurnstile",
              provider: "capmonster",
              optional: true,
              timeoutMs: 120_000,
              pollIntervalMs: 5_000
            },
            { action: "waitForTimeout", timeoutMs: 5_000 }
          ]
        : []),
      { action: "waitForSelector", selector: form, timeoutMs: isCloudflareTimeoutResume ? 30_000 : 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact Notes Portal signup",
        timeoutMs: 1_500,
        errorType: "captcha"
      },
      { action: "fill", selector: `${form} #email[name='email']`, value: "{{email}}" },
      { action: "fill", selector: `${form} #confirm_email[name='confirm_email']`, value: "{{email}}" },
      { action: "fill", selector: `${form} #password[name='password']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} #confirm_password[name='confirm_password']`, value: "{{sitePassword}}" },
      { action: "click", selector: `${form} input[type='submit']` },
      { action: "waitForTimeout", timeoutMs: 2_500 },
      { action: "registrationCheckpoint", registrationUrl: freeRegistrationUrl, timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 60 },
      { action: "screenshot", name: "registration-probe-notesportala" }
    ],
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
