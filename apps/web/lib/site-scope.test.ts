import { describe, expect, it } from "vitest";
import { matchesSiteScope } from "./site-scope";

describe("site scope filter", () => {
  const external = { isInternalHarness: false };
  const harness = { isInternalHarness: true };

  it("shows only real external sites by default", () => {
    expect(matchesSiteScope(external, "external")).toBe(true);
    expect(matchesSiteScope(harness, "external")).toBe(false);
  });

  it("can explicitly show harness or all sites", () => {
    expect(matchesSiteScope(external, "internal")).toBe(false);
    expect(matchesSiteScope(harness, "internal")).toBe(true);
    expect(matchesSiteScope(external, "all")).toBe(true);
    expect(matchesSiteScope(harness, "all")).toBe(true);
  });
});
