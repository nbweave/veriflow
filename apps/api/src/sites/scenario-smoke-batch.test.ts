import { describe, expect, it } from "vitest";
import { getScenarioSmokeBatchSkipReason, getScenarioSmokeStartBlockReason } from "./scenario-smoke-batch";

const safeScenario = {
  schema: {
    kind: "playwright_steps",
    steps: [{ action: "goto", url: "{{siteUrl}}" }, { action: "assertPageContains", value: "{{anchor}}" }]
  }
};

describe("scenario smoke batch selection", () => {
  it("skips missing and unsupported scenarios", () => {
    expect(getScenarioSmokeBatchSkipReason(null)).toBe("scenario_missing");
    expect(getScenarioSmokeBatchSkipReason({ schema: { kind: "unknown" } })).toBe("unsupported_schema");
  });

  it("never treats registration or authenticated mapping probes as public placement smoke scenarios", () => {
    expect(
      getScenarioSmokeBatchSkipReason({
        schema: { ...safeScenario.schema, probeOnly: true }
      })
    ).toBe("probe_only_scenario");
    expect(
      getScenarioSmokeBatchSkipReason({
        schema: { ...safeScenario.schema, mappingOnly: true }
      })
    ).toBe("mapping_only_scenario");
  });

  it("skips scenarios with statuses outside the smoke workflow", () => {
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, status: "broken", lastSmokeStatus: "failed" })).toBe("scenario_status_broken");
    expect(
      getScenarioSmokeBatchSkipReason({ ...safeScenario, status: "broken", lastSmokeStatus: "failed" }, { scenarioStatuses: ["broken"] })
    ).toBe("smoke_failed");
  });

  it("skips already passed smoke unless explicitly included", () => {
    const scenario = { ...safeScenario, lastSmokeStatus: "succeeded" };

    expect(getScenarioSmokeBatchSkipReason(scenario)).toBe("smoke_already_passed");
    expect(getScenarioSmokeBatchSkipReason(scenario, { includePassed: true })).toBeNull();
  });

  it("skips queued and running smoke unless explicitly included", () => {
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "queued" })).toBe("smoke_queued");
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "running" })).toBe("smoke_running");
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "retrying" })).toBe("smoke_retrying");
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "queued" }, { includeRunning: true })).toBeNull();
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "retrying" }, { includeRunning: true })).toBeNull();
  });

  it("skips failed smoke unless explicitly included", () => {
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "failed" })).toBe("smoke_failed");
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: "failed" }, { includeFailed: true })).toBeNull();
  });

  it("skips linked site intake candidates that are not smoke-ready", () => {
    expect(
      getScenarioSmokeBatchSkipReason({
        ...safeScenario,
        lastSmokeStatus: null,
        intakeCandidates: [
          {
            analysis: {
              registrationMap: {
                blockers: [{ type: "missing_email" }]
              }
            }
          }
        ]
      })
    ).toBe("site_candidate_not_smoke_ready");
  });

  it("allows safe scenarios without active smoke", () => {
    expect(getScenarioSmokeBatchSkipReason({ ...safeScenario, lastSmokeStatus: null })).toBeNull();
  });

  it("blocks manual smoke starts only while a smoke job is in progress", () => {
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: "queued" })).toBe("smoke_queued");
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: "running" })).toBe("smoke_running");
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: "retrying" })).toBe("smoke_retrying");
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: "failed" })).toBeNull();
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: "succeeded" })).toBeNull();
    expect(getScenarioSmokeStartBlockReason({ lastSmokeStatus: null })).toBeNull();
  });
});
