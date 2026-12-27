import { describe, expect, it, vi } from "vitest";
import {
  resolveRuntimeThrottle,
  RuntimeThrottleService,
  runtimeThrottleLockKeys,
  type RuntimeThrottleInput
} from "./runtime-throttle.service";

const policy = {
  perSiteConcurrency: 1,
  perDomainConcurrency: 2,
  perProjectConcurrency: 3,
  perProxyPoolConcurrency: 4,
  runtimeThrottleRetryDelayMs: 30_000
};

function input(overrides: Partial<RuntimeThrottleInput> = {}): RuntimeThrottleInput {
  return {
    policy,
    runningSiteJobs: 0,
    runningDomainJobs: 0,
    runningProjectJobs: 0,
    runningProxyPoolJobs: 0,
    proxyPoolId: "pool-1",
    proxyPoolScopeRequired: true,
    ...overrides
  };
}

describe("resolveRuntimeThrottle", () => {
  it("accepts jobs below every runtime scope", () => {
    expect(resolveRuntimeThrottle(input({ runningDomainJobs: 1, runningProjectJobs: 2, runningProxyPoolJobs: 3 }))).toMatchObject({
      accepted: true,
      reasons: [],
      retryAfterMs: 30_000,
      maxProjectJobs: 3,
      maxProxyPoolJobs: 4
    });
  });

  it("rejects jobs when site, domain, project and proxy-pool limits are reached", () => {
    expect(resolveRuntimeThrottle(input({
      runningSiteJobs: 1,
      runningDomainJobs: 2,
      runningProjectJobs: 3,
      runningProxyPoolJobs: 4
    }))).toMatchObject({
      accepted: false,
      reasons: [
        "site_concurrency_limit_reached:1/1",
        "domain_concurrency_limit_reached:2/2",
        "project_concurrency_limit_reached:3/3",
        "proxy_pool_concurrency_limit_reached:4/4"
      ]
    });
  });

  it("fails closed when a job has a proxy endpoint without a pool scope", () => {
    expect(resolveRuntimeThrottle(input({ proxyPoolId: null }))).toMatchObject({
      accepted: false,
      reasons: ["proxy_pool_scope_missing"]
    });
  });

  it("fails malformed counters and limits to a rejection instead of bypassing quotas", () => {
    expect(resolveRuntimeThrottle(input({
      policy: { ...policy, perProjectConcurrency: Number.NaN },
      runningProjectJobs: Number.NaN
    }))).toMatchObject({
      accepted: false,
      maxProjectJobs: 1,
      runningProjectJobs: 1,
      reasons: ["project_concurrency_limit_reached:1/1"]
    });
  });
});

describe("RuntimeThrottleService atomic scopes", () => {
  it("locks deterministic project/run/site/domain/pool scopes before counting running jobs", async () => {
    const job = {
      id: "job-1",
      siteId: "site-1",
      projectId: "project-1",
      projectRunId: "run-1",
      proxyEndpointId: "proxy-1",
      site: { domain: "Example.COM" },
      proxyEndpoint: { poolId: "pool-1" }
    };
    const executeRaw = vi.fn(async () => 1);
    const count = vi.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(3);
    const service = new RuntimeThrottleService(
      {} as never,
      { getPolicy: vi.fn(() => policy) } as never
    );

    await expect(service.resolveJobStartDecisionTx({ $executeRaw: executeRaw, job: { count } } as never, job))
      .resolves.toMatchObject({ accepted: true, proxyPoolId: "pool-1" });

    expect(runtimeThrottleLockKeys(job)).toEqual([
      "runtime-throttle:domain:example.com",
      "runtime-throttle:project-run:run-1",
      "runtime-throttle:project:project-1",
      "runtime-throttle:proxy-pool:pool-1",
      "runtime-throttle:site:site-1"
    ]);
    expect(executeRaw).toHaveBeenCalledTimes(5);
    expect(count).toHaveBeenNthCalledWith(3, {
      where: { id: { not: "job-1" }, projectId: "project-1", status: "running" }
    });
    expect(count).toHaveBeenNthCalledWith(4, {
      where: { id: { not: "job-1" }, status: "running", proxyEndpoint: { poolId: "pool-1" } }
    });
  });
});
