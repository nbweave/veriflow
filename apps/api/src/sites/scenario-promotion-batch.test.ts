import { describe, expect, it } from "vitest";
import { getScenarioPromotionBatchSkipReason } from "./scenario-promotion-batch";

const safeSchema = { kind: "playwright_steps", steps: [{ action: "goto", url: "{{siteUrl}}" }, { action: "assertPageContains", value: "{{anchor}}" }] };

describe("scenario promotion batch selection", () => {
  it("allows latest passed-smoke scenarios that are not already active", () => {
    expect(
      getScenarioPromotionBatchSkipReason({
        status: "manual_review",
        publicLinkClass: "strict_dofollow",
        scenarios: [{ status: "candidate", schema: safeSchema, lastSmokeStatus: "succeeded" }]
      })
    ).toBeNull();
  });

  it("skips missing, unsupported, not-passed and already-active scenarios", () => {
    expect(getScenarioPromotionBatchSkipReason({ status: "manual_review", publicLinkClass: "strict_dofollow", scenarios: [] })).toBe("scenario_missing");
    expect(
      getScenarioPromotionBatchSkipReason({
        status: "manual_review",
        publicLinkClass: "strict_dofollow",
        scenarios: [{ status: "candidate", schema: { kind: "playwright_steps", steps: [{ action: "goto" }] }, lastSmokeStatus: "succeeded" }]
      })
    ).toBe("unsupported_schema");
    expect(
      getScenarioPromotionBatchSkipReason({
        status: "manual_review",
        publicLinkClass: "strict_dofollow",
        scenarios: [{ status: "broken", schema: safeSchema, lastSmokeStatus: "succeeded" }]
      })
    ).toBe("scenario_status_broken");
    expect(
      getScenarioPromotionBatchSkipReason({
        status: "manual_review",
        publicLinkClass: "strict_dofollow",
        scenarios: [{ status: "candidate", schema: safeSchema, lastSmokeStatus: "queued" }]
      })
    ).toBe("smoke_not_passed");
    expect(
      getScenarioPromotionBatchSkipReason({
        status: "active",
        publicLinkClass: "strict_dofollow",
        scenarios: [{ status: "active", schema: safeSchema, lastSmokeStatus: "succeeded" }]
      })
    ).toBe("already_active");
  });

  it("accepts nofollow public evidence and rejects missing evidence", () => {
    expect(getScenarioPromotionBatchSkipReason({
      status: "manual_review",
      publicLinkClass: "public_nofollow",
      scenarios: [{ status: "candidate", schema: safeSchema, lastSmokeStatus: "succeeded" }]
    })).toBeNull();
    expect(getScenarioPromotionBatchSkipReason({
      status: "manual_review",
      publicLinkClass: null,
      scenarios: [{ status: "candidate", schema: safeSchema, lastSmokeStatus: "succeeded" }]
    })).toBe("public_evidence_missing");
  });
});
