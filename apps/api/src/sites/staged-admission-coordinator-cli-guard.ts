export function stagedCoordinatorMode(env: Record<string, string | undefined>) {
  const execute = env.VNEXT_LIVE_COHORT_ENABLED === "true";
  if (!execute) return { execute: false, releaseSha: null } as const;
  if (env.REGISTRATION_MUTATION_ENABLED !== "true") throw new Error("staged_coordinator_mutation_not_enabled");
  if (env.LEGACY_EXECUTOR_ENABLED !== "true") throw new Error("staged_coordinator_legacy_executor_not_enabled");
  const runningRelease = env.VERIFLOW_BUILD_SHA?.trim() ?? "";
  const approvedRelease = env.STAGED_COORDINATOR_RELEASE_SHA?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/u.test(runningRelease) || approvedRelease !== runningRelease) throw new Error("staged_coordinator_release_mismatch");
  return { execute: true, releaseSha: runningRelease } as const;
}
