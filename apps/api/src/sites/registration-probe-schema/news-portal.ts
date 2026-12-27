import { record, array, stringValue } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";

export function buildNewsPortalAEmailConfirmationResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!isNewsPortalARegistrationMap(registrationMap, registrationUrl, emailSelector)) return null;
  if (
    registrationProbe?.status !== "failed" ||
    registrationProbe?.reason !== "Magic link not found" ||
    !String(registrationProbe?.stage ?? "").endsWith(":waitForEmailLink") ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe?.assignedUsername) ?? "")
  ) return null;

  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "news_portal_a_email_confirmation_resume_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      {
        action: "waitForEmailLink",
        urlContains: "news-fixture-a.example",
        saveAs: "emailLink",
        open: true,
        timeoutMs: 600000,
        pollIntervalMs: 10000
      },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected after opening the NewsPortalA confirmation link",
        timeoutMs: 2000,
        errorType: "captcha"
      },
      { action: "registrationCheckpoint", registrationUrl, timeoutMs: 90000, allowLoginAfterRegistration: true },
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

/**
 * NewsPortalA deliberately rotates the names/ids of its identity fields. The form
 * structure itself is stable: the two public email controls, form action,
 * password order and date-of-birth selects are deterministic. Keep this
 * adapter registration-only and never touch the optional bio/picture fields.
 */
export function buildNewsPortalARegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null
): Record<string, unknown> | null {
  if (!isNewsPortalARegistrationMap(registrationMap, registrationUrl, emailSelector)) return null;

  const form = "form[action$='/signup']";
  const profileText = `${form} input[size='25']:not(#eml):not(#foo)`;
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "news_portal_a_dynamic_form_v1",
    registrationMapVersion: registrationMap?.version,
    steps: [
      { action: "goto", url: registrationUrl },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA detected during NewsPortalA registration-only probe",
        timeoutMs: 1000,
        errorType: "captcha"
      },
      { action: "waitForSelector", selector: form, timeoutMs: 30000 },
      {
        action: "manualReviewIfSelector",
        selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
        message: "CAPTCHA or bot challenge detected during NewsPortalA registration-only probe",
        timeoutMs: 2000,
        errorType: "captcha"
      },
      { action: "fill", selector: `${form} #eml`, value: "{{email}}" },
      { action: "fill", selector: `${form} #foo`, value: "{{email}}" },
      { action: "fill", selector: `${form} input[size='12']:not([type='password'])`, value: "{{uniqueUsername}}" },
      { action: "fill", selector: "input[type='password'] >> nth=0", value: "{{sitePassword}}" },
      { action: "fill", selector: "input[type='password'] >> nth=1", value: "{{sitePassword}}" },
      { action: "fill", selector: `:nth-match(${profileText}, 1)`, value: "{{uniqueProfileName}}" },
      { action: "fill", selector: `:nth-match(${profileText}, 2)`, value: "Springfield" },
      { action: "selectOption", selector: `${form} select[name='dobm']`, value: "1" },
      { action: "selectOption", selector: `${form} select[name='dobd']`, value: "15" },
      { action: "selectOption", selector: `${form} select[name='doby']`, value: "1990" },
      { action: "click", selector: `${form} input[type='submit'][value='Create User']` },
      { action: "waitForTimeout", timeoutMs: 3000 },
      {
        action: "waitForEmailLink",
        urlContains: "news-fixture-a.example",
        saveAs: "emailLink",
        open: true,
        timeoutMs: 60000,
        pollIntervalMs: 5000
      },
      { action: "registrationCheckpoint", registrationUrl, timeoutMs: 60000, allowLoginAfterRegistration: true },
      { action: "verifyFreshAuthenticatedSession", timeoutMs: 30000 },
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

function isNewsPortalARegistrationMap(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  emailSelector: string | null
) {
  let url: URL;
  try {
    url = new URL(registrationUrl);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    !["news-fixture-a.example", "news-fixture-a.example"].includes(url.hostname.toLowerCase()) ||
    url.pathname.replace(/\/+$/, "") !== "/signup" ||
    !["#eml", "input[name='eml']"].includes(emailSelector ?? "")
  ) return false;

  const submit = record(registrationMap?.submit);
  const evidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  return evidence.some((value) => /\bform\s+action=https:\/\/(?:www\.)?news-fixture-a\.example\/signup\b/i.test(value));
}
