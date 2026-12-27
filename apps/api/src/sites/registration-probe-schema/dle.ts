import { record, array, stringValue, exactSelector } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

/**
 * DataLife Engine sites in the supplied inventory share an exact registration
 * contract and expose public user pages. Some installations show a rules page
 * first, so accept it only inside the registration form before filling the
 * stable DLE fields and solving its own anti-bot image.
 */
export function buildDleRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
): Record<string, unknown> | null {
  const submitSelector = isDleRegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector);
  if (!submitSelector) return null;

  const form = "form#registration[name='registration']";
  const homeUrl = new URL("/", registrationUrl).toString();
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "dle_image_captcha_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: registrationUrl },
      { action: "acceptDleRegistrationRulesIfPresent", timeoutMs: 10_000 },
      { action: "waitForSelector", selector: `${form} input[name='name']`, timeoutMs: 30000 },
      { action: "fill", selector: `${form} input[name='name']`, value: "{{uniqueUsername}}" },
      { action: "fill", selector: `${form} input[name='password1']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input[name='password2']`, value: "{{sitePassword}}" },
      { action: "fill", selector: `${form} input[name='email']`, value: "{{email}}" },
      {
        action: "solveImageCaptcha",
        imageSelector: `${form} img[src*='engine/modules/antibot']`,
        responseSelector: `${form} input[name='sec_code']`,
        timeoutMs: 120000,
        pollIntervalMs: 1000,
        optional: true
      },
      { action: "submitDleRegistration", timeoutMs: 10_000 },
      { action: "waitForTimeout", timeoutMs: 3000 },
      { action: "registrationCheckpoint", registrationUrl, timeoutMs: 90000, allowLoginAfterRegistration: true },
      // DLE often returns to its registration/rules page after creating the
      // account. Start the cookie-clean login proof from its public home page.
      { action: "goto", url: homeUrl },
      { action: "verifyFreshAuthenticatedSession", startUrl: homeUrl, timeoutMs: 60000 },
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

function isDleRegistrationMap(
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
    return null;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.pathname.replace(/\/+$/, "").toLowerCase() !== "/index.php" ||
    url.searchParams.get("do") !== "register" ||
    emailSelector !== "input[name='email']" ||
    passwordSelector !== "input[name='password1']" ||
    exactSelector(fields?.passwordConfirmation) !== "input[name='password2']" ||
    exactSelector(fields?.username) !== "input[name='name']"
  ) return null;

  const submit = record(registrationMap?.submit);
  const submitSelector = stringValue(submit?.selector);
  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (
    !["button[name='submit']", "input[name='submit']"].includes(submitSelector ?? "") ||
    !evidence.includes("form id=registration") ||
    !evidence.includes("form name=registration")
  ) return null;

  const publicExamples = array(registrationMap?.discoveredEntryLinks)
    .map(record)
    .filter((entry) => stringValue(entry?.evidence) === "linkbuilding_workbook_public_example")
    .map((entry) => stringValue(entry?.url))
    .filter((value): value is string => Boolean(value));
  const hasPublicUserExample = publicExamples.some((value) => {
    try {
      const example = new URL(value);
      return /\/user\/[^/]+\/?$/i.test(example.pathname) || (example.pathname.toLowerCase().endsWith("/index.php") && example.searchParams.get("subaction") === "userinfo" && Boolean(example.searchParams.get("user")));
    } catch {
      return false;
    }
  });
  const familyContract = record(registrationMap?.familyBrowserContract);
  const persistedOnlyPublicProfileRelaxation = familyContract?.family === "dle" &&
    familyContract?.publicProfileRequired === false &&
    registrationMap?.publicProfileRequired === false;
  return hasPublicUserExample || persistedOnlyPublicProfileRelaxation ? submitSelector! : null;
}

/**
 * DLE can create the account yet return to its registration form. Recover only
 * through the assigned credentials and a workbook-proven same-site owner URL;
 * this path never opens or submits the registration form and never solves a
 * CAPTCHA.
 */
export function buildDleCheckpointFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!isDleRegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector)) return null;
  const assignedUsername = stringValue(registrationProbe?.assignedUsername);
  if (!isDleCheckpointFalseNegative(registrationProbe) || !assignedUsername || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(assignedUsername)) return null;

  const assignedProfileUrl = exactDleAssignedProfileUrl(registrationMap, registrationUrl, assignedUsername);
  if (!assignedProfileUrl) return null;
  const homeUrl = new URL("/", registrationUrl).toString();
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "dle_fresh_login_resume_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: homeUrl },
      { action: "verifyFreshAuthenticatedSession", startUrl: homeUrl, timeoutMs: 60_000 },
      { action: "goto", url: assignedProfileUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected during DLE checkpoint recovery",
        timeoutMs: 1_000,
        errorType: "captcha"
      },
      { action: "openDleProfileEdit", timeoutMs: 10_000 },
      { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-dle-checkpoint-login-recovery" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

function isDleCheckpointFalseNegative(registrationProbe: Record<string, unknown> | null) {
  if (!registrationProbe || !isDleRegistrationCheckpointFailure(registrationProbe)) return false;
  return !hasDleCheckpointValidationDiagnostics(registrationProbe) &&
    [
      "Registration form is still present after submission",
      "Registration completion could not be confirmed",
      "Registration outcome is ambiguous"
    ].includes(String(registrationProbe?.reason ?? ""));
}

export function isDleRegistrationCheckpointFailure(registrationProbe: Record<string, unknown> | null) {
  return registrationProbe?.status === "failed" &&
    registrationProbe?.registrationAdapter === "dle_image_captcha_v1" &&
    registrationProbe?.errorType === "validation" &&
    String(registrationProbe?.stage ?? "").endsWith(":registrationCheckpoint");
}

function hasDleCheckpointValidationDiagnostics(registrationProbe: Record<string, unknown>) {
  if (hasNonEmptyValidationArrays(registrationProbe)) return true;
  return [registrationProbe.context, registrationProbe.evidence]
    .some((value) => hasNestedValidationDiagnostics(value));
}

function hasNestedValidationDiagnostics(input: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (Array.isArray(input)) return input.some((value) => hasNestedValidationDiagnostics(value, depth + 1));
  const value = record(input);
  if (!value) return false;
  if (hasNonEmptyValidationArrays(value)) return true;
  return Object.values(value).some((entry) => hasNestedValidationDiagnostics(entry, depth + 1));
}

function hasNonEmptyValidationArrays(input: Record<string, unknown>) {
  return [input.validationMessages, input.invalidFields]
    .some((value) => Array.isArray(value) && value.length > 0);
}

function exactDleAssignedProfileUrl(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  assignedUsername: string
) {
  let registration: URL;
  try {
    registration = new URL(registrationUrl);
  } catch {
    return null;
  }
  const entries = array(registrationMap?.discoveredEntryLinks).map(record);
  const exactSameSiteProfile = entries.some((entry) => {
    if (stringValue(entry?.evidence) !== "linkbuilding_workbook_public_example") return false;
    const href = stringValue(entry?.url);
    if (!href) return false;
    try {
      const profile = new URL(href, registration);
      return ["http:", "https:"].includes(profile.protocol) &&
        profile.hostname.toLowerCase().replace(/^www\./, "") === registration.hostname.toLowerCase().replace(/^www\./, "") &&
        !profile.username &&
        !profile.password &&
        !profile.search &&
        !profile.hash &&
        /\/user\/[^/]+\/?$/i.test(profile.pathname);
    } catch {
      return false;
    }
  });
  return exactSameSiteProfile
    ? new URL(`/user/${encodeURIComponent(assignedUsername)}/`, registration).toString()
    : null;
}

/**
 * DLE may create the account and then return to its rules page. A second job
 * is already a cookie-clean verification, so resume at the public home page
 * and authenticate the assigned account without solving or submitting the
 * registration CAPTCHA again.
 */
export function buildDleFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!isDleRegistrationMap(registrationMap, registrationUrl, fields, emailSelector, passwordSelector)) return null;
  if (
    registrationProbe?.status !== "failed" ||
    registrationProbe?.registrationAdapter !== "dle_image_captcha_v1" ||
    registrationProbe?.reason !== "No usable login form for authenticated mapping" ||
    registrationProbe?.errorType !== "auth" ||
    !String(registrationProbe?.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") ||
    !stringValue(registrationProbe?.screenshotPath) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "")
  ) return null;

  const homeUrl = new URL("/", registrationUrl).toString();
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "dle_fresh_login_resume_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: homeUrl },
      { action: "verifyFreshAuthenticatedSession", startUrl: homeUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-dle-fresh-login" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
