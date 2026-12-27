import { PlatformRunStatus } from "./platform-domain";

/** The new contract/DSL pipeline is deliberately incapable of selecting the legacy shell runner. */
export function rejectLegacyShellExecutorFromPlatformRun(input: { runId: string; executorType: string; siteContract?: unknown; credentials?: unknown }) {
  if (input.executorType !== "legacy") return null;
  return {
    level: "warn" as const,
    code: "platform_legacy_shell_executor_blocked",
    runId: input.runId,
    status: PlatformRunStatus.HUMAN_REQUIRED,
    message: "The platform pipeline never passes contracts, credentials, or generated adapters to the legacy shell executor"
  };
}
