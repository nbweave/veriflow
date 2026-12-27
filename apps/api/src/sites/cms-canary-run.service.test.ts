import { describe, expect, it } from "vitest";
import {
  calculateCmsCanaryWaveSize,
  decideCmsCanaryRunStatus,
  evaluateCmsCanaryStopLoss,
  type CmsCanaryStopLoss
} from "./cms-canary-run.service";

const policy: CmsCanaryStopLoss = {
  minCompletedBeforeEvaluate: 5,
  maxFailureRate: 0.2,
  maxConsecutiveFailures: 3,
  maxAuthFailures: 2,
  maxPublicVerificationFailures: 2,
  maxIndeterminateWrites: 1
};

describe("persistent CMS canary stop-loss", () => {
  it("stops immediately after the first indeterminate write", () => {
    expect(evaluateCmsCanaryStopLoss([
      { state: "failed", diagnosticClass: "indeterminate_write" }
    ], policy)).toBe("stop_loss_indeterminate_write");
  });

  it("stops on the second authentication or public-verification failure", () => {
    expect(evaluateCmsCanaryStopLoss([
      { state: "failed", diagnosticClass: "auth_or_credential" },
      { state: "failed", diagnosticClass: "auth_or_credential" }
    ], policy)).toBe("stop_loss_auth_failures");
    expect(evaluateCmsCanaryStopLoss([
      { state: "failed", diagnosticClass: "public_verification" },
      { state: "failed", diagnosticClass: "public_verification" }
    ], policy)).toBe("stop_loss_public_verification_failures");
  });

  it("uses snapshot ordinal order for consecutive failures", () => {
    expect(evaluateCmsCanaryStopLoss([
      { state: "succeeded", diagnosticClass: null },
      { state: "failed", diagnosticClass: "worker_or_runtime" },
      { state: "blocked", diagnosticClass: "permission_or_capability" },
      { state: "failed", diagnosticClass: "worker_or_runtime" }
    ], policy)).toBe("stop_loss_consecutive_failures");
  });

  it("does not join failures across an unfinished ordinal", () => {
    expect(evaluateCmsCanaryStopLoss([
      { state: "failed", diagnosticClass: "worker_or_runtime" },
      { state: "running", diagnosticClass: null },
      { state: "failed", diagnosticClass: "worker_or_runtime" },
      { state: "failed", diagnosticClass: "worker_or_runtime" }
    ], policy)).toBeNull();
  });

  it("evaluates failure rate inclusively only after the minimum terminal count", () => {
    const oneFailure = [
      { state: "succeeded", diagnosticClass: null },
      { state: "succeeded", diagnosticClass: null },
      { state: "succeeded", diagnosticClass: null },
      { state: "succeeded", diagnosticClass: null },
      { state: "failed", diagnosticClass: "worker_or_runtime" }
    ];
    expect(evaluateCmsCanaryStopLoss(oneFailure, policy)).toBe("stop_loss_failure_rate");
    expect(evaluateCmsCanaryStopLoss(oneFailure.slice(0, 4), policy)).toBeNull();
  });

  it("does not count planned, running or unused reserve items as failures", () => {
    expect(evaluateCmsCanaryStopLoss([
      { state: "planned", diagnosticClass: null },
      { state: "running", diagnosticClass: null },
      { state: "unused", diagnosticClass: null },
      { state: "succeeded", diagnosticClass: null }
    ], policy)).toBeNull();
  });

  it("does not stop an all-success sample when maxFailureRate is zero", () => {
    expect(evaluateCmsCanaryStopLoss(Array.from({ length: 5 }, () => ({
      state: "succeeded",
      diagnosticClass: null
    })), { ...policy, maxFailureRate: 0 })).toBeNull();
  });
});

describe("persistent CMS canary run state machine", () => {
  it("caps every wave by the authoritative deficit", () => {
    expect(calculateCmsCanaryWaveSize(50, 50, 15)).toBe(15);
    expect(calculateCmsCanaryWaveSize(50, 25, 100)).toBe(25);
    expect(calculateCmsCanaryWaveSize(10, 50, 0)).toBe(0);
  });

  it("drains in-flight jobs before declaring a reached target completed", () => {
    expect(decideCmsCanaryRunStatus(500, 500, { inFlight: 35, planned: 300 }, null)).toEqual({
      status: "observing",
      stopReason: "target_reached_draining"
    });
    expect(decideCmsCanaryRunStatus(500, 500, { inFlight: 0, planned: 0 }, null)).toEqual({
      status: "completed",
      stopReason: null
    });
  });

  it("never reports an exhausted reserve below target as completed", () => {
    expect(decideCmsCanaryRunStatus(400, 500, { inFlight: 0, planned: 0 }, null)).toEqual({
      status: "stopped",
      stopReason: "reserve_exhausted_before_target"
    });
  });
});
