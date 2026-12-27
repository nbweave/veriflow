import { describe, expect, it, vi } from "vitest";
import { createPlacementFulfillmentQueueWorker } from "./placement-fulfillment-queue-worker";
import { BrowserExecutionPreflightError, ProductionBrowserExecutionPreflight } from "./browser-execution-preflight";

// Regression for the shared-preflight defect found on 2026-09-20.
//
// The factory cases exercise the REAL factory wiring, not two hand-built instances: they call
// createPlacementFulfillmentQueueWorker and inspect what the production code actually hands to each consumer.
// Reverting the fix -- passing one instance to both -- makes the first assertion fail.
//
// The case beside them hand-builds two real ProductionBrowserExecutionPreflight instances and calls
// assertAllowed with injected resolveHost, now, and fetchHop (no DNS or HTTP). That states the cost of the
// split: a second instance fetches robots.txt again inside the 60s unavailable window. Shared-instance
// suppression stays in shared-preflight-cache.falsifier.test.ts and is not re-specified here.

const adapterCalls: unknown[][] = [];
const liveCalls: unknown[][] = [];

vi.mock("bullmq", () => ({ Worker: class { constructor(..._a: unknown[]) {} async close() {} } }));
vi.mock("./browser-execution-adapter", () => ({
  WorkerBrowserExecutionAdapter: class { constructor(...args: unknown[]) { adapterCalls.push(args); } },
}));
vi.mock("./fulfillment-live-browser-runtime", () => ({
  FulfillmentLiveBrowserRuntime: class { constructor(...args: unknown[]) { liveCalls.push(args); } },
}));
vi.mock("./placement-fulfillment-api-repository", () => ({
  PlacementFulfillmentApiRepository: class { constructor(..._a: unknown[]) {} },
}));
vi.mock("./captcha-challenge-executor", () => ({
  ProductionCaptchaChallengeExecutor: class { constructor(..._a: unknown[]) {} },
}));
vi.mock("./fulfillment-typed-api-runtime", () => ({
  FulfillmentTypedApiRuntime: class { constructor(..._a: unknown[]) {} },
}));
vi.mock("./fulfillment-typed-api-transport", () => ({
  DisabledFulfillmentTypedApiTransport: class { constructor(..._a: unknown[]) {} },
  HttpsFulfillmentTypedApiTransport: class { constructor(..._a: unknown[]) {} },
}));

// Static imports, not top-level await: vi.mock is hoisted above them, and the worker's tsc build compiles this file
// too -- top-level await fails that build with TS1378 even though vitest accepts it.

function build(fixture?: { origin: string; hostname: string; ipv4: string }) {
  adapterCalls.length = 0; liveCalls.length = 0;
  const config = {
    redisUrl: "redis://127.0.0.1:6379",
    apiBaseUrl: "http://api.invalid/api",
    callbackToken: "t",
    concurrency: 1,
    browserExecutionEnabled: true,
    browserPool: { maxBrowsers: 1, maxContextsPerBrowser: 1 },
    canonicalControlledFixture: fixture,
  } as never;
  createPlacementFulfillmentQueueWorker(config, {} as never);
  return {
    adapterPreflight: adapterCalls[0]?.[1],
    livePreflight: liveCalls[0]?.[2],
  };
}

describe("preflight wiring in the real queue-worker factory", () => {
  it("gives the adapter and the live runtime DISTINCT preflight instances", () => {
    const { adapterPreflight, livePreflight } = build();
    expect(adapterPreflight).toBeInstanceOf(ProductionBrowserExecutionPreflight);
    expect(livePreflight).toBeInstanceOf(ProductionBrowserExecutionPreflight);
    // The defect was one object handed to both, which merged their robots-unavailable caches.
    expect(adapterPreflight).not.toBe(livePreflight);
  });

  it("still threads the controlled fixture into BOTH, so the fix does not undo the feature it came from", () => {
    const fixture = { origin: "https://fixture.test", hostname: "fixture.test", ipv4: "198.51.100.7" };
    const { adapterPreflight, livePreflight } = build(fixture);
    expect((adapterPreflight as { controlledFixture?: unknown }).controlledFixture).toEqual(fixture);
    expect((livePreflight as { controlledFixture?: unknown }).controlledFixture).toEqual(fixture);
    expect(adapterPreflight).not.toBe(livePreflight);
  });

  it("keeps the per-instance cache independent, which is the property the isolation exists for", () => {
    const { adapterPreflight, livePreflight } = build();
    const cacheOf = (p: unknown) => (p as { unavailableRobotsUntil: Map<string, number> }).unavailableRobotsUntil;
    cacheOf(adapterPreflight).set("https://site.example", Date.now() + 60_000);
    expect(cacheOf(livePreflight).has("https://site.example")).toBe(false);
  });
});

const PUBLIC_ADDR = [{ address: "93.184.216.34", family: 4 as const }];
const FROZEN_NOW = 1_000_000;
const DEADLINE = 2_000_000;
const ORIGIN = "https://site.example";
const DISALLOW = "User-agent: *\nDisallow: /register\n";

describe("duplicate robots fetch across separate preflight instances", () => {
  it("fetches robots.txt again on a second instance inside the 60s unavailable window, and a Disallow still throws ROBOTS_BLOCKED", async () => {
    // now is frozen, so the second assertAllowed is 0 ms after the first — inside the 60 second window.
    // HTTP 503 is the falsifier's unavailable hop: fetchRobots treats a non-2xx status as null and caches it.
    let firstFetches = 0;
    let secondFetches = 0;
    let secondRobotsUrl = "";
    const first = new ProductionBrowserExecutionPreflight({
      resolveHost: async () => PUBLIC_ADDR,
      now: () => FROZEN_NOW,
      fetchHop: async () => {
        firstFetches += 1;
        return { status: 503, headers: {}, body: "" };
      },
    });
    const second = new ProductionBrowserExecutionPreflight({
      resolveHost: async () => PUBLIC_ADDR,
      now: () => FROZEN_NOW,
      fetchHop: async (input) => {
        secondFetches += 1;
        secondRobotsUrl = input.url.href;
        return { status: 200, headers: {}, body: DISALLOW };
      },
    });

    await expect(first.assertAllowed(`${ORIGIN}/observe`, DEADLINE)).resolves.toBeUndefined();
    expect(firstFetches).toBe(1);
    expect(secondFetches).toBe(0);

    let caught: unknown;
    try {
      await second.assertAllowed(`${ORIGIN}/register`, DEADLINE);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowserExecutionPreflightError);
    expect((caught as BrowserExecutionPreflightError).failureCode).toBe("ROBOTS_BLOCKED");
    expect(secondFetches).toBe(1);
    expect(secondRobotsUrl).toBe(`${ORIGIN}/robots.txt`);
  });
});
