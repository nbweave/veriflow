export function parseSmokeScenarioId(selectionReason: string | null): string | null {
  const prefix = "scenario_smoke:";
  return parseSelectionToken(selectionReason, prefix);
}

export function parseActiveScenarioId(selectionReason: string | null): string | null {
  return parseSelectionToken(selectionReason, "active_scenario:");
}

export function parseSiteCheckRunId(selectionReason: string | null): string | null {
  const prefix = "site_check:";
  return parseSelectionToken(selectionReason, prefix);
}

export function parseSiteIntakeCandidateId(selectionReason: string | null): string | null {
  const prefix = "site_candidate:";
  return parseSelectionToken(selectionReason, prefix);
}

export function parseLearningAttemptId(selectionReason: string | null): string | null {
  return parseSelectionToken(selectionReason, "learning_attempt:");
}

export function parseRegistrationProbeCandidateId(selectionReason: string | null): string | null {
  return parseSelectionToken(selectionReason, "registration_probe:");
}

export function parseAuthenticatedMappingCandidateId(selectionReason: string | null): string | null {
  return parseSelectionToken(selectionReason, "authenticated_mapping:");
}

export function parseAuthenticatedPlacementCandidateId(selectionReason: string | null): string | null {
  return parseSelectionToken(selectionReason, "authenticated_placement:");
}

export function shouldUpdateScenarioSmokeFromJob(selectionReason: string | null): boolean {
  return Boolean(parseSmokeScenarioId(selectionReason)) && !parseSiteCheckRunId(selectionReason) && !parseRegistrationProbeCandidateId(selectionReason) && !parseAuthenticatedMappingCandidateId(selectionReason);
}

export function isProductionPlacementJob(
  selectionReason: string | null,
  project?: { number?: string | null; notes?: string | null }
): boolean {
  if (parseActiveScenarioId(selectionReason)) return true;
  if ([
    parseSiteCheckRunId(selectionReason),
    parseSiteIntakeCandidateId(selectionReason),
    parseLearningAttemptId(selectionReason),
    parseRegistrationProbeCandidateId(selectionReason),
    parseAuthenticatedMappingCandidateId(selectionReason),
    parseAuthenticatedPlacementCandidateId(selectionReason)
  ].some(Boolean)) return false;
  if (parseSmokeScenarioId(selectionReason)) {
    const number = project?.number ?? "";
    return !number.startsWith("SMOKE-");
  }
  return true;
}

function parseSelectionToken(selectionReason: string | null, prefix: string): string | null {
  if (!selectionReason) return null;
  const parts = selectionReason.split(";").map((part) => part.trim());
  const match = parts.find((part) => part.startsWith(prefix));
  return match?.slice(prefix.length) || null;
}
