import { describe, expect, it, vi } from "vitest";
import { closeBrowserWithDeadline, closeResourceWithDeadline } from "./sprint500-browser-close";

describe("Sprint 500 browser close guard", () => {
  it("returns when a generic close operation hangs", async () => {
    const onTimeout = vi.fn();
    const result = await closeResourceWithDeadline({
      close: () => new Promise(() => undefined)
    }, {
      label: "hanging resource",
      timeoutMs: 1,
      onTimeout
    });

    expect(result.timedOut).toBe(true);
    expect(onTimeout).toHaveBeenCalledWith("hanging resource close timed out after 100ms");
  });

  it("kills the browser process when browser.close hangs", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const processRef = { killed: false, kill };
    const closePromise = closeBrowserWithDeadline({
      close: () => new Promise(() => undefined),
      process: () => processRef as never
    }, {
      label: "hanging browser",
      timeoutMs: 100
    });

    await vi.advanceTimersByTimeAsync(100);
    const result = await closePromise;
    expect(result.timedOut).toBe(true);
    expect(kill).toHaveBeenCalledWith("SIGTERM");

    processRef.killed = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    vi.useRealTimers();
  });
});
