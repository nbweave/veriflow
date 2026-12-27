export const LEGACY_PLACEMENT_EXECUTION_RETIRED = "LEGACY_PLACEMENT_EXECUTION_RETIRED";

export function legacyPlacementExecutionEnabled(
  _env: { LEGACY_EXECUTOR_ENABLED?: string } = process.env,
) {
  return false;
}

export function assertLegacyPlacementExecutionEnabled(
  _env: { LEGACY_EXECUTOR_ENABLED?: string } = process.env,
) {
  throw new Error(`${LEGACY_PLACEMENT_EXECUTION_RETIRED}: use the canonical placement engine`);
}
