import { stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * PunbbForumA uses an e-mail-only PunBB registration followed by a private
 * activation page. Capture that page once before building the exact login and
 * profile-edit phase; never guess a password field or write placement data.
 */
export function buildPunbbForumAPunbbActivationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  usernameSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (stringValue(registrationProbe?.status)) return null;
  if (emailSelector !== "input[name='req_email1']" || usernameSelector !== "input[name='req_username']") return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    url.toString() !== "https://forum-fixture-a.example/forum/register.php" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;

  const form = "form#afocus[action='https://forum-fixture-a.example/forum/register.php?action=register']";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "punbbforuma_punbb_activation_mapping_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: url.toString() },
      { action: "waitForSelector", selector: form, timeoutMs: 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact PunbbForumA signup",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "fill", selector: `${form} #fld1[name='req_email1']`, value: "{{email}}" },
      { action: "fill", selector: `${form} #fld2[name='req_username']`, value: "{{uniqueUsername}}" },
      { action: "click", selector: `${form} input[name='register'][type='submit']` },
      {
        action: "waitForEmailLink",
        urlContains: "forum-fixture-a.example/forum/",
        timeoutMs: 120_000,
        pollIntervalMs: 5_000,
        lookbackMs: 600_000,
        saveAs: "emailLink",
        open: true
      },
      { action: "capturePostRegistrationEvidence", maxFields: 60 },
      { action: "screenshot", name: "registration-probe-punbbforuma-activation" },
      {
        action: "manualReviewIfSelector",
        selector: "body",
        message: "PunbbForumA activation contract captured; exact phase-2 adapter is required",
        timeoutMs: 2_000,
        errorType: "manual_review"
      }
    ],
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
