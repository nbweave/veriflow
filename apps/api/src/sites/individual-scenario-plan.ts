import { deriveScenarioFingerprint } from "./scenario-recipe-learner";

export type IndividualScenarioPlanStatus =
  | "needs_registration_mapping"
  | "needs_authenticated_mapping"
  | "ready_for_approved_probe"
  | "blocked";

export interface IndividualScenarioPlan {
  version: 1;
  candidateId: string;
  domain: string;
  url: string;
  fingerprint: string;
  status: IndividualScenarioPlanStatus;
  registrationUrl?: string;
  unresolved: string[];
  detectedSelectors: Array<{ field: string; selector: string }>;
  blockers: string[];
  nextAction: string;
  safety: "no_submission" | "approval_required";
}

/**
 * Turns a strict preflight result into a small, deterministic work item.  It
 * never creates an account or publishes a link: execution remains impossible
 * until all selectors are observed and a separate operator-approved probe is
 * started.
 */
export function buildIndividualScenarioPlan(input: {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  examples?: string[];
}): IndividualScenarioPlan {
  const analysis = asRecord(input.analysis) ?? {};
  const registrationMap = asRecord(analysis.registrationMap) ?? {};
  const fields = mergeAuthenticatedPlacementFields(
    asRecord(registrationMap.fields) ?? {},
    asRecord(asRecord(analysis.authenticatedPlacementMap)?.fields) ?? {}
  );
  const capabilities = asRecord(analysis.capabilities) ?? {};
  const directSubmission = registrationMap.mode === "direct_submission";
  const blockers = readBlockers(registrationMap.blockers);
  const unresolved = unresolvedFields(fields, directSubmission);
  const fingerprint = deriveScenarioFingerprint({
    siteUrl: input.url,
    exampleUrls: input.examples ?? [],
    analysis
  });
  const detectedSelectors = Object.entries(fields)
    .flatMap(([field, value]) => {
      const item = asRecord(value);
      return isExactObservedField(item) && typeof item?.selector === "string" ? [{ field, selector: item.selector }] : [];
    })
    .sort((left, right) => left.field.localeCompare(right.field));

  if (hasHardBlocker(capabilities, blockers)) {
    return {
      version: 1,
      candidateId: input.id,
      domain: input.domain,
      url: input.url,
      fingerprint,
      status: "blocked",
      registrationUrl: stringValue(registrationMap.registrationUrl),
      unresolved,
      detectedSelectors,
      blockers,
      nextAction: "Do not create a scenario: the deterministic policy blocker must be removed by an operator first.",
      safety: "no_submission"
    };
  }

  const registrationFields = directSubmission ? [] : unresolved.filter((field) => field === "email" || field === "password");
  if (registrationFields.length > 0) {
    return {
      version: 1,
      candidateId: input.id,
      domain: input.domain,
      url: input.url,
      fingerprint,
      status: "needs_registration_mapping",
      registrationUrl: stringValue(registrationMap.registrationUrl),
      unresolved,
      detectedSelectors,
      blockers,
      nextAction: `Open the registration page read-only and map exact ${registrationFields.join(" and ")} selector(s). Do not fill or submit the form.`,
      safety: "no_submission"
    };
  }

  const placementFields = unresolved.filter((field) => field === "description" || field === "link");
  if (placementFields.length > 0) {
    return {
      version: 1,
      candidateId: input.id,
      domain: input.domain,
      url: input.url,
      fingerprint,
      status: "needs_authenticated_mapping",
      registrationUrl: stringValue(registrationMap.registrationUrl),
      unresolved,
      detectedSelectors,
      blockers,
      nextAction: `After explicit operator approval, run one registration-only probe and map authenticated ${placementFields.join(" and ")} selector(s). The probe must not publish a target link.`,
      safety: "approval_required"
    };
  }

  return {
    version: 1,
    candidateId: input.id,
    domain: input.domain,
    url: input.url,
    fingerprint,
    status: "ready_for_approved_probe",
    registrationUrl: stringValue(registrationMap.registrationUrl),
    unresolved: [],
    detectedSelectors,
    blockers,
    nextAction: "All required selectors are exact, including authenticated evidence. Generate a separate placement-canary scenario that restores an approved session; it must be explicitly approved before any target write or public verification.",
    safety: "approval_required"
  };
}

function unresolvedFields(fields: Record<string, unknown>, directSubmission: boolean) {
  const required = directSubmission ? ["description", "link"] : ["email", "password", "description", "link"];
  return required.filter((field) => !isExactObservedField(asRecord(fields[field])));
}

function mergeAuthenticatedPlacementFields(
  registrationFields: Record<string, unknown>,
  authenticatedFields: Record<string, unknown>
) {
  const result = { ...registrationFields };
  for (const field of ["description", "link"]) {
    if (isExactObservedField(asRecord(authenticatedFields[field]))) result[field] = authenticatedFields[field];
  }
  return result;
}

function isExactObservedField(value: Record<string, unknown> | null) {
  return Boolean(value && typeof value.selector === "string" && ["detected", "authenticated_evidence"].includes(String(value.source)));
}

function hasHardBlocker(capabilities: Record<string, unknown>, blockers: string[]) {
  return blockers.includes("captcha") || [
    "captchaDetected",
    "botChallengeDetected",
    "indexingBlockedDetected",
    "publicPostingUnavailableDetected",
    "authWallDetected",
    "unsupportedRequiredFieldDetected"
  ].some((key) => capabilities[key] === true);
}

function readBlockers(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => stringValue(asRecord(item)?.type))
    .filter((value): value is string => Boolean(value));
}

function asRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input : undefined;
}
