import { describe, expect, it } from "vitest";
import { resolveImportedSiteStatus } from "./sites.service";

describe("site import status gate", () => {
  it("downgrades imported active Playwright sites without passed smoke", () => {
    expect(resolveImportedSiteStatus({ requestedStatus: "active", executorType: "playwright", hasPassedSmokeScenario: false, hasStrictPublicLinkEvidence: true })).toEqual({
      status: "manual_review",
      wasDowngraded: true
    });
  });

  it("keeps active Playwright sites that already have passed smoke", () => {
    expect(resolveImportedSiteStatus({ requestedStatus: "active", executorType: "playwright", hasPassedSmokeScenario: true, hasStrictPublicLinkEvidence: true })).toEqual({
      status: "active",
      wasDowngraded: false
    });
  });

  it("downgrades legacy imports even after a passed smoke", () => {
    expect(resolveImportedSiteStatus({ requestedStatus: "active", executorType: "legacy", hasPassedSmokeScenario: true, hasStrictPublicLinkEvidence: true })).toEqual({
      status: "manual_review",
      wasDowngraded: true
    });
  });

  it("downgrades legacy imports without treating old smoke as a runtime gate", () => {
    expect(resolveImportedSiteStatus({ requestedStatus: "active", executorType: "legacy", hasPassedSmokeScenario: false, hasStrictPublicLinkEvidence: true })).toEqual({
      status: "manual_review",
      wasDowngraded: true
    });
  });

  it("downgrades active imports without strict public-link evidence", () => {
    expect(resolveImportedSiteStatus({ requestedStatus: "active", executorType: "legacy", hasStrictPublicLinkEvidence: false })).toEqual({
      status: "manual_review",
      wasDowngraded: true
    });
  });
});
