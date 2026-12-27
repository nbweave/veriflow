import { describe, expect, it } from "vitest";
import {
  allowsPersistedFallbackPlacement,
  derivePlacementOutcome,
  placementQualityFromOutcome,
  placementUsesPersistedProfileEvidence,
  readPlacementSuccessPolicy
} from "./placement-success-policy";

describe("placement success policy", () => {
  it("classifies public Website evidence as public_verified without fallback", () => {
    const outcome = derivePlacementOutcome({
      publicLinkClass: "public_nofollow",
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "verified_public"
    });

    expect(outcome).toBe("public_verified");
    expect(placementQualityFromOutcome(outcome)).toBe("public");
    expect(placementUsesPersistedProfileEvidence({
      policy: "prefer_public_fallback_persisted",
      placementOutcome: outcome,
      fallbackUsed: false,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "verified_public"
    })).toBe(false);
  });

  it("classifies profile-persisted evidence as persisted_profile only for fallback-capable policies", () => {
    const outcome = derivePlacementOutcome({
      publicLinkClass: null,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "not_publicly_rendered"
    });

    expect(outcome).toBe("persisted_profile");
    expect(placementQualityFromOutcome(outcome)).toBe("profile_only");
    expect(allowsPersistedFallbackPlacement("strict_public")).toBe(false);
    expect(allowsPersistedFallbackPlacement("persisted")).toBe(true);
    expect(allowsPersistedFallbackPlacement("prefer_public_fallback_persisted")).toBe(true);
    expect(placementUsesPersistedProfileEvidence({
      policy: "strict_public",
      placementOutcome: outcome,
      fallbackUsed: true,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "not_publicly_rendered"
    })).toBe(false);
    expect(placementUsesPersistedProfileEvidence({
      policy: "prefer_public_fallback_persisted",
      placementOutcome: outcome,
      fallbackUsed: false,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "not_publicly_rendered"
    })).toBe(false);
    expect(placementUsesPersistedProfileEvidence({
      policy: "prefer_public_fallback_persisted",
      placementOutcome: outcome,
      fallbackUsed: true,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "not_publicly_rendered"
    })).toBe(true);
  });

  it("accepts legacy persisted_private metadata as persisted_profile evidence", () => {
    expect(placementUsesPersistedProfileEvidence({
      policy: "prefer_public_fallback_persisted",
      placementOutcome: "persisted_private",
      fallbackUsed: true,
      placementPersistenceStatus: "persisted",
      publicVisibilityStatus: "not_publicly_rendered"
    })).toBe(true);
  });

  it("keeps save-failed evidence as failed", () => {
    const outcome = derivePlacementOutcome({
      publicLinkClass: null,
      placementPersistenceStatus: "save_failed",
      publicVisibilityStatus: "not_publicly_rendered"
    });

    expect(outcome).toBe("failed");
    expect(placementQualityFromOutcome(outcome)).toBe("failed");
  });

  it("reads hybrid policy from env without changing the default", () => {
    expect(readPlacementSuccessPolicy({} as NodeJS.ProcessEnv)).toBe("strict_public");
    expect(readPlacementSuccessPolicy({ PLACEMENT_SUCCESS_POLICY: "prefer_public_fallback_persisted" } as NodeJS.ProcessEnv))
      .toBe("prefer_public_fallback_persisted");
    expect(readPlacementSuccessPolicy({
      NODE_ENV: "production",
      PLACEMENT_SUCCESS_POLICY: "persisted"
    } as NodeJS.ProcessEnv)).toBe("persisted");
  });
});
