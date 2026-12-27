import { describe, expect, it } from "vitest";
import { decideHistoricalStrictBackfill } from "./historical-strict-backfill-policy";

describe("historical strict backfill policy", () => {
  it("never turns an exact historical execution chain into strict evidence", () => {
    expect(decideHistoricalStrictBackfill({
      status: "active",
      automationAllowed: true,
      hasExplicitMutationPermission: true,
      publicLinkClass: null,
      hasPublicLinkSourceJob: false,
      hasExactHistoricalChain: true
    })).toEqual({
      state: "requires_live_reverification",
      reason: "historical_chain_is_not_live_public_link_verification"
    });
  });

  it("recognizes strict evidence only when it was already stored with a source job", () => {
    expect(decideHistoricalStrictBackfill({
      status: "active",
      automationAllowed: true,
      hasExplicitMutationPermission: true,
      publicLinkClass: "strict_dofollow",
      hasPublicLinkSourceJob: true,
      hasExactHistoricalChain: false
    })).toEqual({ state: "already_applied" });
  });

  it("rejects an ineligible site before considering historical evidence", () => {
    expect(decideHistoricalStrictBackfill({
      status: "manual_review",
      automationAllowed: false,
      hasExplicitMutationPermission: true,
      publicLinkClass: null,
      hasPublicLinkSourceJob: false,
      hasExactHistoricalChain: true
    })).toEqual({ state: "invalid", reason: "site_state" });
  });

  it("rejects a runnable site when its exact historical chain is missing", () => {
    expect(decideHistoricalStrictBackfill({
      status: "active",
      automationAllowed: true,
      hasExplicitMutationPermission: true,
      publicLinkClass: null,
      hasPublicLinkSourceJob: false,
      hasExactHistoricalChain: false
    })).toEqual({ state: "invalid", reason: "exact_evidence_chain_missing" });
  });

  it("does not recognize a classified row as already applied when automation is disabled", () => {
    expect(decideHistoricalStrictBackfill({
      status: "active",
      automationAllowed: false,
      hasExplicitMutationPermission: true,
      publicLinkClass: "strict_dofollow",
      hasPublicLinkSourceJob: true,
      hasExactHistoricalChain: false
    })).toEqual({ state: "invalid", reason: "site_state" });
  });

  it("does not recognize a classified row without explicit site mutation permission", () => {
    expect(decideHistoricalStrictBackfill({
      status: "active",
      automationAllowed: true,
      hasExplicitMutationPermission: false,
      publicLinkClass: "strict_dofollow",
      hasPublicLinkSourceJob: true,
      hasExactHistoricalChain: false
    })).toEqual({ state: "invalid", reason: "site_state" });
  });
});
