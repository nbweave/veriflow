import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserExecutionPreflightError } from "./browser-execution-preflight";
import { WorkerStructuredPageStateContractError } from "./browser-structured-page-state";
import type { WorkerConfig } from "./config";
import { createPlacementFulfillmentQueueWorker, executeFulfillmentClaim } from "./placement-fulfillment-queue-worker";

const queueHarness = vi.hoisted(() => ({
  processor: undefined as undefined | ((job: { data: unknown }) => Promise<unknown>),
  workerOptions: undefined as undefined | Record<string, unknown>,
  repositoryConstructed: vi.fn(),
  claim: vi.fn(),
  settle: vi.fn(),
  admit: vi.fn(),
  browserAdapterConstructed: vi.fn(),
  browserExecute: vi.fn(),
  liveRuntimeConstructed: vi.fn(),
  liveExecute: vi.fn(),
  liveExploreGoal: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_queueName: string, processor: (job: { data: unknown }) => Promise<unknown>, options: Record<string, unknown>) {
      queueHarness.processor = processor;
      queueHarness.workerOptions = options;
    }
  },
}));

vi.mock("./placement-fulfillment-api-repository", () => ({
  PlacementFulfillmentApiRepository: class {
    claim = queueHarness.claim;
    settle = queueHarness.settle;
    admit = queueHarness.admit;
    constructor() { queueHarness.repositoryConstructed(); }
  },
}));

vi.mock("./browser-execution-adapter", () => ({
  WorkerBrowserExecutionAdapter: class {
    execute = queueHarness.browserExecute;
    constructor() { queueHarness.browserAdapterConstructed(); }
  },
}));

vi.mock("./fulfillment-live-browser-runtime", () => ({
  FulfillmentLiveBrowserRuntime: class {
    execute = queueHarness.liveExecute;
    exploreGoal = queueHarness.liveExploreGoal;
    constructor() { queueHarness.liveRuntimeConstructed(); }
  },
}));

describe("M3 placement fulfillment worker", () => {
  beforeEach(() => {
    queueHarness.processor = undefined;
    queueHarness.workerOptions = undefined;
    vi.clearAllMocks();
  });

  it("does not start browser capacity while the browser kill switch is off", async () => {
    createPlacementFulfillmentQueueWorker({
      redisUrl: "redis://localhost:6379",
      browserExecutionEnabled: false,
    } as unknown as WorkerConfig, { acquireContext: vi.fn() } as never);

    expect(queueHarness.repositoryConstructed).not.toHaveBeenCalled();
    expect(queueHarness.browserAdapterConstructed).not.toHaveBeenCalled();
    expect(queueHarness.liveRuntimeConstructed).not.toHaveBeenCalled();
    expect(queueHarness.workerOptions).toMatchObject({ concurrency: 1, autorun: false });
    await expect(queueHarness.processor?.({ data: { workRef: "work_123" } })).rejects.toThrow("CANONICAL_BROWSER_EXECUTION_DISABLED");
    expect(queueHarness.claim).not.toHaveBeenCalled();
    expect(queueHarness.browserExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExploreGoal).not.toHaveBeenCalled();
    expect(queueHarness.admit).not.toHaveBeenCalled();
    expect(queueHarness.settle).not.toHaveBeenCalled();
  });

  it("uses bounded worker concurrency without exceeding browser capacity", () => {
    createPlacementFulfillmentQueueWorker({
      redisUrl: "redis://localhost:6379", concurrency: 6,
      browserPool: { maxBrowsers: 2, maxContextsPerBrowser: 2 } as never,
    } as unknown as WorkerConfig, { acquireContext: vi.fn() } as never);

    expect(queueHarness.workerOptions).toMatchObject({ concurrency: 4 });
  });

  it("does not turn a process-local flag change into mutation authority", async () => {
    const config = {
      redisUrl: "redis://localhost:6379",
      browserExecutionEnabled: true,
    } as WorkerConfig;
    createPlacementFulfillmentQueueWorker(config, { acquireContext: vi.fn() } as never);
    config.browserExecutionEnabled = false;

    await expect(queueHarness.processor?.({ data: { workRef: "work_123" } })).rejects.toThrow("CANONICAL_BROWSER_EXECUTION_DISABLED");
    expect(queueHarness.claim).not.toHaveBeenCalled();
    expect(queueHarness.browserExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExecute).not.toHaveBeenCalled();
    expect(queueHarness.settle).not.toHaveBeenCalled();
  });

  it("does not execute a LIVE claim while process-wide mutation gates are disabled", async () => {
    queueHarness.claim.mockResolvedValueOnce(claim({ kind: "PLACE", allowedEffects: "LIVE" }));
    createPlacementFulfillmentQueueWorker({
      redisUrl: "redis://localhost:6379",
      browserExecutionEnabled: true,
      registrationMutationEnabled: false,
      placementMutationEnabled: false,
    } as WorkerConfig, { acquireContext: vi.fn() } as never);

    await expect(queueHarness.processor?.({ data: { workRef: "work_123" } })).rejects.toThrow("CANONICAL_LIVE_MUTATION_GATES_DISABLED");
    expect(queueHarness.browserExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExploreGoal).not.toHaveBeenCalled();
    expect(queueHarness.settle).not.toHaveBeenCalled();
  });

  it("allows read-only reconciliation of an existing LIVE claim while mutation gates remain disabled", async () => {
    const fact = { kind: "RECONCILIATION_COMPLETED", outcome: "EFFECT_EXISTS" };
    queueHarness.claim.mockResolvedValueOnce(claim({ kind: "RECONCILE", allowedEffects: "LIVE" }));
    queueHarness.liveExecute.mockResolvedValueOnce(fact);
    queueHarness.settle.mockResolvedValueOnce({ state: "COMPLETED" });
    createPlacementFulfillmentQueueWorker({
      redisUrl: "redis://localhost:6379",
      browserExecutionEnabled: true,
      registrationMutationEnabled: false,
      placementMutationEnabled: false,
      typedApiExecutionEnabled: true,
    } as WorkerConfig, { acquireContext: vi.fn() } as never);

    await expect(queueHarness.processor?.({ data: { workRef: "work_123" } })).resolves.toEqual({ state: "COMPLETED" });
    expect(queueHarness.liveExecute).toHaveBeenCalledWith(
      expect.objectContaining({ claim: expect.objectContaining({ kind: "RECONCILE" }) }),
      expect.stringMatching(/^fulfillment-worker-/),
    );
    expect(queueHarness.settle).toHaveBeenCalledOnce();
    expect(queueHarness.browserExecute).not.toHaveBeenCalled();
    expect(queueHarness.liveExploreGoal).not.toHaveBeenCalled();
  });

  it("settles a durable planning stop without opening the browser on redelivery", async () => {
    const browser = { execute: vi.fn() };
    const live = { execute: vi.fn(), exploreGoal: vi.fn() };
    const loaded = claim() as any;
    loaded.planningOutcome = {
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "ai-provider-unknown-error",
      pageState: { observationId: "durable-observation" },
    };

    await expect(executeFulfillmentClaim(loaded, browser as never, live as never, "worker-2")).resolves.toMatchObject({
      kind: "WORK_STOPPED", diagnosticRef: "ai-provider-unknown-error", pageState: { observationId: "durable-observation" },
    });
    expect(browser.execute).not.toHaveBeenCalled();
    expect(live.exploreGoal).not.toHaveBeenCalled();
    expect(live.execute).not.toHaveBeenCalled();
  });
  it("settles shadow work before any mutation/browser call after the initial observation", async () => {
    const browser = { execute: vi.fn() };
    await expect(executeFulfillmentClaim(claim({ kind: "PLACE", allowedEffects: "READONLY" }), browser as never)).resolves.toEqual({
      kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "shadow-readonly-complete",
    });
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("fails an unconnected live mutation stage closed without touching the browser", async () => {
    const browser = { execute: vi.fn() };
    await expect(executeFulfillmentClaim(claim({ kind: "PLACE", allowedEffects: "LIVE" }), browser as never)).resolves.toEqual({
      kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "m3-worker-stage-not-connected:place",
    });
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("delegates connected live stages to the single worker-owned runtime", async () => {
    const browser = { execute: vi.fn() };
    const fact = { kind: "PLACEMENT_COMPLETED", mutationIntentRef: "mutation-1" };
    const live = { execute: vi.fn(async () => fact) };
    await expect(executeFulfillmentClaim(claim({ kind: "PLACE", allowedEffects: "LIVE" }), browser as never, live as never, "worker-1")).resolves.toBe(fact);
    expect(live.execute).toHaveBeenCalledWith(expect.objectContaining({ claim: expect.objectContaining({ kind: "PLACE" }) }), "worker-1");
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("routes a typed API claim through the same queue owner without touching the browser lane", async () => {
    const browser = { execute: vi.fn() };
    const live = { execute: vi.fn(), exploreGoal: vi.fn() };
    const fact = { kind: "OBSERVATION_COMPLETED", accountRoute: "FRESH_REGISTRATION" };
    const typedApi = { execute: vi.fn(async () => fact) };
    const loaded: any = claim({ allowedEffects: "LIVE" });
    loaded.execution = { ...loaded.execution, executorKind: "TYPED_API" };

    await expect(executeFulfillmentClaim(loaded, browser as never, live as never, "worker-1", typedApi as never)).resolves.toBe(fact);
    expect(typedApi.execute).toHaveBeenCalledWith(loaded, "worker-1");
    expect(live.execute).not.toHaveBeenCalled();
    expect(live.exploreGoal).not.toHaveBeenCalled();
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("delegates a live fresh initial observation to bounded registration exploration", async () => {
    const browser = { execute: vi.fn() };
    const fact = {
      kind: "OBSERVATION_COMPLETED",
      pageState: { schemaVersion: "structured-page-state/v1" },
      accountRoute: "FRESH_REGISTRATION",
      registrationPrefillReady: true,
      existingCredentialRef: null,
    };
    const live = { execute: vi.fn(), exploreGoal: vi.fn(async () => fact) };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      browser as never,
      live as never,
      "worker-1",
    )).resolves.toBe(fact);

    expect(live.exploreGoal).toHaveBeenCalledWith(expect.objectContaining({ claim: expect.objectContaining({ kind: "OBSERVE_CURRENT_STATE" }) }), "worker-1");
    expect(live.execute).not.toHaveBeenCalled();
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("turns a deterministic current-page contract failure into one typed stop", async () => {
    const browser = { execute: vi.fn() };
    const live = {
      execute: vi.fn(),
      exploreGoal: vi.fn(async () => { throw new WorkerStructuredPageStateContractError(); }),
    };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      browser as never,
      live as never,
      "worker-1",
    )).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "UNSUPPORTED",
      next: "NEW_INTENT",
      diagnosticRef: "worker-contract:structured-page-state-invalid",
    });
    expect(live.exploreGoal).toHaveBeenCalledOnce();
  });

  it("keeps unavailable robots policy recoverable without starting a mutation", async () => {
    const browser = { execute: vi.fn() };
    const live = {
      execute: vi.fn(),
      exploreGoal: vi.fn(async () => {
        throw new BrowserExecutionPreflightError("POLICY_REJECTED", "ROBOTS_POLICY_UNAVAILABLE");
      }),
    };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      browser as never,
      live as never,
      "worker-1",
    )).rejects.toThrow("BROWSER_PREFLIGHT_TRANSIENT:robots_policy_unavailable");
    expect(live.exploreGoal).toHaveBeenCalledOnce();
    expect(live.execute).not.toHaveBeenCalled();
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("turns a live robots denial into one durable policy stop", async () => {
    const browser = { execute: vi.fn() };
    const live = {
      execute: vi.fn(async () => {
        throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
      }),
      exploreGoal: vi.fn(),
    };

    await expect(executeFulfillmentClaim(
      claim({ kind: "PLACE", allowedEffects: "LIVE" }),
      browser as never,
      live as never,
      "worker-1",
    )).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "NONE",
      diagnosticRef: "browser:robots_blocked",
    });
    expect(live.execute).toHaveBeenCalledOnce();
    expect(live.exploreGoal).not.toHaveBeenCalled();
    expect(browser.execute).not.toHaveBeenCalled();
  });

  it("keeps an invalid browser target as a permanent fail-closed policy stop", async () => {
    const live = {
      execute: vi.fn(),
      exploreGoal: vi.fn(async () => {
        throw new BrowserExecutionPreflightError("POLICY_REJECTED", "BROWSER_EXECUTION_TARGET_INVALID");
      }),
    };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      { execute: vi.fn() } as never,
      live as never,
      "worker-1",
    )).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "NONE",
      diagnosticRef: "browser:browser_execution_target_invalid",
    });
  });

  it("does not persist or settle an untyped preflight message", async () => {
    const live = {
      execute: vi.fn(),
      exploreGoal: vi.fn(async () => {
        throw new BrowserExecutionPreflightError("POLICY_REJECTED", ["AKIA", "ABCDEFGHIJKLMNOP"].join(""));
      }),
    };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      { execute: vi.fn() } as never,
      live as never,
      "worker-1",
    )).rejects.toThrow("BROWSER_PREFLIGHT_TRANSIENT:policy_rejected");
  });

  it("leaves a transient execution failure recoverable", async () => {
    const browser = { execute: vi.fn() };
    const live = {
      execute: vi.fn(),
      exploreGoal: vi.fn(async () => { throw new Error("page.goto: net::ERR_TIMED_OUT"); }),
    };

    await expect(executeFulfillmentClaim(
      claim({ allowedEffects: "LIVE" }),
      browser as never,
      live as never,
      "worker-1",
    )).rejects.toThrow("ERR_TIMED_OUT");
  });

  it("turns a robots denial into a terminal policy fact and preserves zero mutation", async () => {
    const browser = { execute: vi.fn(async (_command: unknown) => ({ status: "FAILED", failureCode: "ROBOTS_BLOCKED" })) };
    await expect(executeFulfillmentClaim(claim(), browser as never)).resolves.toEqual({
      kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "browser:robots_blocked",
    });
    expect(browser.execute).toHaveBeenCalledOnce();
    expect(browser.execute.mock.calls[0]![0]).toMatchObject({ operation: "OBSERVE_SAME_ORIGIN", target: { canonicalOrigin: "https://site.test", path: "/" } });
  });

  it("retries a temporary read-only browser receipt instead of terminalizing research", async () => {
    const browser = { execute: vi.fn(async () => ({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" })) };

    await expect(executeFulfillmentClaim(claim(), browser as never))
      .rejects.toThrow("BROWSER_EXECUTION_TRANSIENT:browser_unavailable");
    expect(browser.execute).toHaveBeenCalledOnce();
  });

  it("completes a read-only observation with its canonical page state and no second work", async () => {
    const pageState = { schemaVersion: "structured-page-state/v1" };
    const browser = { execute: vi.fn(async () => ({ status: "SUCCEEDED", httpStatus: 200, pageState })) };
    await expect(executeFulfillmentClaim(claim(), browser as never)).resolves.toEqual({
      kind: "READONLY_RESEARCH_COMPLETED", httpStatus: 200, pageState,
    });
  });
});

function claim(overrides: Record<string, unknown> = {}) {
  return {
    claim: {
      workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "OBSERVE_CURRENT_STATE", generation: 1,
      claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "READONLY", ...overrides,
    },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/", existingCredentialRef: null },
    current: {},
  };
}
