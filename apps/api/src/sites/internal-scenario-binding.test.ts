import { describe, expect, it } from "vitest";
import {
  internalScenarioCreationBindingFailure,
  internalScenarioRuntimeBindingFailure
} from "./internal-scenario-binding";

describe("internal scenario creation binding", () => {
  it("accepts only the dedicated registration identity for probeOnly", () => {
    const schema = { kind: "playwright_steps", probeOnly: true };
    expect(internalScenarioCreationBindingFailure(schema, {
      registrationProbeCandidateId: "candidate-1",
      maxAttempts: 1
    })).toBeNull();
    expect(internalScenarioCreationBindingFailure(schema, {})).toBe("probe_only_job_binding_invalid");
    expect(internalScenarioCreationBindingFailure(schema, {
      purpose: "scenario_smoke",
      registrationProbeCandidateId: "candidate-1"
    })).toBe("probe_only_job_binding_invalid");
  });

  it("accepts only the dedicated authenticated mapping identity for mappingOnly", () => {
    const schema = { kind: "playwright_steps", mappingOnly: true };
    expect(internalScenarioCreationBindingFailure(schema, {
      authenticatedMappingCandidateId: "candidate-1",
      maxAttempts: 1
    })).toBeNull();
    expect(internalScenarioCreationBindingFailure(schema, {})).toBe("mapping_only_job_binding_invalid");
  });
});

describe("internal scenario runtime binding", () => {
  const probeSchema = { kind: "playwright_steps", probeOnly: true };
  const mappingSchema = { kind: "playwright_steps", mappingOnly: true };
  const placementSchema = { kind: "playwright_steps" };

  it("accepts exact controlled registration and mapping lanes", () => {
    expect(internalScenarioRuntimeBindingFailure({
      purpose: "registration_probe",
      selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1",
      status: "queued",
      attempt: 0,
      maxAttempts: 1
    }, probeSchema)).toBeNull();
    expect(internalScenarioRuntimeBindingFailure({
      purpose: "authenticated_mapping",
      selectionReason: "scenario_smoke:scenario-1;authenticated_mapping:candidate-1"
    }, mappingSchema)).toBeNull();
  });

  it.each([
    ["multiple attempts", { status: "queued", attempt: 0, maxAttempts: 3 }, "probe_only_max_attempts_invalid"],
    ["a replayed attempt", { status: "retrying", attempt: 1, maxAttempts: 1 }, "probe_only_attempt_state_invalid"],
    ["a second running attempt", { status: "running", attempt: 2, maxAttempts: 1 }, "probe_only_attempt_state_invalid"]
  ])("blocks a correctly labeled probe with %s", (_label, attemptState, expected) => {
    expect(internalScenarioRuntimeBindingFailure({
      purpose: "registration_probe",
      selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1",
      ...attemptState
    }, probeSchema)).toBe(expected);
  });

  it.each([
    ["mislabeled probe", { purpose: "scenario_smoke", selectionReason: "scenario_smoke:scenario-1" }, probeSchema, "probe_only_job_binding_invalid"],
    ["probe with unknown token", { purpose: "registration_probe", selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1;extra:value" }, probeSchema, "probe_only_job_binding_invalid"],
    ["mislabeled mapping", { purpose: "scenario_smoke", selectionReason: "scenario_smoke:scenario-1" }, mappingSchema, "mapping_only_job_binding_invalid"],
    ["registration purpose on normal schema", { purpose: "registration_probe", selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1" }, placementSchema, "registration_probe_schema_binding_invalid"]
  ])("blocks a %s before worker execution", (_label, job, schema, expected) => {
    expect(internalScenarioRuntimeBindingFailure(job, schema)).toBe(expected);
  });

  it("accepts the exact three-token authenticated placement lane", () => {
    expect(internalScenarioRuntimeBindingFailure({
      purpose: "authenticated_placement",
      selectionReason: "scenario_smoke:scenario-1;site_candidate:candidate-1;authenticated_placement:candidate-1"
    }, placementSchema)).toBeNull();
  });

  it("rejects a placement lane whose candidate identities differ", () => {
    expect(internalScenarioRuntimeBindingFailure({
      purpose: "authenticated_placement",
      selectionReason: "scenario_smoke:scenario-1;site_candidate:candidate-2;authenticated_placement:candidate-1"
    }, placementSchema)).toBe("authenticated_placement_job_binding_invalid");
  });
});
