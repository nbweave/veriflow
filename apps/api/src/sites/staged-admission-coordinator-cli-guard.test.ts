import { describe, expect, it } from "vitest";
import { stagedCoordinatorMode } from "./staged-admission-coordinator-cli-guard";

const releaseSha = "a".repeat(40);

describe("stagedCoordinatorMode", () => {
  it("defaults to dry-run when mutation flags are absent", () => {
    expect(stagedCoordinatorMode({})).toEqual({ execute: false, releaseSha: null });
  });

  it("requires a separate mutation opt-in and exact running release marker", () => {
    expect(() => stagedCoordinatorMode({ VNEXT_LIVE_COHORT_ENABLED: "true", VERIFLOW_BUILD_SHA: releaseSha, STAGED_COORDINATOR_RELEASE_SHA: releaseSha })).toThrow("mutation_not_enabled");
    expect(() => stagedCoordinatorMode({ VNEXT_LIVE_COHORT_ENABLED: "true", REGISTRATION_MUTATION_ENABLED: "true", VERIFLOW_BUILD_SHA: releaseSha, STAGED_COORDINATOR_RELEASE_SHA: releaseSha })).toThrow("legacy_executor_not_enabled");
    expect(() => stagedCoordinatorMode({ VNEXT_LIVE_COHORT_ENABLED: "true", LEGACY_EXECUTOR_ENABLED: "true", REGISTRATION_MUTATION_ENABLED: "true", VERIFLOW_BUILD_SHA: releaseSha, STAGED_COORDINATOR_RELEASE_SHA: "b".repeat(40) })).toThrow("release_mismatch");
    expect(stagedCoordinatorMode({ VNEXT_LIVE_COHORT_ENABLED: "true", LEGACY_EXECUTOR_ENABLED: "true", REGISTRATION_MUTATION_ENABLED: "true", VERIFLOW_BUILD_SHA: releaseSha, STAGED_COORDINATOR_RELEASE_SHA: releaseSha })).toEqual({ execute: true, releaseSha });
  });

  it("keeps retired coordinator gates inert", () => {
    expect(stagedCoordinatorMode({
      STAGED_COORDINATOR_EXECUTE: "true",
      STAGED_COORDINATOR_MUTATION_ENABLED: "true",
      VERIFLOW_BUILD_SHA: releaseSha,
      STAGED_COORDINATOR_RELEASE_SHA: releaseSha
    })).toEqual({ execute: false, releaseSha: null });
  });
});
