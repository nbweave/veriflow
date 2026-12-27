import { describe, expect, it } from "vitest";
import {
  buildGoalCapabilityCatalog,
  rememberSemanticTransition,
  type SemanticExplorationMemory,
} from "./goal-directed-capabilities.js";

describe("goal-directed capability contract", () => {
  it("exposes typed capability descriptors without secrets or mutation authority", () => {
    const catalog = buildGoalCapabilityCatalog({
      allowedEffects: "LIVE",
      workKind: "OBSERVE_CURRENT_STATE",
      blockers: ["CAPTCHA"],
      currentActionIds: ["open-account-menu"],
      existingAccount: "AVAILABLE",
      freshRegistration: true,
      emailVerification: "NONE",
      captcha: "SUPPORTED_AND_ALLOWED",
      accountProven: false,
      placementSurface: false,
      placementPersisted: false,
    });

    expect(catalog.goal).toBe("VERIFIED_PUBLIC");
    expect(catalog.capabilities.map((capability) => capability.id)).toEqual(expect.arrayContaining([
      "BROWSER_NAVIGATE_CURRENT",
      "USE_EXISTING_ACCOUNT",
      "REQUEST_FRESH_REGISTRATION",
      "SOLVE_CURRENT_CAPTCHA",
    ]));
    expect(catalog.capabilities.find((capability) => capability.id === "SOLVE_CURRENT_CAPTCHA")).toMatchObject({
      availability: "AVAILABLE",
      invocation: "CAPABILITY_NODE",
      executionOwner: "RUNTIME",
      effect: "BROKER",
    });
    expect(catalog.capabilities.find((capability) => capability.id === "BROWSER_NAVIGATE_CURRENT")).toMatchObject({
      availability: "AVAILABLE",
      invocation: "ACTION_CATALOG",
      currentActionIds: ["open-account-menu"],
    });
    expect(catalog.capabilities.filter((capability) => capability.availability === "AVAILABLE" && capability.invocation === "CAPABILITY_NODE").map((capability) => capability.id)).toEqual([
      "USE_EXISTING_ACCOUNT", "REQUEST_FRESH_REGISTRATION", "SOLVE_CURRENT_CAPTCHA",
    ]);
    expect(JSON.stringify(catalog)).not.toMatch(/password|cookie|storageState|token|secretRef/iu);
    expect(catalog.capabilities.every((capability) => capability.grantsAuthority === false)).toBe(true);
  });

  it("keeps CAPTCHA and mutation capabilities unavailable when policy is readonly", () => {
    const catalog = buildGoalCapabilityCatalog({
      allowedEffects: "READONLY",
      workKind: "OBSERVE_CURRENT_STATE",
      blockers: ["CAPTCHA"],
      currentActionIds: [],
      existingAccount: "NONE",
      freshRegistration: true,
      emailVerification: "NONE",
      captcha: "SUPPORTED_AND_ALLOWED",
      accountProven: false,
      placementSurface: false,
      placementPersisted: false,
    });

    expect(catalog.capabilities.find((capability) => capability.id === "SOLVE_CURRENT_CAPTCHA")?.availability).toBe("POLICY_BLOCKED");
    expect(catalog.capabilities.filter((capability) => capability.effect === "MUTATION").every((capability) => capability.availability === "POLICY_BLOCKED")).toBe(true);
  });

  it("remembers a no-progress transition without exhausting unexplored alternatives", () => {
    const empty: SemanticExplorationMemory = {
      schemaVersion: "semantic-exploration-memory/v1",
      visitedStateHashes: [],
      transitions: [],
      limits: { maxStates: 12, maxTransitions: 24, maxReplans: 8, maxBrokerRequests: 2 },
    };
    const remembered = rememberSemanticTransition(empty, {
      fromSemanticStateHash: `sha256:${"a".repeat(64)}`,
      actionId: "signup-alias",
      semanticFamily: "NAVIGATE:REGISTER",
      toSemanticStateHash: `sha256:${"a".repeat(64)}`,
      outcome: "NO_PROGRESS",
    });

    expect(remembered.visitedStateHashes).toEqual([`sha256:${"a".repeat(64)}`]);
    expect(remembered.transitions).toEqual([expect.objectContaining({ actionId: "signup-alias", outcome: "NO_PROGRESS" })]);
    expect(remembered.excludedActionIds).toEqual(["signup-alias"]);
    expect(remembered.exhausted).toBe(false);
  });
});
