import { describe, expect, it } from "vitest";
import { isProjectConveyorSiteConsumed } from "./projects.service";

function conveyor() {
  return { status: "COMPLETED", projectRun: { status: "insufficient_sites" }, attempts: [{
    inputIndex: 0, attemptNumber: 1, siteId: "site-1", status: "TERMINAL", outcome: "UNSUPPORTED",
    blockerCode: "exploration_limit_reached", verifiedPublic: false, registrationSubmits: 0, placementWrites: 0,
    placementEvidenceId: null as string | null, startedAt: new Date(),
    placementMutationIntents: [] as Array<{ id: string; status: string; operation?: string }> | undefined,
  }] };
}

describe("offline verification consumed-site recovery", () => {
  it("OV-R3b CANCELLED intent plus INTERNAL_ERROR still consumes the site", () => {
    const c = conveyor();
    const a = c.attempts[0]!;
    a.outcome = "INTERNAL_ERROR";
    a.blockerCode = "INTERNAL_ERROR";
    a.startedAt = new Date("2026-08-17T12:00:00.000Z");
    a.placementMutationIntents = [{ id: "mutation-1", status: "CANCELLED" }];

    expect(isProjectConveyorSiteConsumed(c)).toBe(true);
  });

  it("OV-R3b INTERNAL_ERROR with empty intents remains unconsumed", () => {
    const c = conveyor();
    const a = c.attempts[0]!;
    a.outcome = "INTERNAL_ERROR";
    a.blockerCode = "INTERNAL_ERROR";
    a.startedAt = new Date("2026-08-17T12:00:00.000Z");
    a.placementMutationIntents = [];

    expect(isProjectConveyorSiteConsumed(c)).toBe(false);
  });
});
