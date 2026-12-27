import { describe, expect, it } from "vitest";
import { buildScalingPolicy, isTargetConcurrencyReady, resolveQueueAdmission } from "./scaling-policy";

describe("scaling policy", () => {
  it("defaults to the 20 projects / 500 links / 20 worker target", () => {
    const policy = buildScalingPolicy(() => undefined);

    expect(policy.targetProjects).toBe(20);
    expect(policy.targetLinksPerProject).toBe(500);
    expect(policy.targetWorkerConcurrency).toBe(20);
    expect(policy.workerConcurrency).toBe(2);
    expect(policy.maxWaitingJobs).toBe(10_000);
    expect(policy.maxActiveJobs).toBe(20);
    expect(policy.perDomainConcurrency).toBe(1);
    expect(policy.perSiteConcurrency).toBe(1);
    expect(policy.perProjectConcurrency).toBe(1);
    expect(policy.perProxyPoolConcurrency).toBe(2);
    expect(policy.runtimeThrottleRetryDelayMs).toBe(30_000);
    expect(policy.projectBatchMaxProjects).toBe(20);
    expect(policy.siteCooldownFailureThreshold).toBe(2);
    expect(policy.projectBatchWaveSize).toBe(20);
  });

  it("loads explicit project and proxy-pool runtime limits and fails invalid values to safe defaults", () => {
    const configured = buildScalingPolicy((key) => {
      if (key === "PROJECT_MAX_CONCURRENT_JOBS") return "3";
      if (key === "PROXY_POOL_MAX_CONCURRENT_JOBS") return "7";
      return undefined;
    });
    expect(configured.perProjectConcurrency).toBe(3);
    expect(configured.perProxyPoolConcurrency).toBe(7);

    const invalid = buildScalingPolicy((key) => {
      if (key === "PROJECT_MAX_CONCURRENT_JOBS") return "0";
      if (key === "PROXY_POOL_MAX_CONCURRENT_JOBS") return "not-a-number";
      return undefined;
    });
    expect(invalid.perProjectConcurrency).toBe(1);
    expect(invalid.perProxyPoolConcurrency).toBe(2);
  });

  it("reports target concurrency readiness from runtime worker concurrency", () => {
    expect(isTargetConcurrencyReady(buildScalingPolicy((key) => (key === "WORKER_CONCURRENCY" ? "20" : undefined)))).toBe(true);
    expect(isTargetConcurrencyReady(buildScalingPolicy((key) => (key === "WORKER_CONCURRENCY" ? "10" : undefined)))).toBe(false);
  });

  it("rejects a planned wave that would exceed the waiting queue limit", () => {
    const policy = buildScalingPolicy((key) => {
      if (key === "QUEUE_MAX_WAITING_JOBS") return "25";
      return undefined;
    });

    const decision = resolveQueueAdmission({
      policy,
      waitingJobs: 20,
      activeJobs: 0,
      plannedJobs: 6
    });

    expect(decision.accepted).toBe(false);
    expect(decision.reasons).toEqual(["queue_waiting_limit_exceeded:26/25"]);
  });

  it("accepts a waiting wave when all active worker slots are occupied", () => {
    const policy = buildScalingPolicy((key) => {
      if (key === "QUEUE_MAX_ACTIVE_JOBS") return "20";
      return undefined;
    });

    const decision = resolveQueueAdmission({
      policy,
      waitingJobs: 0,
      activeJobs: 20,
      plannedJobs: 1
    });

    expect(decision.accepted).toBe(true);
    expect(decision.reasons).toEqual([]);
  });

  it("allows a zero-sized wave even when active jobs are at the limit", () => {
    const policy = buildScalingPolicy((key) => {
      if (key === "QUEUE_MAX_ACTIVE_JOBS") return "20";
      return undefined;
    });

    const decision = resolveQueueAdmission({
      policy,
      waitingJobs: 0,
      activeJobs: 20,
      plannedJobs: 0
    });

    expect(decision.accepted).toBe(true);
    expect(decision.reasons).toEqual([]);
  });

  it("keeps queue admission as a hard capacity invariant when the retired gate is false", () => {
    const policy = buildScalingPolicy((key) => {
      if (key === "QUEUE_ADMISSION_ENABLED") return "false";
      if (key === "QUEUE_MAX_WAITING_JOBS") return "1";
      if (key === "QUEUE_MAX_ACTIVE_JOBS") return "1";
      return undefined;
    });

    const decision = resolveQueueAdmission({
      policy,
      waitingJobs: 10,
      activeJobs: 10,
      plannedJobs: 10
    });

    expect(decision.accepted).toBe(false);
    expect(decision.reasons).toEqual(["queue_waiting_limit_exceeded:20/1"]);
  });
});
