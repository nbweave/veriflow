import { describe, expect, it } from "vitest";
import {
  assertLegacyPlacementExecutionEnabled,
  legacyPlacementExecutionEnabled,
} from "./legacy-placement-execution";

describe("legacy placement execution policy", () => {
  it("cannot be re-enabled by a stale environment flag", () => {
    expect(legacyPlacementExecutionEnabled({})).toBe(false);
    expect(legacyPlacementExecutionEnabled({ LEGACY_EXECUTOR_ENABLED: "false" })).toBe(false);
    expect(legacyPlacementExecutionEnabled({ LEGACY_EXECUTOR_ENABLED: "true" })).toBe(false);
    expect(() => assertLegacyPlacementExecutionEnabled({})).toThrow("LEGACY_PLACEMENT_EXECUTION_RETIRED");
    expect(() => assertLegacyPlacementExecutionEnabled({ LEGACY_EXECUTOR_ENABLED: "true" })).toThrow("LEGACY_PLACEMENT_EXECUTION_RETIRED");
  });
});
