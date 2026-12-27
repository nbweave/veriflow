import { describe, expect, it } from "vitest";
import { BrowserExecutionPreflightError, ProductionBrowserExecutionPreflight } from "./browser-execution-preflight";

// MECHANISM documentation for the regression found in the 2026-09-20 worker change review.
//
// SCOPE, stated so this file is not mistaken for something it is not: it hand-builds instances and never imports
// placement-fulfillment-queue-worker, so it does NOT guard the production wiring and would stay green if the wiring
// regressed. preflight-wiring.regression.test.ts is the guard; this file only shows WHY the wiring matters.
//
// d0adcc4 wired TWO independent ProductionBrowserExecutionPreflight instances: the adapter constructed its own
// default, and FulfillmentLiveBrowserRuntime received `undefined` and constructed a second. The candidate passes ONE
// shared instance to both. ProductionBrowserExecutionPreflight carries per-instance state -- unavailableRobotsUntil,
// a 60s cache of "robots.txt could not be fetched" -- so the two caches became one.
//
// Consequence proved below: a robots fetch failure recorded while serving one job suppresses the robots check for the
// other path, and a Disallow that WOULD have blocked a live registration is not seen.

const ORIGIN = "https://site.example";
const PUBLIC_ADDR = [{ address: "93.184.216.34", family: 4 as const }];
const DISALLOW = "User-agent: *\nDisallow: /register\n";

function preflight(script: Array<"fail" | "disallow">) {
  let call = 0;
  return new ProductionBrowserExecutionPreflight({
    resolveHost: async () => PUBLIC_ADDR,
    now: () => 1_000_000,                       // frozen: the 60s cache window is always open
    fetchHop: async () => {
      const step = script[Math.min(call++, script.length - 1)];
      return step === "fail"
        ? { status: 503, headers: {}, body: "" }        // unfetchable -> caches the origin as unavailable
        : { status: 200, headers: {}, body: DISALLOW }; // the rule that should block /register
    },
  });
}

async function blocked(p: ProductionBrowserExecutionPreflight, path: string) {
  try {
    await p.assertAllowed(`${ORIGIN}${path}`, 2_000_000);
    return false;
  } catch (error) {
    if (error instanceof BrowserExecutionPreflightError) return error.failureCode === "ROBOTS_BLOCKED";
    throw error;
  }
}

describe("the per-instance robots cache, which is why the wiring matters", () => {
  it("an isolated instance consults the origin itself, so a Disallow reaches it", async () => {
    const first = preflight(["fail"]);
    await blocked(first, "/observe");                 // this instance now has the origin cached unavailable
    const second = preflight(["disallow"]);           // a separate instance, as the baseline wired it
    expect(await blocked(second, "/register")).toBe(true);
  });

  it("a SHARED instance skips the fetch entirely once the origin is cached, which is the mechanism", async () => {
    // Asserted on the transport, not on the outcome: the point is that no second fetch happens, so whatever the
    // origin would have said is never consulted. Pinning "the registration proceeds" as an expectation would make a
    // future genuine fix inside ProductionBrowserExecutionPreflight look like a regression.
    let fetches = 0;
    const shared = new ProductionBrowserExecutionPreflight({
      resolveHost: async () => PUBLIC_ADDR,
      now: () => 1_000_000,
      fetchHop: async () => { fetches += 1; return fetches === 1 ? { status: 503, headers: {}, body: "" } : { status: 200, headers: {}, body: DISALLOW }; },
    });
    await blocked(shared, "/observe");
    const afterFirst = fetches;
    await blocked(shared, "/register");
    expect(fetches).toBe(afterFirst);                 // no second robots fetch: the cache answered
  });

  it("names the mechanism: a fresh instance with the same transport does consult the origin", async () => {
    const fresh = preflight(["disallow"]);
    expect(await blocked(fresh, "/register")).toBe(true);
  });
});
