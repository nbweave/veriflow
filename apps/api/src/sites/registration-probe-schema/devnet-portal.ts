import { record, stringValue, exactSelector } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact, one-shot DevnetPortalA DevNet registration-only contract. */
export function buildDevnetPortalADevNetRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe?.registrationAdapter === "devnetportala_devnet_registration_v1") return null;
  const fields = record(registrationMap?.fields);
  const exactEmail = "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtEmail']";
  const exactPassword = "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtPassword']";
  const exactConfirmation = "input[name='p$lt$zonContent$wPlc$p$lt$ctl00$wRF$txtConfirmPassword']";
  const recoverableCaptchaStop =
    registrationProbe?.status === "failed" &&
    !stringValue(registrationProbe?.registrationAdapter) &&
    registrationProbe?.reason === "CAPTCHA blocks registration completion" &&
    registrationProbe?.errorType === "captcha" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  if (
    (registrationProbe?.status === "failed" && !recoverableCaptchaStop) ||
    emailSelector !== exactEmail ||
    passwordSelector !== exactPassword ||
    exactSelector(fields?.passwordConfirmation) !== exactConfirmation
  ) return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    url.toString() !== "https://devnet.devnet-fixture-a.example/register" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;
  const loginUrl = "https://devnet.devnet-fixture-a.example/sign-in";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "devnetportala_devnet_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: url.toString() },
      { action: "waitForSelector", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtFirstName", timeoutMs: 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected during exact DevnetPortalA registration probe",
        timeoutMs: 1000,
        errorType: "captcha"
      },
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtFirstName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtLastName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtEmail", value: "{{email}}" },
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtPassword", value: "{{sitePassword}}" },
      { action: "fill", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_txtConfirmPassword", value: "{{sitePassword}}" },
      {
        action: "manualReviewIfSelector",
        selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_ctlCaptcha_captcha, .g-recaptcha, iframe[src*='recaptcha']",
        message: "CAPTCHA detected immediately before exact DevnetPortalA registration submit",
        timeoutMs: 2000,
        errorType: "captcha"
      },
      { action: "click", selector: "#p_lt_zonContent_wPlc_p_lt_ctl00_wRF_btnOK" },
      { action: "waitForTimeout", timeoutMs: 3000 },
      {
        action: "openEmailLinkIfAvailable",
        urlContains: "devnet.devnet-fixture-a.example",
        saveAs: "emailLink",
        open: true,
        timeoutMs: 60_000,
        pollIntervalMs: 5_000,
        lookbackMs: 60 * 60_000
      },
      { action: "registrationCheckpoint", registrationUrl: url.toString(), timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-devnetportala-devnet" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
