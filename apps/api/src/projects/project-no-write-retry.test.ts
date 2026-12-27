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

describe("explicit project retry after a local form failure", () => {
  it.each(["exploration_limit_reached", "goal_account_strategy_invalid", "registration_credential_fields_unsupported"])("releases an unused domain after %s", (blockerCode) => {
    const c = conveyor(); c.attempts[0]!.blockerCode = blockerCode;
    expect(isProjectConveyorSiteConsumed(c)).toBe(false);
  });
  it.each(["registration", "publication", "uncertain_intent", "settled_intent", "missing_receipts", "verified", "evidence", "captcha", "running", "unknown_counters"])("keeps the domain consumed with %s", (scenario) => {
    const c = conveyor(); const a = c.attempts[0]!;
    if (scenario === "registration") a.registrationSubmits = 1;
    if (scenario === "publication") a.placementWrites = 1;
    if (scenario === "uncertain_intent") a.placementMutationIntents = [{ id: "mutation-1", status: "RECONCILIATION_REQUIRED" }];
    if (scenario === "settled_intent") a.placementMutationIntents = [{ id: "mutation-1", status: "SETTLED" }];
    if (scenario === "missing_receipts") a.placementMutationIntents = undefined;
    if (scenario === "verified") a.verifiedPublic = true;
    if (scenario === "evidence") a.placementEvidenceId = "evidence-1";
    if (scenario === "captcha") a.blockerCode = "captcha:dispatch_uncertain";
    if (scenario === "running") { c.status = "RUNNING"; a.status = "RUNNING"; }
    if (scenario === "unknown_counters") Object.assign(a, { registrationSubmits: undefined, placementWrites: undefined });
    expect(isProjectConveyorSiteConsumed(c)).toBe(true);
  });
});
