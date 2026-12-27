import { describe, expect, it } from "vitest";
import { rejectLegacyShellExecutorFromPlatformRun } from "./platform-execution-boundary";

describe("platform shell boundary", () => {
  it("blocks legacy shell execution for a platform run", () => {
    expect(rejectLegacyShellExecutorFromPlatformRun({ runId: "run-1", executorType: "legacy", credentials: { password: "never-forward" } })).toMatchObject({ code: "platform_legacy_shell_executor_blocked", status: "human_required" });
    expect(rejectLegacyShellExecutorFromPlatformRun({ runId: "run-1", executorType: "playwright" })).toBeNull();
  });
});
