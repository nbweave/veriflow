import { describe, expect, it } from "vitest";
import {
  assertPublicReadOnlyProxyEndpoint,
  classifyReadOnlyProxyFailure,
  isBetterReadOnlyPreflight,
  normalizeReadOnlyProxySecret,
  planReadOnlyPreflightProxyAttempts,
  proxyAllowsReadOnlyPreflight,
  selectReadOnlyPreflightProxyIndex,
  shouldTryReadOnlyProxyFallback,
  toBrowserProxyConfiguration
} from "./read-only-preflight-proxy";

const probe = (overrides: Record<string, unknown> = {}) => ({
  version: 1 as const,
  status: "terminal_blocked" as const,
  score: 0,
  checkedAt: new Date(0).toISOString(),
  reason: "No current registration or direct-submission form",
  signals: [],
  ...overrides
});

describe("read-only preflight proxy policy", () => {
  it("accepts placement/intake proxy scopes and rejects discovery-only endpoints", () => {
    expect(proxyAllowsReadOnlyPreflight(null)).toBe(false);
    expect(proxyAllowsReadOnlyPreflight(null, true)).toBe(true);
    expect(proxyAllowsReadOnlyPreflight("linkbuilding,preflight")).toBe(true);
    expect(proxyAllowsReadOnlyPreflight("site_intake")).toBe(true);
    expect(proxyAllowsReadOnlyPreflight("discovery_only")).toBe(false);
    expect(proxyAllowsReadOnlyPreflight("captcha-only")).toBe(false);
    expect(proxyAllowsReadOnlyPreflight("billing")).toBe(false);
  });

  it("builds Playwright proxy configuration without embedding credentials in the server URL", () => {
    expect(toBrowserProxyConfiguration({
      protocol: "https",
      host: "proxy.example",
      port: 8443,
      username: "operator",
      password: "secret"
    })).toEqual({
      server: "https://proxy.example:8443",
      username: "operator",
      password: "secret"
    });
    expect(toBrowserProxyConfiguration({ protocol: "ftp", host: "proxy.example", port: 21 })).toBeNull();
    expect(toBrowserProxyConfiguration({ protocol: "http", host: "user@proxy.example", port: 8080 })).toBeNull();
  });

  it("accepts only runtime string credentials", () => {
    expect(normalizeReadOnlyProxySecret({ username: "user", password: "secret" })).toEqual({ username: "user", password: "secret" });
    expect(normalizeReadOnlyProxySecret({ username: 123, password: { value: "secret" } })).toBeNull();
    expect(normalizeReadOnlyProxySecret(null)).toBeNull();
  });

  it("rejects malformed and private proxy endpoints before browser launch", async () => {
    await expect(assertPublicReadOnlyProxyEndpoint("127.0.0.1")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("169.254.169.254")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("::ffff:7f00:1")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("0::ffff:7f00:1")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("0:0:0:0::ffff:7f00:1")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("0:0:0:0:0:ffff:7f00:1")).rejects.toThrow("public addresses");
    await expect(assertPublicReadOnlyProxyEndpoint("user@proxy.example")).rejects.toThrow("hostname is invalid");
    await expect(assertPublicReadOnlyProxyEndpoint("8.8.8.8")).resolves.toBeUndefined();
    await expect(assertPublicReadOnlyProxyEndpoint("::ffff:808:808")).resolves.toBeUndefined();
  });

  it("uses proxies only for transient access failures and never for CAPTCHA", () => {
    expect(shouldTryReadOnlyProxyFallback(probe({ status: "cooldown", reason: "Bot challenge detected" }))).toBe(true);
    expect(shouldTryReadOnlyProxyFallback(probe({ httpStatus: 403, reason: "HTTP 403" }))).toBe(true);
    expect(shouldTryReadOnlyProxyFallback(probe({ reason: "Browser intake page timeout" }))).toBe(false);
    expect(shouldTryReadOnlyProxyFallback(probe({ signals: ["captcha"], reason: "CAPTCHA deferred" }))).toBe(false);
    expect(shouldTryReadOnlyProxyFallback(probe())).toBe(false);
  });

  it("selects a stable pool member and promotes only a better fallback result", () => {
    expect(selectReadOnlyPreflightProxyIndex("candidate-1", 3)).toBe(selectReadOnlyPreflightProxyIndex("candidate-1", 3));
    expect(selectReadOnlyPreflightProxyIndex("candidate-1", 3, 1)).not.toBe(selectReadOnlyPreflightProxyIndex("candidate-1", 3, 0));
    expect(selectReadOnlyPreflightProxyIndex("candidate-1", 0)).toBe(-1);
    expect(isBetterReadOnlyPreflight(probe({ status: "individual_scenario_required", score: 25 }), probe({ status: "cooldown", score: 5 }))).toBe(true);
    expect(isBetterReadOnlyPreflight(probe({ status: "terminal_blocked", score: 0 }), probe({ status: "cooldown", score: 5 }))).toBe(false);
  });

  it("plans no more than two deterministic proxy requests across distinct pool members", () => {
    const planned = planReadOnlyPreflightProxyAttempts(
      "candidate-1",
      4,
      99,
      ["https://site.example/", "https://site.example/register", "https://site.example/register"]
    );
    expect(planned).toHaveLength(2);
    expect(new Set(planned.map((entry) => entry.proxyIndex)).size).toBe(2);
    expect(planned.map((entry) => entry.entryUrl)).toEqual([
      "https://site.example/",
      "https://site.example/register"
    ]);
    expect(planReadOnlyPreflightProxyAttempts("candidate-1", 0, 2, ["https://site.example/"])).toEqual([]);
    expect(planReadOnlyPreflightProxyAttempts("candidate-1", 2, 2, [])).toEqual([]);
  });

  it("reduces proxy failures to bounded non-secret categories", () => {
    expect(classifyReadOnlyProxyFailure(new Error("407 proxy auth failed for password=hunter2"))).toBe("proxy_auth_failed");
    expect(classifyReadOnlyProxyFailure(new Error("request timed out"))).toBe("proxy_timeout");
    expect(classifyReadOnlyProxyFailure(new Error("socket tunnel disconnected"))).toBe("proxy_connection_failed");
    expect(classifyReadOnlyProxyFailure(new Error("unexpected hunter2"))).toBe("proxy_request_failed");
  });
});
