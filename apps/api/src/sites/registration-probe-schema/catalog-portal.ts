import { stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * CatalogPortalA starts with an e-mail-only WebForms signup. The activation contract
 * is private, so this one-shot probe captures it and deliberately stops before
 * guessing an alias, password, or profile selector.
 */
export function buildCatalogPortalAActivationMappingProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const accountSetupResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "catalogportala_email_activation_mapping_v1" &&
    registrationProbe?.reason === "CatalogPortalA activation contract captured; exact phase-2 adapter is required" &&
    registrationProbe?.errorType === "manual_review" &&
    String(registrationProbe?.stage ?? "").endsWith(":manualReviewIfSelector");
  const exactLoginResume =
    registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "catalogportala_account_setup_v2" &&
    registrationProbe?.reason === "Authenticated mapping login was not confirmed" &&
    registrationProbe?.errorType === "auth" &&
    String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
    /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "");
  if (stringValue(registrationProbe?.status) && !accountSetupResume && !exactLoginResume) return null;
  if (emailSelector !== "input[name='ctl00$cphMain$txtEmail']") return null;
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (
    url.toString() !== "https://catalog-fixture-a.example/SignUp.aspx" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;
  if (exactLoginResume) {
    const loginUrl = "https://catalog-fixture-a.example/Login.aspx";
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "catalogportala_exact_login_resume_v3",
      registrationMapVersion: registrationMap?.version,
      steps: [
        { action: "goto", url: loginUrl },
        { action: "authenticateWithAssignedCredentials", timeoutMs: 60_000 },
        { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 30_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 60 },
        { action: "screenshot", name: "registration-probe-catalogportala-exact-login" }
      ],
      retryPolicy: {
        retryableErrorTypes: [],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  }
  if (accountSetupResume) {
    const loginUrl = "https://catalog-fixture-a.example/Login.aspx";
    return {
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "catalogportala_account_setup_v2",
      registrationMapVersion: registrationMap?.version,
      steps: [
        {
          action: "openEmailLinkIfAvailable",
          urlContains: "catalog-fixture-a.example/AccountSetup.aspx",
          saveAs: "emailLink",
          open: true,
          timeoutMs: 60_000,
          pollIntervalMs: 5_000,
          lookbackMs: 24 * 60 * 60_000
        },
        { action: "waitForSelector", selector: "form#MainForm[action^='./AccountSetup.aspx?accesskey=']", timeoutMs: 10_000 },
        {
          action: "manualReviewIfSelector",
          selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
          message: "CAPTCHA or bot challenge detected during exact CatalogPortalA account setup",
          timeoutMs: 1_000,
          errorType: "captcha"
        },
        { action: "fill", selector: "#cphMain_txtUsername[name='ctl00$cphMain$txtUsername']", value: "{{uniqueUsername}}" },
        { action: "fill", selector: "#cphMain_txtPassword[name='ctl00$cphMain$txtPassword']", value: "{{sitePassword}}" },
        { action: "fill", selector: "#cphMain_txtPasswordReentry[name='ctl00$cphMain$txtPasswordReentry']", value: "{{sitePassword}}" },
        { action: "check", selector: "#cphMain_cbxMailerOptIn[name='ctl00$cphMain$cbxMailerOptIn']", checked: false },
        { action: "click", selector: "#cphMain_btnSubmit[name='ctl00$cphMain$btnSubmit']" },
        { action: "waitForTimeout", timeoutMs: 3_000 },
        { action: "registrationCheckpoint", registrationUrl: loginUrl, timeoutMs: 45_000, allowLoginAfterRegistration: true },
        { action: "verifyFreshAuthenticatedSession", startUrl: loginUrl, timeoutMs: 60_000 },
        { action: "saveCurrentUrl", saveAs: "profileUrl" },
        { action: "capturePostRegistrationEvidence", maxFields: 60 },
        { action: "screenshot", name: "registration-probe-catalogportala-account-setup" }
      ],
      retryPolicy: {
        retryableErrorTypes: [],
        nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review", "timeout", "network", "rate_limited"]
      },
      success: { profileUrl: "{{profileUrl}}" }
    };
  }
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "catalogportala_email_activation_mapping_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: url.toString() },
      { action: "waitForSelector", selector: "form#MainForm[action='./SignUp.aspx']", timeoutMs: 10_000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during exact CatalogPortalA signup",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "fill", selector: "#cphMain_txtFirstName[name='ctl00$cphMain$txtFirstName']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#cphMain_txtLastName[name='ctl00$cphMain$txtLastName']", value: "{{uniqueProfileName}}" },
      { action: "fill", selector: "#cphMain_txtEmail[name='ctl00$cphMain$txtEmail']", value: "{{email}}" },
      { action: "fill", selector: "#cphMain_txtEmailDupe[name='ctl00$cphMain$txtEmailDupe']", value: "{{email}}" },
      { action: "click", selector: "#cphMain_ibtnSubmit[name='ctl00$cphMain$ibtnSubmit']" },
      { action: "waitForTimeout", timeoutMs: 3_000 },
      {
        action: "openEmailLinkIfAvailable",
        urlContains: "catalog-fixture-a.example/",
        saveAs: "emailLink",
        open: true,
        timeoutMs: 120_000,
        pollIntervalMs: 5_000,
        lookbackMs: 60 * 60_000
      },
      { action: "capturePostRegistrationEvidence", maxFields: 60 },
      { action: "screenshot", name: "registration-probe-catalogportala-activation-contract" },
      {
        action: "manualReviewIfSelector",
        selector: "body",
        message: "CatalogPortalA activation contract captured; exact phase-2 adapter is required",
        timeoutMs: 1_000,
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
