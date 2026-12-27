import { describe, expect, it, vi } from "vitest";
import { runWithTimeout } from "./job-timeout";

describe("runWithTimeout", () => {
  it("waits for the configured hard-timeout grace before failing", async () => {
    vi.useFakeTimers();
    const run = runWithTimeout(() => new Promise<string>(() => undefined), 1, { graceMs: 500 });

    await vi.advanceTimersByTimeAsync(1_499);
    await expect(Promise.race([run, Promise.resolve("still-running")])).resolves.toBe("still-running");

    await vi.advanceTimersByTimeAsync(1);
    await expect(run).rejects.toMatchObject({
      stage: "timeout",
      errorType: "timeout",
      retryable: true
    });
    vi.useRealTimers();
  });

  it("aborts the active scenario so its browser context can be released", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const run = runWithTimeout(
      (signal) =>
        new Promise<string>((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          });
        }),
      1,
      { graceMs: 0 }
    );
    const rejection = expect(run).rejects.toMatchObject({ stage: "timeout", errorType: "timeout" });

    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(aborted).toBe(true);
    vi.useRealTimers();
  });
});
