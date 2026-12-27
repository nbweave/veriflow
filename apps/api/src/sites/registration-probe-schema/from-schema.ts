import { isAction, writesPlacementValue, type Step } from "./primitives";

export function buildRegistrationProbeSchema(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const schema = input as Record<string, unknown>;
  if (schema.kind !== "playwright_steps" || !Array.isArray(schema.steps)) return null;

  const checkpointIndex = schema.steps.findIndex((step) => isAction(step, "registrationCheckpoint"));
  if (checkpointIndex < 0) return null;

  const registrationSteps = (schema.steps.slice(0, checkpointIndex + 1) as Step[]).filter((step) => !writesPlacementValue(step));
  if (!registrationSteps.some((step) => isAction(step, "registrationCheckpoint"))) return null;

  return {
    ...schema,
    probeOnly: true,
    steps: [
      ...registrationSteps,
      { action: "verifyFreshAuthenticatedSession", timeoutMs: 30_000 },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      { action: "capturePostRegistrationEvidence", maxFields: 40 },
      { action: "screenshot", name: "registration-probe-authenticated" }
    ],
    success: {
      profileUrl: "{{profileUrl}}"
    }
  };
}
