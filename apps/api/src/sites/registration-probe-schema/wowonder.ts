import { record, array, stringValue, exactSelector, exactSubmitControlSelector, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * Some WoWonder installations require a complete profile during signup. This
 * adapter is enabled only for the exact, fully observed form contract: using
 * the generic required-field filler here would either omit file/date fields or
 * risk uploading to an unrelated control.
 */
export function buildWoWonderExtendedRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  passwordSelector: string | null
): Record<string, unknown> | null {
  const contract = record(registrationMap?.extendedRegistration);
  const expectedContract: Record<string, string> = {
    kind: "wowonder_extended_v1",
    formSelector: "form#register",
    usernameSelector: "#username",
    emailSelector: "#email",
    firstNameSelector: "#first_name",
    lastNameSelector: "#last_name",
    passwordSelector: "#password",
    passwordConfirmationSelector: "#confirm_password",
    birthdaySelector: "#birthday",
    relationshipSelector: "#relationship",
    aboutSelector: "#about",
    schoolSelector: "#school",
    workingSelector: "#working",
    genderSelector: "#gender",
    avatarSelector: "#register_avatar",
    coverSelector: "#register_cover",
    termsSelector: "#accept_terms",
    locationButtonSelector: "#vev-register-location-btn",
    locationStatusSelector: "#vev-register-location-status",
    latitudeSelector: "#register_lat",
    longitudeSelector: "#register_lng",
    accuracySelector: "#register_accuracy",
    locationSourceSelector: "#register_location_source",
    submitSelector: "#sign_submit"
  };
  if (!contract || Object.entries(expectedContract).some(([key, value]) => contract[key] !== value)) return null;
  if (
    ![expectedContract.emailSelector, "input[name='email']"].includes(emailSelector ?? "") ||
    ![expectedContract.passwordSelector, "input[name='password']"].includes(passwordSelector ?? "")
  ) return null;

  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, "") !== "/register") {
    return null;
  }

  const steps: Step[] = [
    { action: "goto", url: url.toString() },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA detected during extended WoWonder registration probe",
      timeoutMs: 1000,
      errorType: "captcha"
    },
    { action: "waitForSelector", selector: "form#register", timeoutMs: 10_000 },
    { action: "verifyPreciseRegistrationGeolocation", timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA or bot challenge detected during extended WoWonder registration probe",
      timeoutMs: 2000,
      errorType: "captcha"
    },
    { action: "fill", selector: "#username", value: "{{uniqueUsername}}" },
    { action: "fill", selector: "#email", value: "{{email}}" },
    { action: "fill", selector: "#first_name", value: "{{uniqueProfileName}}" },
    { action: "fill", selector: "#last_name", value: "{{uniqueProfileName}}" },
    { action: "fill", selector: "#password", value: "{{sitePassword}}" },
    { action: "fill", selector: "#confirm_password", value: "{{sitePassword}}" },
    { action: "fill", selector: "#birthday", value: "1990-01-01" },
    { action: "selectOptionIfVisible", selector: "#relationship", preferredValues: ["single", "1"], timeoutMs: 2000 },
    { action: "fill", selector: "#about", value: "Neutral profile used for an authorized automated publishing workflow." },
    { action: "fill", selector: "#school", value: "Independent" },
    { action: "fill", selector: "#working", value: "Independent" },
    { action: "selectOptionIfVisible", selector: "#gender", preferredValues: ["other", "female", "male", "2", "1"], timeoutMs: 2000 },
    { action: "uploadNeutralRegistrationImage", selector: "#register_avatar", role: "avatar", timeoutMs: 10_000 },
    { action: "uploadNeutralRegistrationImage", selector: "#register_cover", role: "cover", timeoutMs: 10_000 },
    { action: "check", selector: "#accept_terms", checked: true },
    { action: "click", selector: "#sign_submit" },
    { action: "waitForTimeout", timeoutMs: 3000 },
    { action: "registrationCheckpoint", registrationUrl: url.toString(), timeoutMs: 45_000, allowLoginAfterRegistration: true },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 30_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-wowonder-extended" }
  ];
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "wowonder_extended_registration_v1",
    registrationMapVersion: registrationMap?.version,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

export function isExactWoWonderStandardRegistrationContract(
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
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname.replace(/\/+$/, "") !== "/register"
  ) return false;

  const submit = record(registrationMap?.submit);
  const evidence = array(submit?.evidence).map(stringValue).filter(Boolean);
  const termsSelectors = array(registrationMap?.requiredCheckboxes)
    .map(record)
    .map((item) => stringValue(item?.selector))
    .filter(Boolean);
  return emailSelector === "input[name='email']" &&
    passwordSelector === "input[name='password']" &&
    exactSelector(fields?.passwordConfirmation) === "input[name='confirm_password']" &&
    exactSelector(fields?.username) === "input[name='username']" &&
    exactSubmitControlSelector(submit?.selector) === "#sign_submit" &&
    evidence.includes("form id=register") &&
    evidence.includes("browser verified accept_terms enables #sign_submit") &&
    termsSelectors.some((selector) => selector === "#accept_terms" || selector === "input[name='accept_terms']");
}
