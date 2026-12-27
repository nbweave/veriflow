import { stringValue, type Step } from "./primitives";

/**
 * MathForumA can complete its WebForms registration but the historical
 * registration URL exposes no safe login navigation. Resume only at the
 * separately observed, CAPTCHA-free login form and never submit signup again.
 */
export function buildMathForumAFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const initialLoginResume =
    registrationProbe?.status === "failed" &&
    !stringValue(registrationProbe?.registrationAdapter) &&
    registrationProbe?.reason === "No usable login form for authenticated mapping" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession");
  const activationResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "mathforuma_exact_login_resume_v1" &&
    registrationProbe?.reason === "Authenticated mapping login was not confirmed" &&
    registrationProbe?.errorType === "auth" &&
    /:(?:authenticateWithAssignedCredentials|verifyFreshAuthenticatedSession)$/.test(String(registrationProbe?.stage ?? ""));
  if (
    (!initialLoginResume && !activationResume) ||
    !stringValue(registrationProbe?.screenshotPath) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "") ||
    emailSelector !== "input[name='ctl00$MainContent$MembershipSignUp1$txtEmail']" ||
    passwordSelector !== "input[name='ctl00$MainContent$MembershipSignUp1$txtPassword']"
  ) return null;
  let registration: URL;
  try {
    registration = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    registration.protocol !== "https:" ||
    !["math-fixture-a.example", "math-fixture-a.example"].includes(registration.hostname.toLowerCase()) ||
    registration.pathname.replace(/\/+$/, "") !== "/register"
  ) return null;
  const loginUrl = new URL("https://math-fixture-a.example/login").toString();
  const activationSteps: Step[] = activationResume
    ? [
        {
          action: "openEmailLinkIfAvailable",
          urlContains: "math-fixture-a.example",
          fromContains: "math-fixture-a.example",
          saveAs: "emailLink",
          open: true,
          timeoutMs: 60_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        },
        { action: "goto", url: loginUrl }
      ]
    : [];
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: activationResume ? "mathforuma_email_activation_resume_v2" : "mathforuma_exact_login_resume_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: loginUrl },
      ...activationSteps,
      { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
      { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 30_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-mathforuma-login-resume" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
