import { describe, expect, it } from "vitest";
import {
  buildSprint500ProxyLeaseTargets,
  DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES,
  isSprint500RotatingProxyEndpoint,
  sprint500RotatingProxyMaxLeases
} from "./sprint500-proxy-reservation";

describe("Sprint500 proxy reservation helpers", () => {
  it("keeps ordinary proxy endpoints exclusive", () => {
    const proxy = { id: "proxy-1", type: "static" };

    expect(buildSprint500ProxyLeaseTargets({
      proxies: [proxy],
      activeLeaseCounts: new Map(),
      limit: 5
    })).toEqual([proxy]);

    expect(buildSprint500ProxyLeaseTargets({
      proxies: [proxy],
      activeLeaseCounts: new Map([["proxy-1", 1]]),
      limit: 5
    })).toEqual([]);
  });

  it("allows rotating gateway endpoints to provide several parallel slots", () => {
    const proxy = { id: "asocks", type: "rotating_gateway" };

    expect(isSprint500RotatingProxyEndpoint(proxy)).toBe(true);
    expect(buildSprint500ProxyLeaseTargets({
      proxies: [proxy],
      activeLeaseCounts: new Map(),
      limit: 4,
      rotatingProxyMaxLeases: 10
    })).toEqual([proxy, proxy, proxy, proxy]);
  });

  it("subtracts existing rotating gateway leases from available capacity", () => {
    const proxy = { id: "asocks", type: "rotating_gateway" };

    expect(buildSprint500ProxyLeaseTargets({
      proxies: [proxy],
      activeLeaseCounts: new Map([["asocks", 7]]),
      limit: 10,
      rotatingProxyMaxLeases: 10
    })).toHaveLength(3);
  });

  it("normalizes rotating gateway capacity from environment-like values", () => {
    expect(sprint500RotatingProxyMaxLeases("12")).toBe(12);
    expect(sprint500RotatingProxyMaxLeases("0")).toBe(DEFAULT_SPRINT500_ROTATING_PROXY_MAX_LEASES);
    expect(sprint500RotatingProxyMaxLeases("999")).toBe(50);
  });
});
