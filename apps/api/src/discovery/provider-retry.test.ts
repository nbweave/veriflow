import { describe, expect, it, vi } from "vitest";
import { fetchRetryable, retryDelayMilliseconds } from "./discovery.service";

describe("Discovery provider request retry", () => {
  it("retries 429/5xx with Retry-After and returns the first successful response", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(new Response("error", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn(async () => undefined);

    const response = await fetchRetryable({ request, sleep });

    expect(response.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 1_000);
    expect(sleep).toHaveBeenNthCalledWith(2, 500);
  });

  it("does not retry deterministic 4xx and caps provider delay", async () => {
    const request = vi.fn().mockResolvedValue(new Response("bad", { status: 400 }));
    const sleep = vi.fn(async () => undefined);

    expect((await fetchRetryable({ request, sleep })).status).toBe(400);
    expect(request).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(retryDelayMilliseconds("60", 1)).toBe(10_000);
  });

  it("cancels retry backoff without starting another provider request", async () => {
    const controller = new AbortController();
    const request = vi.fn().mockResolvedValue(new Response("busy", { status: 503 }));
    const sleep = vi.fn(() => new Promise<void>(() => undefined));
    const pending = fetchRetryable({ request, sleep, signal: controller.signal });

    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "discovery_run_cancelled" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not confuse a provider timeout AbortError with run cancellation", async () => {
    const timeout = new Error("This operation was aborted");
    timeout.name = "AbortError";
    const request = vi.fn()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const sleep = vi.fn(async () => undefined);

    await expect(fetchRetryable({ request, sleep })).resolves.toMatchObject({ status: 200 });

    expect(request).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});
