import { describe, expect, it } from "vitest";
import { activeFenceWhere, assertLeaseFence, nextLeaseGeneration, type LeaseFence } from "./typed-lease";

describe("typed lease/fence", () => {
  const fence: LeaseFence<"FULFILLMENT"> = {
    scope: "FULFILLMENT",
    leaseId: "attempt-1",
    ownerId: "worker-1",
    generation: 3,
    policyVersion: "lease/v1"
  };

  it("builds a fail-closed current-generation predicate", () => {
    expect(activeFenceWhere(fence, new Date("2026-08-17T00:00:00.000Z"))).toEqual({
      id: "attempt-1",
      leaseOwner: "worker-1",
      leaseGeneration: 3,
      leaseExpiresAt: { gt: new Date("2026-08-17T00:00:00.000Z") }
    });
  });

  it("rejects malformed and stale generations", () => {
    expect(() => assertLeaseFence({ ...fence, generation: 0 })).toThrow("LEASE_FENCE_INVALID");
    expect(() => nextLeaseGeneration(3, 2)).toThrow("LEASE_GENERATION_REGRESSION");
    expect(nextLeaseGeneration(3, 4)).toBe(4);
  });
});
