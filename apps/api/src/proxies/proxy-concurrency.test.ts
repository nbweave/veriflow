import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "./proxies.service";

describe("proxy check concurrency", () => {
  it("keeps the configured bound and preserves result order", async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 4, 3, 2, 1], 2, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, value));
      active -= 1;
      return value * 2;
    });

    expect(peak).toBe(2);
    expect(results).toEqual([10, 8, 6, 4, 2]);
  });
});
