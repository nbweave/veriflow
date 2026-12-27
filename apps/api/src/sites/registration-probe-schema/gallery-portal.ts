import { record, stringValue, exactSelector } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/** Exact, one-shot GalleryPortalA registration contract. */
export function buildGalleryPortalAExactRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const exactContractRecovery =
    registrationProbe?.status === "failed" &&
    !stringValue(registrationProbe?.registrationAdapter) &&
    registrationProbe?.errorType === "validation" &&
    registrationProbe?.stage === "registration_contract_mismatch" &&
    String(registrationProbe?.reason ?? "").startsWith("Exact GalleryPortalA registration was not submitted");
  const neutralSelectorCorrection =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "galleryportala_exact_registration_v1" &&
    registrationProbe?.errorType === "timeout" &&
    String(registrationProbe?.stage ?? "").endsWith(":check") &&
    /#f15.*who_am_i.*value=.*None/i.test(String(registrationProbe?.reason ?? ""));
  const emailConfirmationResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "galleryportala_exact_registration_selector_fix_v2" &&
    registrationProbe?.reason === "Email confirmation is required before registration can continue" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint") &&
    /^[a-z0-9][a-z0-9._-]{1,47}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "");
  const loginAfterActivation =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "galleryportala_email_confirmation_resume_v3" &&
    registrationProbe?.errorType === "timeout" &&
    String(registrationProbe?.stage ?? "").endsWith(":goto") &&
    /https:\/\/gallery-fixture-a\.example\/users\/login/i.test(String(registrationProbe?.reason ?? "")) &&
    /^[a-z0-9][a-z0-9._-]{1,47}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "");
  if (
    (!exactContractRecovery && !neutralSelectorCorrection && !emailConfirmationResume && !loginAfterActivation) ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='password']" ||
    exactSelector(record(record(registrationMap?.fields)?.passwordConfirmation)) !== "input[name='password_confirm']"
  ) return null;
  let registration: URL;
  try {
    registration = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (registration.toString() !== "https://gallery-fixture-a.example/users/registration") return null;
  const loginUrl = "https://gallery-fixture-a.example/users/login";
  if (loginAfterActivation) {
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "galleryportala_exact_login_after_activation_v4",
      registrationMapVersion: registrationMap?.version,
      steps: [
        { action: "goto", url: loginUrl },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
        { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 30_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-galleryportala-login-after-activation" }
      ],
      retryPolicy: {
        retryableErrorTypes: [],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  }
  if (emailConfirmationResume) {
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "galleryportala_email_confirmation_resume_v3",
      registrationMapVersion: registrationMap?.version,
      steps: [
        {
          action: "openEmailLinkIfAvailable",
          urlContains: "https://gallery-fixture-a.example/",
          fromContains: "gallery-fixture-a.example",
          saveAs: "emailLink",
          open: true,
          timeoutMs: 120_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        },
        { action: "goto", url: loginUrl },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
        { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 30_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 40 },
        { action: "screenshot", name: "registration-probe-galleryportala-email-confirmation" }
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
    registrationAdapter: neutralSelectorCorrection
      ? "galleryportala_exact_registration_selector_fix_v2"
      : "galleryportala_exact_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: registration.toString() },
      { action: "waitForSelector", selector: "form#registrationForm", timeoutMs: 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact GalleryPortalA registration probe",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "fill", selector: "#f1[name='firstname']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#f2[name='lastname']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#f3[name='email']", value: "{{email}}" },
      { action: "fill", selector: "#f5[name='username']", value: "{{uniqueUsername}}" },
      { action: "fill", selector: "#f6[name='password']", value: "{{sitePassword}}" },
      { action: "fill", selector: "#f7[name='password_confirm']", value: "{{sitePassword}}" },
      { action: "check", selector: "#f15[name='who_am_i[]'][value='None of these']", checked: true },
      { action: "check", selector: "#f8[name='terms'][value='1']", checked: true },
      { action: "click", selector: "#registrationSubmitButton" },
      { action: "waitForTimeout", timeoutMs: 3_000 },
      { action: "registrationCheckpoint", registrationUrl: registration.toString(), timeoutMs: 45_000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-galleryportala-exact-registration" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
