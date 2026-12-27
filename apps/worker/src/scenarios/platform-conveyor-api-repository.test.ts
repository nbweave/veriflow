import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformConveyorApiRepository } from "./platform-conveyor-api-repository";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PlatformConveyorApiRepository", () => {
  it("bounds the serialized coordinator API request", async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    const fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ state: "COMPLETED" }),
    }));
    vi.stubGlobal("fetch", fetch);
    const repository = new PlatformConveyorApiRepository({
      apiBaseUrl: "http://api.test/api",
      callbackToken: "worker-token",
    });

    await expect(repository.processNext("conveyor-1", "attempt-1")).resolves.toEqual({ state: "COMPLETED" });
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(fetch).toHaveBeenCalledWith(
      "http://api.test/api/worker/placement-conveyors/conveyor-1/process-next",
      expect.objectContaining({ method: "POST", signal, body: JSON.stringify({ attemptId: "attempt-1" }) }),
    );
  });
});
