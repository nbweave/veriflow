import { describe, expect, it } from "vitest";
import { isReservedExampleTargetUrl } from "./site-candidate-target-url";

describe("site candidate target URL guard", () => {
  it("blocks reserved example placeholder target URLs", () => {
    expect(isReservedExampleTargetUrl("https://example.com/")).toBe(true);
    expect(isReservedExampleTargetUrl("https://www.example.org/path")).toBe(true);
    expect(isReservedExampleTargetUrl("http://example.net")).toBe(true);
  });

  it("allows owned non-placeholder target URLs", () => {
    expect(isReservedExampleTargetUrl("https://harness.example.test/")).toBe(false);
    expect(isReservedExampleTargetUrl("https://example.veriflow.local/")).toBe(false);
  });
});
