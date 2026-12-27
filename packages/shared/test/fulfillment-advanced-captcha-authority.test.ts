import { describe, expect, it } from "vitest";
import { parseFulfillmentAdvancedCaptchaAuthority, type FulfillmentWorkerClaim } from "../src/index.js";

const now = Date.parse("2026-08-30T12:00:00.000Z");
const claim: FulfillmentWorkerClaim = {
  schemaVersion: "fulfillment-worker-claim/v1",
  workRef: "work_123",
  fulfillmentRef: "fulfillment:123",
  runId: "run_123",
  kind: "REGISTER",
  generation: 1,
  claimAttempt: 2,
  claimExpiresAt: "2026-08-30T12:03:00.000Z",
  allowedEffects: "LIVE",
};
const authority = {
  schemaVersion: "fulfillment-advanced-captcha-authority/v1",
  authorityRef: `candidate-draft:candidate_123:${"a".repeat(64)}`,
  runId: claim.runId,
  workRef: claim.workRef,
  fulfillmentRef: claim.fulfillmentRef,
  conveyorAttemptId: "attempt_123",
  workerId: "worker_123",
  claimAttempt: claim.claimAttempt,
  leaseGeneration: 3,
  expiresAt: "2026-08-30T12:02:00.000Z",
  maxSolves: 1,
} as const;
const expected = { claim, conveyorAttemptId: "attempt_123", leaseGeneration: 3, workerId: "worker_123", now };

describe("fulfillment advanced CAPTCHA authority", () => {
  it("accepts an exact current claim-bound capability", () => {
    expect(parseFulfillmentAdvancedCaptchaAuthority(authority, expected)).toEqual(authority);
    expect(parseFulfillmentAdvancedCaptchaAuthority({ ...authority, maxSolves: 5 }, expected)).toMatchObject({ maxSolves: 5 });
  });

  it("accepts an explicit candidate digest form", () => {
    const legacy = { ...authority, authorityRef: `candidate-draft:candidate_123:sha256:${"a".repeat(64)}` };
    expect(parseFulfillmentAdvancedCaptchaAuthority(legacy, expected)).toEqual(legacy);
  });

  it.each([
    ["workRef", "work_other"],
    ["conveyorAttemptId", "attempt_other"],
    ["claimAttempt", 1],
    ["leaseGeneration", 2],
    ["workerId", "worker_other"],
    ["maxSolves", 6],
    ["expiresAt", "2026-08-30T12:00:00.000Z"],
  ])("rejects a stale or foreign %s binding", (key, value) => {
    expect(() => parseFulfillmentAdvancedCaptchaAuthority({ ...authority, [key]: value }, expected)).toThrow();
  });

  it("rejects additional untrusted fields", () => {
    expect(() => parseFulfillmentAdvancedCaptchaAuthority({ ...authority, providerKey: "secret" }, expected)).toThrow(/shape/);
  });
});
