import { describe, expect, it } from "vitest";
import {
  PLACEMENT_PROXY_AVAILABILITY_WHERE,
  SCAN_FALLBACK_PROXY_AVAILABILITY_WHERE,
  isPlacementProxyAllowedUse,
  isPlacementProxyPoolEligible,
  isScanFallbackProxyAllowedUse
} from "./proxy-pool-eligibility";

describe("proxy pool placement eligibility", () => {
  it("requires the endpoint and its pool to be active and placement scoped", () => {
    expect(PLACEMENT_PROXY_AVAILABILITY_WHERE.status).toBe("active");
    expect(PLACEMENT_PROXY_AVAILABILITY_WHERE.pool.is.status).toBe("active");
    expect(PLACEMENT_PROXY_AVAILABILITY_WHERE.OR).toContainEqual({
      allowedUse: { contains: ";production_placement " }
    });
    expect(PLACEMENT_PROXY_AVAILABILITY_WHERE.pool.is.OR).toEqual(PLACEMENT_PROXY_AVAILABILITY_WHERE.OR);
  });

  it("keeps paid scan fallback separate from ordinary placement eligibility", () => {
    expect(SCAN_FALLBACK_PROXY_AVAILABILITY_WHERE.status).toBe("active");
    expect(isScanFallbackProxyAllowedUse("placement")).toBe(false);
    expect(isScanFallbackProxyAllowedUse("placement,scan_fallback")).toBe(true);
    expect(isScanFallbackProxyAllowedUse("all")).toBe(true);
  });

  it.each(["placement", "production_placement", "all"])("accepts active %s pools", (allowedUse) => {
    expect(isPlacementProxyPoolEligible({ status: "active", allowedUse })).toBe(true);
    expect(isPlacementProxyAllowedUse(allowedUse)).toBe(true);
  });

  it("accepts a legacy token list without rewriting its other scopes", () => {
    expect(isPlacementProxyAllowedUse("automation,preflight,placement")).toBe(true);
    expect(isPlacementProxyAllowedUse("preflight; production_placement")).toBe(true);
    expect(isPlacementProxyAllowedUse("not_placement")).toBe(false);
  });

  it("rejects orphan, disabled and wrong-purpose pools", () => {
    expect(isPlacementProxyPoolEligible(null)).toBe(false);
    expect(isPlacementProxyPoolEligible({ status: "disabled", allowedUse: "placement" })).toBe(false);
    expect(isPlacementProxyPoolEligible({ status: "active", allowedUse: "preflight" })).toBe(false);
    expect(isPlacementProxyAllowedUse("site_intake")).toBe(false);
  });
});
