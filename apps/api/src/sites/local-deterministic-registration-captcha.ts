const CANONICAL_REGISTRATION_URL = "https://board-fixture-a.example/boardforum/ucp.php?mode=register";
const CANONICAL_ACTIVATION_HINT = "board-fixture-a.example/boardforum/ucp.php?mode=activate";
const CANONICAL_SUBMIT_SELECTOR = "form#register input[name='submit'][type='submit']";
const CANONICAL_CREDENTIAL_FILLS = [
  ["form#register input[name='username']", "{{uniqueUsername}}"],
  ["form#register input[name='email']", "{{email}}"],
  ["form#register input[name='new_password']", "{{sitePassword}}"],
  ["form#register input[name='password_confirm']", "{{sitePassword}}"]
] as const;
const GENERIC_OR_PAID_CAPTCHA_ACTIONS = new Set([
  "solveCaptcha",
  "solveExtendedCaptcha",
  "solveTurnstile",
  "solveImageCaptcha"
]);
const ALLOWED_LOCAL_ACTIONS = new Set([
  "goto",
  "acceptSortableBoardRegistrationTerms",
  "waitForSelector",
  "manualReviewIfSelector",
  "solveSortableBoardSortableCaptcha",
  "fill",
  "click",
  "waitForTimeout",
  "waitForEmailLink",
  "registrationCheckpoint",
  "verifyFreshAuthenticatedSession",
  "saveCurrentUrl",
  "capturePostRegistrationEvidence",
  "screenshot"
]);

/**
 * The only provider-free registration challenge currently supported by the
 * worker. This predicate binds the local solver to the exact one-shot route
 * and execution order emitted by the current registration compiler; a stale
 * or hand-authored historical scenario cannot opt into this lane by name.
 */
export function isExactLocalDeterministicRegistrationCaptcha(schema: unknown) {
  const candidate = record(schema);
  const steps = Array.isArray(candidate?.steps) ? candidate.steps.map(record) : [];
  if (
    candidate?.kind !== "playwright_steps" ||
    candidate.probeOnly !== true ||
    candidate.registrationAdapter !== "phpbb3_sortable_board_sortable_captcha_v1" ||
    steps.some((step) => !step || !ALLOWED_LOCAL_ACTIONS.has(stringValue(step.action) ?? "")) ||
    steps.some(hasPaidCaptchaMarker)
  ) return false;

  const gotoIndexes = indexesOf(steps, "goto");
  const acceptIndexes = indexesOf(steps, "acceptSortableBoardRegistrationTerms");
  const solveIndexes = indexesOf(steps, "solveSortableBoardSortableCaptcha");
  const checkpointIndexes = indexesOf(steps, "registrationCheckpoint");
  const clickIndexes = indexesOf(steps, "click");
  const fillIndexes = indexesOf(steps, "fill");
  const emailLinkIndexes = indexesOf(steps, "waitForEmailLink");
  const verificationIndexes = indexesOf(steps, "verifyFreshAuthenticatedSession");
  const submitIndexes = steps.flatMap((step, index) => isSubmitStep(step) ? [index] : []);
  if (
    gotoIndexes.length !== 1 || acceptIndexes.length !== 1 || solveIndexes.length !== 1 ||
    checkpointIndexes.length !== 1 || clickIndexes.length !== 1 || submitIndexes.length !== 1 ||
    emailLinkIndexes.length !== 1 || verificationIndexes.length !== 1 ||
    !hasExactCredentialFills(steps, fillIndexes)
  ) return false;

  const [gotoIndex] = gotoIndexes;
  const [acceptIndex] = acceptIndexes;
  const [solveIndex] = solveIndexes;
  const [submitIndex] = submitIndexes;
  const [checkpointIndex] = checkpointIndexes;
  const [emailLinkIndex] = emailLinkIndexes;
  const [verificationIndex] = verificationIndexes;
  if (
    gotoIndex !== 0 ||
    !isCanonicalRegistrationUrl(steps[gotoIndex]?.url) ||
    !(gotoIndex < acceptIndex && acceptIndex < solveIndex && solveIndex < fillIndexes[0] &&
      fillIndexes.at(-1)! < submitIndex && submitIndex < emailLinkIndex &&
      emailLinkIndex < checkpointIndex && checkpointIndex < verificationIndex) ||
    !isExactSubmit(steps[submitIndex]) ||
    !isExactCheckpoint(steps[checkpointIndex]) ||
    !hasExactActivationNavigation(steps) ||
    !hasSafeFreshSessionVerification(steps)
  ) return false;
  return true;
}

export function hasExactRegistrationCaptchaSolver(schema: unknown) {
  if (isExactLocalDeterministicRegistrationCaptcha(schema)) return true;
  const steps = record(schema)?.steps;
  if (!Array.isArray(steps)) return false;
  if (steps.some((step) => stringValue(record(step)?.action) === "solveSortableBoardSortableCaptcha")) return false;
  return steps.some((step) => GENERIC_OR_PAID_CAPTCHA_ACTIONS.has(stringValue(record(step)?.action) ?? ""));
}

function indexesOf(steps: Array<Record<string, unknown> | null>, action: string) {
  return steps.flatMap((step, index) => step?.action === action ? [index] : []);
}

function hasExactCredentialFills(
  steps: Array<Record<string, unknown> | null>,
  fillIndexes: number[]
) {
  if (fillIndexes.length !== CANONICAL_CREDENTIAL_FILLS.length) return false;
  return fillIndexes.every((stepIndex, fillIndex) => {
    const step = steps[stepIndex];
    const [selector, value] = CANONICAL_CREDENTIAL_FILLS[fillIndex]!;
    return step?.selector === selector && step.value === value;
  });
}

function isSubmitStep(step: Record<string, unknown> | null) {
  return step?.action === "click" && stringValue(step.selector) === CANONICAL_SUBMIT_SELECTOR;
}

function isExactSubmit(step: Record<string, unknown> | null) {
  return isSubmitStep(step) && step?.singleAttempt === true;
}

function isExactCheckpoint(step: Record<string, unknown> | null) {
  return step?.action === "registrationCheckpoint" &&
    isCanonicalRegistrationUrl(step.registrationUrl) &&
    step.allowLoginAfterRegistration === true &&
    step.allowRegistrationRepair === false;
}

function hasExactActivationNavigation(steps: Array<Record<string, unknown> | null>) {
  const emailLinks = steps.filter((step) => step?.action === "waitForEmailLink");
  return emailLinks.length === 1 &&
    emailLinks[0]?.urlContains === CANONICAL_ACTIVATION_HINT &&
    emailLinks[0]?.open === true;
}

function hasSafeFreshSessionVerification(steps: Array<Record<string, unknown> | null>) {
  const verifications = steps.filter((step) => step?.action === "verifyFreshAuthenticatedSession");
  if (verifications.length !== 1) return false;
  const startUrl = verifications[0]?.startUrl;
  return startUrl === undefined || isCanonicalRegistrationUrl(startUrl);
}

function isCanonicalRegistrationUrl(input: unknown) {
  if (typeof input !== "string" || !input.trim()) return false;
  try {
    const url = new URL(input.trim());
    return !url.username && !url.password && !url.port && !url.hash &&
      url.protocol === "https:" && url.hostname === "board-fixture-a.example" &&
      url.pathname === "/boardforum/ucp.php" &&
      url.searchParams.size === 1 && url.searchParams.get("mode") === "register" &&
      url.toString() === CANONICAL_REGISTRATION_URL;
  } catch {
    return false;
  }
}

function hasPaidCaptchaMarker(step: Record<string, unknown> | null) {
  const action = stringValue(step?.action);
  return Boolean(
    (action && GENERIC_OR_PAID_CAPTCHA_ACTIONS.has(action)) ||
    typeof step?.provider === "string" ||
    typeof step?.captchaProvider === "string" ||
    (action === "verifyFreshAuthenticatedSession" && step?.allowLoginCaptcha === true)
  );
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
