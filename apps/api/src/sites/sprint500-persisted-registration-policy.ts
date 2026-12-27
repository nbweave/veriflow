export const SPRINT500_PERSISTED_ONLY_REGISTRATION_SOURCE = "management_workbook_authorized_sprint_500";
export const SPRINT500_PERSISTED_ONLY_PUBLIC_PROFILE_REASON =
  "Registration form is exact; public profile proof is not required for Sprint 500 persisted placement.";

export interface Sprint500PersistedOnlyPublicProfileRelaxation {
  version: 1;
  publicProfileRequired: false;
  source: typeof SPRINT500_PERSISTED_ONLY_REGISTRATION_SOURCE;
  policy: "persisted";
  observedAt: string;
  reason: typeof SPRINT500_PERSISTED_ONLY_PUBLIC_PROFILE_REASON;
}

export function sprint500RelaxPublicProfileGateEnabled(
  env: NodeJS.ProcessEnv = process.env,
  input: { sourcePrefix?: string | null } = {}
) {
  return env.SPRINT500_RELAX_PUBLIC_PROFILE_GATE?.trim().toLowerCase() === "true" &&
    env.PLACEMENT_SUCCESS_POLICY?.trim() === "persisted" &&
    Boolean(input.sourcePrefix?.trim());
}

export function sprint500PersistedOnlyPublicProfileRelaxation(
  observedAt = new Date().toISOString()
): Sprint500PersistedOnlyPublicProfileRelaxation {
  return {
    version: 1,
    publicProfileRequired: false,
    source: SPRINT500_PERSISTED_ONLY_REGISTRATION_SOURCE,
    policy: "persisted",
    observedAt,
    reason: SPRINT500_PERSISTED_ONLY_PUBLIC_PROFILE_REASON
  };
}

export function hasSprint500PersistedOnlyPublicProfileRelaxation(input: unknown) {
  const analysis = record(input);
  const marker = record(analysis?.sprint500PersistedOnlyRegistration);
  return marker?.version === 1 &&
    marker.publicProfileRequired === false &&
    marker.source === SPRINT500_PERSISTED_ONLY_REGISTRATION_SOURCE &&
    marker.policy === "persisted";
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
