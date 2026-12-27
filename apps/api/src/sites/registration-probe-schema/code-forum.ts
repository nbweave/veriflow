import { record, array, stringValue, exactSelector } from "./primitives";

/**
 * code-fixture-a.example uses a stable legacy form with a five-digit image CAPTCHA and
 * a separate e-mail confirmation-code form. Keep both selectors exact so the
 * adapter cannot be transferred to an unrelated CGI registration page.
 */
export function buildCodeForumARegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
): Record<string, unknown> | null {
  if (!isCodeForumARegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector)) return null;

  const form = "form[name='newmember'][action='/user/access.cgi']";
  const confirmationUrl = "https://code-fixture-a.example/user/access.cgi?w=signup2";
  const confirmationForm = "form[action='/user/access.cgi']:has(input[name='w'][value='signup2'])";
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "codeforuma_image_captcha_email_code_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: registrationUrl },
      { action: "waitForSelector", selector: form, timeoutMs: 30000 },
      { action: "clickIfVisible", selector: "button.fc-cta-consent, button:has-text('AGREE')", timeoutMs: 3000 },
      { action: "fill", selector: `${form} input[name='user']`, value: "{{uniqueUsername}}" },
      { action: "fill", selector: `${form} input[name='pass']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input[name='pass2']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input[name='email']`, value: "{{email}}" },
      { action: "fill", selector: `${form} input[name='email2']`, value: "{{email}}" },
      { action: "check", selector: `${form} input[name='agree']`, checked: true },
      {
        action: "solveImageCaptcha",
        imageSelector: `${form} img[src*='/token.do?token=']`,
        responseSelector: `${form} input[name='token']`,
        timeoutMs: 120000,
        pollIntervalMs: 1000
      },
      { action: "click", selector: `${form} input[type='submit'][value='Submit']` },
      { action: "waitForTimeout", timeoutMs: 3000 },
      { action: "goto", url: confirmationUrl },
      { action: "fill", selector: `${confirmationForm} input[name='user']`, value: "{{uniqueUsername}}" },
      {
        action: "fillEmailVerificationCode",
        selector: `${confirmationForm} input[name='code']`,
        fromContains: "code-fixture-a.example",
        timeoutMs: 180000,
        pollIntervalMs: 5000,
        lookbackMs: 300000
      },
      { action: "click", selector: `${confirmationForm} input[type='submit'][value='Submit']` },
      { action: "waitForTimeout", timeoutMs: 3000 },
      { action: "registrationCheckpoint", registrationUrl: confirmationUrl, timeoutMs: 60000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", timeoutMs: 60000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-authenticated" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

function isCodeForumARegistrationMap(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
) {
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    !["code-fixture-a.example", "code-fixture-a.example"].includes(url.hostname.toLowerCase()) ||
    url.pathname !== "/user/access.cgi" ||
    url.searchParams.get("w") !== "signup" ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='pass']" ||
    exactSelector(fields?.passwordConfirmation) !== "input[name='pass2']"
  ) return false;
  const submit = record(registrationMap?.submit);
  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  return stringValue(submit?.selector) === "input[type='submit']" && evidence.some((value) => /\bform\s+action=\/user\/access\.cgi\b/i.test(value));
}
