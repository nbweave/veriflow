import { describe, expect, it } from "vitest";
import { reconcilePatternAfterFalsePositive } from "./learning-attempt-reconciliation";

describe("learning attempt reconciliation", () => {
  it("removes a false-positive domain from pattern successes and records the failure", () => {
    expect(
      reconcilePatternAfterFalsePositive(
        {
          status: "active",
          successCount: 3,
          failureCount: 0,
          consecutiveFailureCount: 0,
          successfulDomains: ["false.example", "good-1.example", "good-2.example"],
          failedDomains: []
        },
        "false.example"
      )
    ).toEqual({
      successfulDomains: ["good-1.example", "good-2.example"],
      failedDomains: ["false.example"],
      successCount: 2,
      failureCount: { increment: 1 },
      consecutiveFailureCount: 1,
      lastErrorClass: "search_result_not_placement",
      status: "learning"
    });
  });
});
