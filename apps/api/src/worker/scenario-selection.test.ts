import { describe, expect, it } from "vitest";
import { isProductionPlacementJob, parseActiveScenarioId, parseAuthenticatedMappingCandidateId, parseAuthenticatedPlacementCandidateId, parseSiteCheckRunId, parseSiteIntakeCandidateId, parseSmokeScenarioId, shouldUpdateScenarioSmokeFromJob } from "./scenario-selection";

describe("scenario selection tokens", () => {
  it("keeps the original smoke-only selection reason format", () => {
    expect(parseSmokeScenarioId("scenario_smoke:scenario-1")).toBe("scenario-1");
    expect(parseSiteCheckRunId("scenario_smoke:scenario-1")).toBeNull();
  });

  it("parses smoke and site-check tokens from composite selection reasons", () => {
    const selectionReason = "site_check:check-1;scenario_smoke:scenario-1";

    expect(parseSiteCheckRunId(selectionReason)).toBe("check-1");
    expect(parseSmokeScenarioId(selectionReason)).toBe("scenario-1");
    expect(shouldUpdateScenarioSmokeFromJob(selectionReason)).toBe(false);
  });

  it("parses MVP4 candidate tokens from composite selection reasons", () => {
    const selectionReason = "scenario_smoke:scenario-1;site_candidate:candidate-1;candidate_test:3";

    expect(parseSmokeScenarioId(selectionReason)).toBe("scenario-1");
    expect(parseSiteIntakeCandidateId(selectionReason)).toBe("candidate-1");
    expect(shouldUpdateScenarioSmokeFromJob(selectionReason)).toBe(true);
  });

  it("recognizes authenticated mapping jobs as non-placement probes", () => {
    const selectionReason = "scenario_smoke:scenario-1;authenticated_mapping:candidate-1";
    expect(parseAuthenticatedMappingCandidateId(selectionReason)).toBe("candidate-1");
    expect(shouldUpdateScenarioSmokeFromJob(selectionReason)).toBe(false);
  });

  it("recognizes authenticated placement canaries as ordinary smoke jobs", () => {
    const selectionReason = "scenario_smoke:scenario-1;site_candidate:candidate-1;authenticated_placement:candidate-1";
    expect(parseAuthenticatedPlacementCandidateId(selectionReason)).toBe("candidate-1");
    expect(shouldUpdateScenarioSmokeFromJob(selectionReason)).toBe(true);
  });

  it("ignores unrelated selection reasons", () => {
    expect(parseSmokeScenarioId("legacy:site")).toBeNull();
    expect(parseSiteCheckRunId(null)).toBeNull();
    expect(parseSiteIntakeCandidateId(null)).toBeNull();
  });

  it("keeps ordinary project scenario selection distinct from smoke jobs", () => {
    expect(parseActiveScenarioId("active_scenario:scenario-2")).toBe("scenario-2");
    expect(parseSmokeScenarioId("active_scenario:scenario-2")).toBeNull();
    expect(shouldUpdateScenarioSmokeFromJob("active_scenario:scenario-2")).toBe(false);
  });

  it("distinguishes production placements from controlled probes", () => {
    expect(isProductionPlacementJob("active_scenario:scenario-2")).toBe(true);
    expect(isProductionPlacementJob(null)).toBe(true);
    expect(isProductionPlacementJob("scenario_smoke:scenario-1", { number: "SMOKE-example-1" })).toBe(false);
    expect(isProductionPlacementJob("scenario_smoke:scenario-1", { number: "PROJECT-42" })).toBe(true);
    expect(isProductionPlacementJob("scenario_smoke:scenario-1;authenticated_placement:candidate-1")).toBe(false);
    expect(isProductionPlacementJob("site_check:check-1;scenario_smoke:scenario-1")).toBe(false);
  });
});
