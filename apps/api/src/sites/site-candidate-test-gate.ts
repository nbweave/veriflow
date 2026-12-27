export const SITE_CANDIDATE_TEST_BLOCKERS = [
  "captcha",
  "missing_registration_form",
  "missing_email",
  "missing_password",
  "missing_description",
  "missing_link"
] as const;

const blockerSet = new Set<string>(SITE_CANDIDATE_TEST_BLOCKERS);
const mutationRiskReasons: Array<[string, string]> = [
  ["captchaDetected", "strict_signal:captcha"],
  ["botChallengeDetected", "strict_signal:bot_challenge"],
  ["publicPostingUnavailableDetected", "strict_signal:public_posting_unavailable"],
  ["authWallDetected", "strict_signal:auth_wall"],
  ["unsupportedRequiredFieldDetected", "strict_signal:unsupported_required_field"]
];

export interface SiteCandidateTestGate {
  canQueue: boolean;
  blockers: string[];
  reasons: string[];
}

export interface SiteCandidateRegistrationGateOptions {
  allowCaptcha?: boolean;
  passwordOptional?: boolean;
}

/**
 * Admission for the registration-only stage. Placement fields normally do
 * not exist until after the first authenticated session, so this gate never
 * requires description/link selectors. The registration probe builder still
 * has to compile an exact, bounded form schema before an account may be
 * created.
 */
export function getSiteCandidateRegistrationGate(
  analysis: unknown,
  options: SiteCandidateRegistrationGateOptions = {}
): SiteCandidateTestGate {
  const analysisRecord = readRecord(analysis);
  const registrationMap = readRecord(analysisRecord?.registrationMap);
  if (!registrationMap) {
    return { canQueue: false, blockers: [], reasons: ["missing_registration_map"] };
  }

  const blockers = readBlockerTypes(registrationMap.blockers);
  const fields = readRecord(registrationMap.fields) ?? {};
  const reasons: string[] = [];
  if (registrationMap.mode === "direct_submission") reasons.push("registration_stage:not_required");
  if (blockers.includes("missing_registration_form")) reasons.push("registration_blocker:missing_registration_form");
  if (!hasDetectedSelector(fields.email)) reasons.push("unverified_registration_selector:email");
  if (!options.passwordOptional && !hasDetectedSelector(fields.password)) {
    reasons.push("unverified_registration_selector:password");
  }

  const capabilities = readRecord(analysisRecord?.capabilities);
  const captchaDetected = blockers.includes("captcha") || capabilities?.captchaDetected === true;
  const botChallengeDetected = capabilities?.botChallengeDetected === true;
  if (!options.allowCaptcha && captchaDetected) reasons.push("registration_stage:captcha_not_approved");
  if (!options.allowCaptcha && botChallengeDetected) reasons.push("registration_stage:bot_challenge_not_approved");
  if (capabilities?.authWallDetected === true && capabilities?.registrationFormDetected !== true) {
    reasons.push("registration_stage:auth_wall_without_registration");
  }

  return { canQueue: reasons.length === 0, blockers, reasons: [...new Set(reasons)] };
}

export function getSiteCandidateTestGate(analysis: unknown): SiteCandidateTestGate {
  const registrationMap = readRecord(readRecord(analysis)?.registrationMap);
  if (!registrationMap) {
    return {
      canQueue: false,
      blockers: [],
      reasons: ["missing_registration_map"]
    };
  }

  const blockers = readBlockerTypes(registrationMap.blockers);
  const capabilities = readRecord(readRecord(analysis)?.capabilities);
  const directSubmission = registrationMap.mode === "direct_submission";
  const blocking = blockers.filter((blocker) => blockerSet.has(blocker) && !isNonBlockingCandidateWarning(blocker, { directSubmission }));
  // `noindex` changes the accepted placement class to `non_indexable`; it is
  // not a mutation-safety blocker when a project allows placement-only sites.
  // Keep CAPTCHA, bot challenges, closed posting and unsupported required
  // fields fail-closed because those prevent a bounded executable scenario.
  const mutationReasons = mutationRiskReasons.filter(([key]) => capabilities?.[key] === true).map(([, reason]) => reason);
  const selectorReasons = requiredSelectorReasons(registrationMap, directSubmission);
  return {
    canQueue: blocking.length === 0 && mutationReasons.length === 0 && selectorReasons.length === 0,
    blockers,
    reasons: [...blocking.map((blocker) => `registration_blocker:${blocker}`), ...mutationReasons, ...selectorReasons]
  };
}

function isNonBlockingCandidateWarning(
  blocker: string,
  input: {
    directSubmission: boolean;
  }
) {
  if (input.directSubmission && (blocker === "missing_email" || blocker === "missing_password")) return true;
  return false;
}

/**
 * A fallback selector is a draft hypothesis, not executable evidence.  Older
 * candidate tests allowed runtime placement discovery to compensate for one;
 * that created accounts and smoke attempts without knowing where the link
 * would be placed.  Require an exact selector before any external test.
 */
function requiredSelectorReasons(registrationMap: Record<string, unknown>, directSubmission: boolean) {
  const fields = readRecord(registrationMap.fields) ?? {};
  const required = directSubmission ? ["description", "link"] : ["email", "password", "description", "link"];
  return required
    .filter((field) => readRecord(fields[field])?.source !== "detected")
    .map((field) => `unverified_selector:${field}`);
}

function hasDetectedSelector(input: unknown) {
  const field = readRecord(input);
  return field?.source === "detected" && typeof field.selector === "string" && field.selector.trim().length > 0;
}

export function isSiteCandidateSmokeReady(analysis: unknown): boolean {
  return getSiteCandidateTestGate(analysis).canQueue;
}

function readBlockerTypes(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input.map((item) => readRecord(item)?.type).filter((type): type is string => typeof type === "string" && type.length > 0);
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}
