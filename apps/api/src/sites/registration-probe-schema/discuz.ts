import { nonRetryableStagesFrom } from "./forum-shared";
import { record, array, stringValue, exactSelector, type Step } from "./primitives";

/**
 * Discuz X3 installations randomize their credential field names per site,
 * but retain an exact form, submit, image-CAPTCHA and public-space contract.
 * This adapter is enabled only when all of those independent signals are
 * present. A security-question challenge stops before any account write or
 * CAPTCHA spend because it cannot be answered deterministically.
 */
export function buildDiscuzRegistrationProbeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (registrationProbe) return null;
  const contract = exactDiscuzRegistrationContract(registrationMap, registrationUrl, fields, emailSelector, passwordSelector);
  if (!contract) return null;

  const form = "form#registerform[name='register'][action*='member.php?mod=register']";
  const homeUrl = new URL("./", contract.registrationUrl).toString();
  const steps: Step[] = [
    { action: "goto", url: contract.registrationUrl.toString() },
    { action: "waitForSelector", selector: form, timeoutMs: 30_000 },
    {
      action: "manualReviewIfSelector",
      selector: `${form} input[name='secanswer']`,
      message: "Discuz security question requires a site-specific deterministic answer",
      timeoutMs: 1_000,
      errorType: "captcha"
    },
    { action: "fill", selector: `${form} ${contract.usernameSelector}`, value: "{{uniqueUsername}}" },
    { action: "fill", selector: `${form} ${emailSelector}`, value: "{{email}}" },
    { action: "fill", selector: `${form} ${passwordSelector}`, value: "{{sitePassword}}" },
    { action: "fill", selector: `${form} ${contract.passwordConfirmationSelector}`, value: "{{sitePassword}}" },
    { action: "fillRequiredTextFields", selector: form, value: "Neutral account for an authorized publishing workflow", maxFields: 5, timeoutMs: 2_000 },
    { action: "selectOptionIfVisible", selector: `${form} select`, preferredValues: ["0", "other", "1", "2"], timeoutMs: 2_000 },
    { action: "checkIfVisible", selector: `${form} input[type='radio']:not(:disabled)`, checked: true, timeoutMs: 2_000 }
  ];
  for (const checkbox of array(registrationMap?.requiredCheckboxes).map(record).map((item) => stringValue(item?.selector)).filter(Boolean).slice(0, 5)) {
    steps.push({ action: "check", selector: `${form} ${checkbox!}`, checked: true });
  }
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    {
      action: "solveImageCaptcha",
      imageSelector: `${form} img[src*='misc.php?mod=seccode']`,
      responseSelector: `${form} input[name='seccodeverify']`,
      timeoutMs: 120_000,
      pollIntervalMs: 1_000,
      optional: true
    },
    { action: "click", selector: `${form} button#registerformsubmit[name='regsubmit'][type='submit']` },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    {
      action: "registrationCheckpoint",
      registrationUrl: contract.registrationUrl.toString(),
      timeoutMs: 90_000,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "goto", url: homeUrl },
    { action: "verifyFreshAuthenticatedSession", startUrl: homeUrl, timeoutMs: 60_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-discuz-authenticated" }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "discuz_image_captcha_v1",
    registrationMapVersion: registrationMap?.version,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

/** Resume only after the exact adapter crossed its one-shot submit boundary. */
export function buildDiscuzFreshLoginResumeSchema(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null,
  registrationProbe: Record<string, unknown> | null
): Record<string, unknown> | null {
  const contract = exactDiscuzRegistrationContract(registrationMap, registrationUrl, fields, emailSelector, passwordSelector);
  const previousStage = String(registrationProbe?.stage ?? "");
  const postSubmitStage = previousStage.match(/^playwright_steps:(\d+):(click|waitForTimeout|registrationCheckpoint|goto|verifyFreshAuthenticatedSession)$/);
  if (
    !contract ||
    registrationProbe?.status !== "failed" ||
    registrationProbe?.registrationAdapter !== "discuz_image_captcha_v1" ||
    !postSubmitStage ||
    Number(postSubmitStage[1]) < 11 ||
    !["auth", "captcha", "network", "timeout", "validation"].includes(String(registrationProbe?.errorType ?? ""))
  ) return null;

  const homeUrl = new URL("./", contract.registrationUrl).toString();
  const profileSettingsUrl = new URL("./home.php?mod=spacecp&ac=profile&op=base", contract.registrationUrl).toString();
  const steps: Step[] = [
    { action: "goto", url: homeUrl },
    {
      action: "verifyFreshAuthenticatedSession",
      startUrl: homeUrl,
      timeoutMs: 120_000,
      allowLoginCaptcha: true,
      captchaProvider: "capmonster"
    },
    { action: "goto", url: profileSettingsUrl },
    { action: "verifyAuthenticatedMappingSession", timeoutMs: 15_000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-discuz-login-resume" }
  ];
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "discuz_fresh_login_resume_v1",
    registrationMapVersion: registrationMap?.version,
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableStages: steps.slice(1).map((_, offset) => `playwright_steps:${offset + 1}:*`),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}

export function exactDiscuzRegistrationContract(
  registrationMap: Record<string, unknown> | null,
  registrationUrl: string,
  fields: Record<string, unknown> | null,
  emailSelector: string | null,
  passwordSelector: string | null
) {
  let registration: URL;
  try {
    registration = new URL(registrationUrl);
  } catch {
    return null;
  }
  const registrationMod = registration.searchParams.get("mod")?.toLowerCase() ?? "";
  if (
    !["http:", "https:"].includes(registration.protocol) ||
    registration.username ||
    registration.password ||
    registration.hash ||
    !registration.pathname.toLowerCase().endsWith("/member.php") ||
    !["register", "registerinow"].includes(registrationMod)
  ) return null;

  const emailName = exactNamedInput(emailSelector);
  const passwordName = exactNamedInput(passwordSelector);
  const confirmationSelector = exactSelector(fields?.passwordConfirmation);
  const confirmationName = exactNamedInput(confirmationSelector);
  if (!emailName || !passwordName || !confirmationName || new Set([emailName, passwordName, confirmationName]).size !== 3) return null;

  const submit = record(registrationMap?.submit);
  const submitEvidence = array(submit?.evidence).map(stringValue).filter((value): value is string => Boolean(value));
  if (
    stringValue(submit?.selector) !== "button[name='regsubmit']" ||
    !submitEvidence.includes("form id=registerform") ||
    !submitEvidence.includes("form name=register") ||
    !submitEvidence.includes(`form action=member.php?mod=${registrationMod}`)
  ) return null;

  const hasPublicSpace = array(registrationMap?.discoveredEntryLinks).map(record).some((entry) => {
    if (stringValue(entry?.evidence) !== "linkbuilding_workbook_public_example") return false;
    const raw = stringValue(entry?.url);
    if (!raw) return false;
    try {
      const example = new URL(raw, registration);
      const sameHost = example.hostname.toLowerCase().replace(/^www\./, "") === registration.hostname.toLowerCase().replace(/^www\./, "") &&
        example.protocol === registration.protocol && example.port === registration.port;
      const exactSpace = example.pathname.toLowerCase().endsWith("/home.php") && example.searchParams.get("mod") === "space" && /^\d+$/.test(example.searchParams.get("uid") ?? "");
      return sameHost && !example.username && !example.password && (exactSpace || /\/space-uid-\d+\.html$/i.test(example.pathname));
    } catch {
      return false;
    }
  });
  const observedDiscuz = record(registrationMap?.observedMybbDiscuzRegistration);
  const persistedOnlyPublicProfileRelaxation = observedDiscuz?.family === "discuz" &&
    observedDiscuz?.publicProfileRequired === false &&
    registrationMap?.publicProfileRequired === false;
  if (!hasPublicSpace && !persistedOnlyPublicProfileRelaxation) return null;

  const detectedUsername = exactSelector(fields?.username);
  const usernameSelector = exactNamedInput(detectedUsername)
    ? detectedUsername!
    : `input[type='text'][required][maxlength='15'][autocomplete='off']:not([name='${emailName}']):not([name='secanswer']):not([name='seccodeverify']):not([name='regmessage'])`;
  return { registrationUrl: registration, passwordConfirmationSelector: confirmationSelector!, usernameSelector };
}

function exactNamedInput(selector: string | null) {
  return selector?.match(/^input\[name='([A-Za-z0-9][A-Za-z0-9_-]{0,63})'\]$/)?.[1] ?? null;
}
