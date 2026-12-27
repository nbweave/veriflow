import { record, array, stringValue, type Step } from "./primitives";

/**
 * Account creation can succeed while the mandatory cookie-cleared login check
 * returns to /register. In that state the visible CAPTCHA still belongs to the
 * registration form. Resume from credentials only: the worker follows the
 * single guarded login link and never fills or submits registration again.
 */
export function buildCaptchaRegistrationFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const previousAdapter = stringValue(registrationProbe?.registrationAdapter);
  const initialCaptchaFailure =
    registrationProbe?.reason === "CAPTCHA blocks authenticated mapping" &&
    registrationProbe?.errorType === "captcha" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession");
  const initialLoginNavigationFailure =
    registrationProbe?.reason === "No usable login form for authenticated mapping" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession");
  const continuingFreshLoginResume = previousAdapter === "captcha_registration_fresh_login_resume_v1";
  const passwordRecoveryEstablishedSession =
    previousAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "WoWonder password recovery did not expose a usable login form" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderPasswordRecovery");
  if (
    registrationProbe?.status !== "failed" ||
    (!initialCaptchaFailure && !initialLoginNavigationFailure && !continuingFreshLoginResume && !passwordRecoveryEstablishedSession) ||
    !stringValue(registrationProbe?.screenshotPath) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "") ||
    !emailSelector ||
    !passwordSelector
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const hasSameSiteReadBlogExample = array(registrationMap?.discoveredEntryLinks)
      .map(record)
      .map((entry) => stringValue(entry?.url))
      .filter((value): value is string => Boolean(value))
      .some((value) => {
        try {
          const example = new URL(value, registration);
          return example.hostname === registration.hostname && /\/read-blog\//i.test(example.pathname);
        } catch {
          return false;
        }
      });
    if (!/\/register\/?$/i.test(registration.pathname) || !hasSameSiteReadBlogExample) return null;

    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "captcha_registration_fresh_login_resume_v1",
      registrationMapVersion: registrationMap?.version,
      steps: [
        { action: "goto", url: passwordRecoveryEstablishedSession ? new URL("/welcome", registration).toString() : registration.toString() },
        { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-fresh-login-resume" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  } catch {
    return null;
  }
}

/**
 * A solved CAPTCHA widget commonly remains visible after WoWonder reports a
 * successful account creation and sends an activation email. If an older
 * checkpoint mistook that persistent iframe for an unsolved challenge, resume
 * from the mailbox only; never submit the registration form a second time.
 */
export function buildCaptchaRegistrationEmailResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const initialCaptchaCheckpointFailure =
    registrationProbe?.reason === "CAPTCHA blocks registration completion" &&
    registrationProbe?.errorType === "captcha" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  const incompleteActivationResume =
    registrationProbe?.reason === "Login after registration was not confirmed" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  const freshLoginInactiveAccount =
    registrationProbe?.registrationAdapter === "captcha_registration_fresh_login_resume_v1" &&
    registrationProbe?.reason === "Authenticated mapping credentials were rejected" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession");
  const freshRegistrationAwaitingActivation =
    !stringValue(registrationProbe?.registrationAdapter) &&
    registrationProbe?.reason === "Authenticated mapping credentials were rejected" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession");
  const legacyEmailConfirmationResume =
    registrationProbe?.reason === "Email confirmation is required before registration can continue" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
  const staleActivationLinkLookup =
    registrationProbe?.reason === "Magic link not found" &&
    registrationProbe?.errorType === "timeout" &&
    String(registrationProbe?.stage ?? "").endsWith(":waitForEmailLink");
  const incorrectMailLinkSelected =
    registrationProbe?.reason === "WoWonder activation link did not open the expected same-site path" &&
    registrationProbe?.errorType === "manual_review" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderEmailActivation");
  const activationLoginRouteMissing =
    registrationProbe?.registrationAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "WoWonder assigned login did not open the expected activation path" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderEmailActivation");
  const passwordRecoveryCaptchaDeferred =
    registrationProbe?.registrationAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "CAPTCHA blocks WoWonder password recovery" &&
    registrationProbe?.errorType === "captcha" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderPasswordRecovery");
  const passwordRecoveryFormMismatch =
    registrationProbe?.registrationAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "Exact WoWonder password reset form was not ready" &&
    registrationProbe?.errorType === "manual_review" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderPasswordRecovery");
  const passwordRecoveryStartFormMismatch =
    registrationProbe?.registrationAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "Exact WoWonder password recovery form was not found" &&
    registrationProbe?.errorType === "manual_review" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderPasswordRecovery");
  const passwordRecoveryAcceptanceSignalMismatch =
    registrationProbe?.registrationAdapter === "captcha_registration_email_confirmation_resume_v1" &&
    registrationProbe?.reason === "WoWonder password recovery request was not accepted" &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderPasswordRecovery");
  const controlledRecoveryStateGuard =
    registrationProbe?.reason === "Controlled retry cancelled before submit after recovery state mismatch" &&
    registrationProbe?.errorType === "manual_review" &&
    registrationProbe?.stage === "controlled_recovery_state_guard";
  const activationLinkDeliveryDetected =
    registrationProbe?.reason === "WoWonder activation-code input did not appear" &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":completeWoWonderEmailActivation");
  if (
    registrationProbe?.status !== "failed" ||
    (!initialCaptchaCheckpointFailure && !incompleteActivationResume && !freshLoginInactiveAccount && !freshRegistrationAwaitingActivation && !legacyEmailConfirmationResume && !staleActivationLinkLookup && !incorrectMailLinkSelected && !activationLoginRouteMissing && !passwordRecoveryCaptchaDeferred && !passwordRecoveryFormMismatch && !passwordRecoveryStartFormMismatch && !passwordRecoveryAcceptanceSignalMismatch && !controlledRecoveryStateGuard && !activationLinkDeliveryDetected) ||
    (!controlledRecoveryStateGuard && !stringValue(registrationProbe?.screenshotPath)) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "") ||
    !emailSelector ||
    !passwordSelector
  ) return null;

  try {
    const registration = new URL(registrationUrl);
    const publicExamples = array(registrationMap?.discoveredEntryLinks)
      .map(record)
      .map((entry) => stringValue(entry?.url))
      .filter((value): value is string => Boolean(value));
    const hasSameSiteReadBlogExample = publicExamples.some((value) => {
      try {
        const example = new URL(value, registration);
        return example.hostname === registration.hostname && /\/read-blog\//i.test(example.pathname);
      } catch {
        return false;
      }
    });
    if (!/\/register\/?$/i.test(registration.pathname) || !hasSameSiteReadBlogExample) return null;

    const activationSteps: Step[] = activationLoginRouteMissing || passwordRecoveryCaptchaDeferred || passwordRecoveryFormMismatch || passwordRecoveryStartFormMismatch || passwordRecoveryAcceptanceSignalMismatch || controlledRecoveryStateGuard
      ? [
          { action: "goto", url: new URL("/forgot-password", registration).toString() },
          {
            action: "completeWoWonderPasswordRecovery",
            fromContains: registration.hostname,
            timeoutMs: 300_000,
            pollIntervalMs: 5_000
          }
        ]
      : [
          {
            action: "goto",
            url: new URL("/welcome", registration).toString()
          },
          {
            action: "openEmailLinkIfAvailable",
            urlContains: registration.hostname,
            fromContains: registration.hostname,
            saveAs: "emailLink",
            open: true,
            timeoutMs: 60_000,
            pollIntervalMs: 5_000,
            lookbackMs: 24 * 60 * 60_000
          },
          {
            action: "completeWoWonderEmailActivation",
            activationPath: "/user-activation",
            fromContains: registration.hostname,
            timeoutMs: 300_000,
            pollIntervalMs: 5_000
          }
        ];

    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "captcha_registration_email_confirmation_resume_v1",
      registrationMapVersion: registrationMap?.version,
      steps: [
        ...activationSteps,
        { action: "registrationCheckpoint", registrationUrl, timeoutMs: 60_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-email-confirmed" }
      ],
      retryPolicy: {
        retryableErrorTypes: ["timeout", "network", "rate_limited"],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  } catch {
    return null;
  }
}
