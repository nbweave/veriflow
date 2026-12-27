import { describe, expect, it } from "vitest";
import {
  PLATFORM_EXECUTION_SCOPES,
  PLATFORM_EXECUTION_SCOPE_MATRIX,
  PLACEMENT_CONVEYOR_OUTCOMES,
  PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES,
  isConveyorRetryableOutcome,
  researchRouteAllowed,
  successOutcomeForAgent
} from "./platform-conveyor-contract";

describe("canonical conveyor contract", () => {
  it("defines one complete matrix for every execution scope", () => {
    expect(Object.keys(PLATFORM_EXECUTION_SCOPE_MATRIX).sort()).toEqual([...PLATFORM_EXECUTION_SCOPES].sort());
    expect(PLATFORM_EXECUTION_SCOPE_MATRIX).toMatchObject({
      FULL_FLOW: { maxPlacementMutations: 1, successOutcome: "VERIFIED_PUBLIC", researchRoutes: ["UNKNOWN"] },
      REGISTRATION_ONLY: { maxPlacementMutations: 0, successOutcome: "REGISTRATION_COMPLETE", allowsExistingAccount: false },
      ACCOUNT_PROOF: { maxPlacementMutations: 0, successOutcome: "ACCOUNT_PROVEN" },
      ANONYMOUS_READONLY_RESEARCH: { maxPlacementMutations: 0, successOutcome: "READONLY_DISCOVERY_COMPLETE", allowsExistingAccount: false, researchRoutes: ["UNKNOWN"] },
      EXISTING_ACCOUNT_READONLY_DISCOVERY: { maxPlacementMutations: 0, successOutcome: "READONLY_DISCOVERY_COMPLETE", requiresExistingAccount: true, researchRoutes: ["UNKNOWN", "KNOWN"] }
    });
  });

  it("maps only evidence-qualified scope successes", () => {
    expect(successOutcomeForAgent({ executionScope: "FULL_FLOW", outcome: "VERIFIED_PUBLIC", reasonCode: "VERIFIED_PUBLIC" })).toBe("VERIFIED_PUBLIC");
    expect(successOutcomeForAgent({ executionScope: "REGISTRATION_ONLY", outcome: "BOUNDARY_REACHED", reasonCode: "ACCOUNT_EVIDENCE" })).toBe("REGISTRATION_COMPLETE");
    expect(successOutcomeForAgent({ executionScope: "ACCOUNT_PROOF", outcome: "ACCOUNT_PROVEN", reasonCode: "ACCOUNT_PROVEN", registrationStatus: "ACCOUNT_CONFIRMED", cleanLoginStatus: "CLEAN_LOGIN_VERIFIED" })).toBe("ACCOUNT_PROVEN");
    expect(successOutcomeForAgent({ executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", outcome: "ACCOUNT_PROVEN", reasonCode: "READONLY_DISCOVERY_COMPLETE", registrationStatus: "ACCOUNT_CONFIRMED", cleanLoginStatus: "CLEAN_LOGIN_VERIFIED" })).toBe("READONLY_DISCOVERY_COMPLETE");
    expect(successOutcomeForAgent({ executionScope: "ACCOUNT_PROOF", outcome: "ACCOUNT_PROVEN", reasonCode: "ACCOUNT_PROVEN", registrationStatus: "ACCOUNT_CONFIRMED", cleanLoginStatus: "CLEAN_LOGIN_PENDING" })).toBeNull();
  });

  it("never retries a success, policy terminal, human terminal, or unsupported terminal", () => {
    for (const outcome of PLACEMENT_CONVEYOR_SUCCESS_OUTCOMES) expect(isConveyorRetryableOutcome(outcome)).toBe(false);
    for (const outcome of ["HUMAN_REQUIRED", "HUMAN_ASSISTED", "POLICY_BLOCKED", "UNSUPPORTED"] as const) expect(isConveyorRetryableOutcome(outcome)).toBe(false);
    for (const outcome of ["REGISTRATION_FAILED", "LOGIN_FAILED", "PLACEMENT_FAILED", "VERIFICATION_FAILED", "BUDGET_EXHAUSTED", "INTERNAL_ERROR"] as const) expect(isConveyorRetryableOutcome(outcome)).toBe(true);
    expect(new Set(PLACEMENT_CONVEYOR_OUTCOMES).size).toBe(PLACEMENT_CONVEYOR_OUTCOMES.length);
  });

  it("authorizes research routes from the same scope matrix", () => {
    expect(researchRouteAllowed("FULL_FLOW", "UNKNOWN")).toBe(true);
    expect(researchRouteAllowed("FULL_FLOW", "KNOWN")).toBe(false);
    expect(researchRouteAllowed("ANONYMOUS_READONLY_RESEARCH", "UNKNOWN")).toBe(true);
    expect(researchRouteAllowed("ANONYMOUS_READONLY_RESEARCH", "KNOWN")).toBe(false);
    expect(researchRouteAllowed("EXISTING_ACCOUNT_READONLY_DISCOVERY", "KNOWN")).toBe(true);
  });
});
