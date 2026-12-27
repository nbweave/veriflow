type InternalJobPurpose =
  | "registration_probe"
  | "authenticated_mapping"
  | "authenticated_placement";

export function internalScenarioMode(schema: unknown): "probeOnly" | "mappingOnly" | null {
  const record = objectRecord(schema);
  if (!record) return null;
  if (record.probeOnly === true) return "probeOnly";
  if (record.mappingOnly === true) return "mappingOnly";
  return null;
}

export function internalScenarioCreationBindingFailure(
  schema: unknown,
  input: {
    purpose?: string | null;
    maxAttempts?: number;
    registrationProbeCandidateId?: string;
    authenticatedMappingCandidateId?: string;
    authenticatedPlacementCandidateId?: string;
  }
) {
  const mode = internalScenarioMode(schema);
  const purpose = input.purpose ?? inferredPurpose(input);
  if (mode === "probeOnly") {
    if (!(purpose === "registration_probe" && Boolean(input.registrationProbeCandidateId) &&
      !input.authenticatedMappingCandidateId && !input.authenticatedPlacementCandidateId)) {
      return "probe_only_job_binding_invalid";
    }
    return input.maxAttempts === 1 ? null : "probe_only_max_attempts_invalid";
  }
  if (mode === "mappingOnly") {
    if (!(purpose === "authenticated_mapping" && Boolean(input.authenticatedMappingCandidateId) &&
      !input.registrationProbeCandidateId && !input.authenticatedPlacementCandidateId)) {
      return "mapping_only_job_binding_invalid";
    }
    return input.maxAttempts === 1 ? null : "mapping_only_max_attempts_invalid";
  }
  if (purpose === "registration_probe" || input.registrationProbeCandidateId) {
    return "registration_probe_schema_binding_invalid";
  }
  if (purpose === "authenticated_mapping" || input.authenticatedMappingCandidateId) {
    return "authenticated_mapping_schema_binding_invalid";
  }
  if ((purpose === "authenticated_placement") !== Boolean(input.authenticatedPlacementCandidateId)) {
    return "authenticated_placement_job_binding_invalid";
  }
  return null;
}

export function internalScenarioRuntimeBindingFailure(
  job: {
    purpose?: string | null;
    selectionReason?: string | null;
    status?: string | null;
    attempt?: number;
    maxAttempts?: number;
  },
  schema: unknown
) {
  const tokens = String(job.selectionReason ?? "").split(";").map((token) => token.trim()).filter(Boolean);
  const smokeTokens = tokens.filter((token) => token.startsWith("scenario_smoke:") && token.length > "scenario_smoke:".length);
  const registrationTokens = tokens.filter((token) => token.startsWith("registration_probe:") && token.length > "registration_probe:".length);
  const mappingTokens = tokens.filter((token) => token.startsWith("authenticated_mapping:") && token.length > "authenticated_mapping:".length);
  const placementTokens = tokens.filter((token) => token.startsWith("authenticated_placement:") && token.length > "authenticated_placement:".length);
  const siteCandidateTokens = tokens.filter((token) => token.startsWith("site_candidate:") && token.length > "site_candidate:".length);
  const mode = internalScenarioMode(schema);
  if (mode) {
    const prefix = mode === "probeOnly" ? "probe_only" : "mapping_only";
    if (job.maxAttempts !== undefined && job.maxAttempts !== 1) return `${prefix}_max_attempts_invalid`;
    if (job.status !== undefined) {
      const validAttemptState = (job.status === "queued" && job.attempt === 0) ||
        (job.status === "running" && job.attempt === 1);
      if (!validAttemptState) return `${prefix}_attempt_state_invalid`;
    }
  }

  if (mode === "probeOnly") {
    return exactControlledBinding(job.purpose, "registration_probe", tokens, smokeTokens, registrationTokens)
      ? null
      : "probe_only_job_binding_invalid";
  }
  if (mode === "mappingOnly") {
    return exactControlledBinding(job.purpose, "authenticated_mapping", tokens, smokeTokens, mappingTokens)
      ? null
      : "mapping_only_job_binding_invalid";
  }
  if (job.purpose === "registration_probe" || registrationTokens.length > 0) {
    return "registration_probe_schema_binding_invalid";
  }
  if (job.purpose === "authenticated_mapping" || mappingTokens.length > 0) {
    return "authenticated_mapping_schema_binding_invalid";
  }
  if (job.purpose === "authenticated_placement" || placementTokens.length > 0) {
    const placementCandidateId = placementTokens[0]?.slice("authenticated_placement:".length);
    const siteCandidateId = siteCandidateTokens[0]?.slice("site_candidate:".length);
    const exactPlacementBinding = job.purpose === "authenticated_placement" &&
      smokeTokens.length === 1 && placementTokens.length === 1 &&
      (
        (tokens.length === 2 && siteCandidateTokens.length === 0) ||
        (tokens.length === 3 && siteCandidateTokens.length === 1 && siteCandidateId === placementCandidateId)
      );
    return exactPlacementBinding
      ? null
      : "authenticated_placement_job_binding_invalid";
  }
  return null;
}

function exactControlledBinding(
  actualPurpose: string | null | undefined,
  expectedPurpose: InternalJobPurpose,
  tokens: string[],
  smokeTokens: string[],
  identityTokens: string[]
) {
  return actualPurpose === expectedPurpose && tokens.length === 2 && smokeTokens.length === 1 && identityTokens.length === 1;
}

function inferredPurpose(input: {
  registrationProbeCandidateId?: string;
  authenticatedMappingCandidateId?: string;
  authenticatedPlacementCandidateId?: string;
}) {
  if (input.registrationProbeCandidateId) return "registration_probe";
  if (input.authenticatedMappingCandidateId) return "authenticated_mapping";
  if (input.authenticatedPlacementCandidateId) return "authenticated_placement";
  return "scenario_smoke";
}

function objectRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}
