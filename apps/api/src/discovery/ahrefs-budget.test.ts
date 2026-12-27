import { describe, expect, it } from "vitest";
import { resolveAhrefsBudget } from "./discovery.service";

describe("Ahrefs per-run budget", () => {
  it("requires an explicit positive budget", () => {
    expect(() => resolveAhrefsBudget(undefined, 0)).toThrow("explicit Ahrefs budget");
    expect(resolveAhrefsBudget(undefined, 10)).toBe(10);
    expect(resolveAhrefsBudget(5, 10)).toBe(5);
    expect(resolveAhrefsBudget(25, 0)).toBe(25);
  });

  it("does not allow a manual request to exceed the run budget", () => {
    expect(() => resolveAhrefsBudget(11, 10)).toThrow("exceeds the run budget");
    expect(() => resolveAhrefsBudget(101, 500)).toThrow("1 to 100");
  });
});
