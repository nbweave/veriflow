import { record, array, stringValue, exactSelector } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * Exact OJS 2 registration-only adapter for the observed HNPU contract. OJS 2
 * does not mark firstName, lastName or confirmEmail as required in HTML, so the
 * generic required-field filler cannot complete this form deterministically.
 */
export function buildOjs2RegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const loginResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "ojs2_hnpu_registration_v1" &&
    registrationProbe?.reason === "Registration form is still present after submission" &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint") &&
    Boolean(stringValue(registrationProbe?.screenshotPath));
  if (registrationProbe?.registrationAdapter === "ojs2_hnpu_registration_v1" && !loginResume) return null;
  if (registrationProbe?.registrationAdapter === "ojs2_hnpu_login_resume_v2") return null;
  const submit = record(registrationMap?.submit);
  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='password']" ||
    exactSelector(record(record(registrationMap?.fields)?.passwordConfirmation)) !== "input[name='password2']" ||
    exactSelector(record(record(registrationMap?.fields)?.username)) !== "input[name='username']" ||
    submit?.selector !== "input[type='submit']" ||
    !evidence.includes("form id=registerForm")
  ) return null;

  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  const pathMatch = url.pathname.match(/^\/index\.php\/([a-z0-9_-]+)\/user\/register\/?$/i);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname.toLowerCase() !== "journal-ojs.example" ||
    !pathMatch
  ) return null;
  const expectedAction = new URL(`/index.php/${pathMatch[1]}/user/registerUser`, url).toString();
  if (!evidence.includes(`form action=${expectedAction}`)) return null;

  if (loginResume) {
    const loginUrl = new URL(`/index.php/${pathMatch[1]}/login`, url).toString();
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "ojs2_hnpu_login_resume_v2",
      registrationMapVersion: registrationMap?.version,
      steps: [
        { action: "goto", url: loginUrl },
        {
          action: "openEmailLinkIfAvailable",
          urlContains: "journal-ojs.example",
          saveAs: "emailLink",
          open: true,
          timeoutMs: 30_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        },
        { action: "goto", url: loginUrl },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
        { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 30_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-ojs2-hnpu-login-resume" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  }

  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "ojs2_hnpu_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: url.toString() },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during OJS2 registration probe",
        timeoutMs: 1000,
        errorType: "captcha"
      },
      { action: "waitForSelector", selector: "form#registerForm", timeoutMs: 10_000 },
      { action: "selectOptionIfVisible", selector: "form#registerForm select#locale", preferredValues: ["en_US", "uk_UA"], timeoutMs: 2000 },
      { action: "fill", selector: "form#registerForm input#username", value: "{{uniqueUsername}}" },
      { action: "fill", selector: "form#registerForm input#password", value: "{{sitePassword}}" },
      { action: "fill", selector: "form#registerForm input#password2", value: "{{sitePassword}}" },
      { action: "fill", selector: "form#registerForm input#firstName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#registerForm input#lastName", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "form#registerForm input#email", value: "{{email}}" },
      { action: "fill", selector: "form#registerForm input#confirmEmail", value: "{{email}}" },
      { action: "click", selector: "form#registerForm input[type='submit'].defaultButton" },
      { action: "waitForTimeout", timeoutMs: 3000 },
      { action: "registrationCheckpoint", registrationUrl: url.toString(), timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: url.toString(), timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-ojs2-hnpu" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
