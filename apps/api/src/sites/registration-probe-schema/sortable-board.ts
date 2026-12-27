import { exactForumRegistrationSchema, nonRetryableStagesFrom, exactForumRegistrationUrl, forumQueryParameter, forumQueryEntries, removeQueryParameters } from "./forum-shared";
import { record, array, stringValue, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, PHPBB3_IMAGE_CAPTCHA_UNSUPPORTED_SELECTOR } from "./selectors";

/**
 * One exact SortableBoard phpBB route uses Derky's local sortable challenge.
 * Strict GET-only preflight may stop at the terms interstitial, so the exact
 * workbook route selects this lane. The worker then validates the stock terms
 * form and the complete post-terms extension fingerprint before any credential
 * fill. No other host or phpBB installation can select this lane.
 */
export function buildSortableBoardSortableCaptchaRegistrationProbeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe) return null;
  const workbook = record(analysis?.workbookInstructionEvidence);
  const preservedRoutes = array(workbook?.registrationUrls)
    .map(stringValue)
    .filter((value): value is string => Boolean(value))
    .filter(isExactSortableBoardRegistrationRoute)
    .map((value) => {
      const url = new URL(value);
      removeQueryParameters(url, ["sid"]);
      return url.toString();
    });
  const uniqueRoutes = [...new Set(preservedRoutes)];
  if (uniqueRoutes.length !== 1 || registrationMap?.mode === "direct_submission") return null;
  const registrationUrl = uniqueRoutes[0]!;
  const formSelector = "form#register";
  const submitSelector = `${formSelector} input[name='submit'][type='submit']`;

  const steps: Step[] = [
    { action: "goto", url: registrationUrl },
    { action: "acceptSortableBoardRegistrationTerms", timeoutMs: 30_000 },
    { action: "waitForSelector", selector: formSelector, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: PHPBB3_IMAGE_CAPTCHA_UNSUPPORTED_SELECTOR,
      message: "Unsupported token CAPTCHA or bot wall detected on the exact SortableBoard registration route",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "solveSortableBoardSortableCaptcha" },
    { action: "fill", selector: `${formSelector} input[name='username']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${formSelector} input[name='email']`, value: "{{email}}" },
    { action: "fill", selector: `${formSelector} input[name='new_password']`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${formSelector} input[name='password_confirm']`, value: "{{sitePassword}}" }
  ];
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    { action: "click", selector: submitSelector, singleAttempt: true },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    {
      action: "waitForEmailLink",
      urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
      timeoutMs: 600_000,
      pollIntervalMs: 5_000,
      lookbackMs: 300_000,
      saveAs: "emailLink",
      open: true
    },
    {
      action: "registrationCheckpoint",
      registrationUrl,
      timeoutMs: 120_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-sortable_board-sortable-captcha" }
  );
  return exactForumRegistrationSchema(
    "phpbb3_sortable_board_sortable_captcha_v1",
    registrationMap?.version,
    steps,
    pointOfNoReturnIndex
  );
}

/**
 * SortableBoard can accept the one-shot registration immediately while its
 * activation mail is delivered several minutes later. Resume only from the
 * mailbox after the exact initial adapter timed out at its activation step;
 * never revisit the terms form, sortable challenge, credential fields, or
 * registration submit control.
 */
export function buildSortableBoardActivationResumeSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (
    registrationProbe?.status !== "failed" ||
    registrationProbe.registrationAdapter !== "phpbb3_sortable_board_sortable_captcha_v1" ||
    registrationProbe.reason !== "Magic link not found" ||
    registrationProbe.errorType !== "timeout" ||
    !String(registrationProbe.stage ?? "").endsWith(":waitForEmailLink") ||
    !stringValue(registrationProbe.screenshotPath) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe.assignedUsername) ?? "")
  ) return null;

  const workbook = record(analysis?.workbookInstructionEvidence);
  const routes = array(workbook?.registrationUrls)
    .map(stringValue)
    .filter((value): value is string => Boolean(value))
    .filter(isExactSortableBoardRegistrationRoute)
    .map((value) => {
      const url = new URL(value);
      removeQueryParameters(url, ["sid"]);
      return url.toString();
    });
  const uniqueRoutes = [...new Set(routes)];
  if (uniqueRoutes.length !== 1 || registrationMap?.mode === "direct_submission") return null;
  const registrationUrl = uniqueRoutes[0]!;

  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "phpbb3_sortable_board_activation_resume_v2",
    registrationMapVersion: registrationMap?.version,
    steps: [
      {
        action: "waitForEmailLink",
        urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
        timeoutMs: 600_000,
        pollIntervalMs: 10_000,
        lookbackMs: 1_800_000,
        saveAs: "emailLink",
        open: true
      },
      {
        action: "registrationCheckpoint",
        registrationUrl,
        timeoutMs: 120_000,
        allowLoginAfterRegistration: true,
        allowRegistrationRepair: false
      },
      { action: "verifyFreshAuthenticatedSession", startUrl: registrationUrl, timeoutMs: 60_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-sortable_board-activation-resume" }
    ],
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableErrorTypes: ["timeout", "network", "rate_limited", "captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

/**
 * The initial registration and one mailbox-only wait both proved that the
 * SortableBoard account exists but its activation message was not delivered.
 * phpBB exposes a dedicated resend form for this state. Submit that form once
 * with the already assigned identity, then return to the normal activation and
 * fresh-login proof. This lane can never revisit account creation.
 */
export function buildSortableBoardActivationResendSchema(
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!registrationProbe) return null;
  const mailboxResumeTimedOut =
    registrationProbe.status === "failed" &&
    registrationProbe.registrationAdapter === "phpbb3_sortable_board_activation_resume_v2" &&
    registrationProbe.reason === "Magic link not found" &&
    registrationProbe.errorType === "timeout" &&
    String(registrationProbe.stage ?? "").endsWith(":waitForEmailLink");
  if (
    (!mailboxResumeTimedOut && !isSortableBoardActivationResendHiddenMarkerRetry(registrationProbe)) ||
    !stringValue(registrationProbe.screenshotPath) ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(stringValue(registrationProbe.assignedUsername) ?? "")
  ) return null;

  const workbook = record(analysis?.workbookInstructionEvidence);
  const routes = array(workbook?.registrationUrls)
    .map(stringValue)
    .filter((value): value is string => Boolean(value))
    .filter(isExactSortableBoardRegistrationRoute);
  if ([...new Set(routes)].length !== 1 || registrationMap?.mode === "direct_submission") return null;

  const registrationUrl = "https://board-fixture-a.example/boardforum/ucp.php?mode=register";
  const resendUrl = "https://board-fixture-a.example/boardforum/ucp.php?mode=resend_act";
  const form = "form#resend[method='post']";
  const steps: Step[] = [
    { action: "goto", url: resendUrl },
    { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
    { action: "assertAttributeContains", selector: form, attribute: "action", value: "ucp.php?mode=resend_act" },
    { action: "assertAttachedAttributeContains", selector: `${form} input[name='creation_time'][type='hidden']`, attribute: "type", value: "hidden" },
    { action: "assertAttachedAttributeContains", selector: `${form} input[name='form_token'][type='hidden']`, attribute: "type", value: "hidden" },
    {
      action: "manualReviewIfSelector",
      selector: CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: "CAPTCHA or bot challenge detected on the exact SortableBoard activation-resend route",
      timeoutMs: 1_500,
      errorType: "captcha"
    },
    { action: "fill", selector: `${form} input#username[name='username'][type='text']`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${form} input#email[name='email'][type='email']`, value: "{{email}}" },
    { action: "click", selector: `${form} input#submit[name='submit'][type='submit']`, singleAttempt: true },
    { action: "waitForTimeout", timeoutMs: 2_000 },
    {
      action: "manualReviewIfSelector",
      selector: form,
      message: "SortableBoard kept the activation-resend form after the one-shot submit",
      timeoutMs: 1_000,
      errorType: "validation"
    },
    {
      action: "waitForEmailLink",
      urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
      timeoutMs: 600_000,
      pollIntervalMs: 10_000,
      lookbackMs: 1_800_000,
      saveAs: "emailLink",
      open: true
    },
    {
      action: "registrationCheckpoint",
      registrationUrl,
      timeoutMs: 120_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession", startUrl: registrationUrl, timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-sortable_board-activation-resend" }
  ];

  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "phpbb3_sortable_board_activation_resend_v3",
    registrationMapVersion: registrationMap?.version,
    steps,
    retryPolicy: {
      retryableErrorTypes: [],
      nonRetryableStages: nonRetryableStagesFrom(steps, 8),
      nonRetryableErrorTypes: ["timeout", "network", "rate_limited", "captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

/**
 * Releases d49f9cb and 25b4a17 incorrectly used visibility waits for attached
 * hidden CSRF controls. Both exact failures are before identity fill and the
 * resend submit, so permit their migrations only. Every later failed v3 state
 * remains terminal.
 */
export function isSortableBoardActivationResendHiddenMarkerRetry(registrationProbe: Record<string, unknown> | null) {
  if (
    registrationProbe?.status !== "failed" ||
    registrationProbe.registrationAdapter !== "phpbb3_sortable_board_activation_resend_v3" ||
    registrationProbe.errorType !== "timeout"
  ) return false;
  const releaseFailure = registrationProbe.stage === "playwright_steps:4:waitForSelector" &&
    registrationProbe.automatedRetryCount === 2;
  const repairedReleaseFailure = registrationProbe.stage === "playwright_steps:4:assertAttributeContains" &&
    registrationProbe.automatedRetryCount === 3;
  if (!releaseFailure && !repairedReleaseFailure) return false;
  const reason = String(registrationProbe.reason ?? "").replace(/\\(["'])/g, "$1");
  return reason.includes("waiting for locator") &&
    reason.includes("form#resend[method='post'] input[name='creation_time'][type='hidden']") &&
    reason.includes("resolved to hidden");
}

function isExactSortableBoardRegistrationRoute(input: string) {
  const url = exactForumRegistrationUrl(input);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "board-fixture-a.example" ||
    url.port ||
    url.pathname !== "/boardforum/ucp.php" ||
    forumQueryParameter(url, "mode")?.toLowerCase() !== "register"
  ) return false;
  return forumQueryEntries(url).every(([key]) => ["mode"].includes(key.toLowerCase()));
}
