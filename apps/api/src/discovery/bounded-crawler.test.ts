import { describe, expect, it, vi } from "vitest";
import { crawlDiscoverySeeds } from "./bounded-crawler";

describe("bounded Discovery crawler", () => {
  it("respects robots, depth, same-origin scope and page limits", async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url.endsWith("/robots.txt")) return response(url, "User-agent: *\nDisallow: /blocked");
      if (url.endsWith("/seed")) return response(url, '<a href="/allowed">a</a><a href="/blocked">b</a><a href="https://other.example/out">x</a><a href="http://127.0.0.1/private">p</a>');
      return response(url, '<a href="/depth-two">next</a>');
    });

    const result = await crawlDiscoverySeeds({
      seeds: ["https://example.com/seed"],
      maxDepth: 1,
      maxPagesPerDomain: 2,
      maxUrls: 10,
      delayMs: 0,
      timeoutMs: 5_000,
      respectRobots: true
    }, { fetchText });

    expect(result.urls).toEqual(["https://example.com/seed", "https://example.com/allowed"]);
    expect(fetchText).not.toHaveBeenCalledWith("https://example.com/blocked", expect.anything(), expect.anything());
    expect(fetchText).not.toHaveBeenCalledWith("https://other.example/out", expect.anything(), expect.anything());
    expect(result.fetchedPages).toBe(2);
  });

  it("stops before a new request when cancellation is observed", async () => {
    const fetchText = vi.fn(async (url: string) => response(url, '<a href="/next">next</a>'));
    let checks = 0;
    const result = await crawlDiscoverySeeds({
      seeds: ["https://example.com/seed"],
      maxDepth: 2,
      maxPagesPerDomain: 10,
      maxUrls: 10,
      delayMs: 0,
      timeoutMs: 5_000,
      respectRobots: false
    }, { fetchText, isCancelled: async () => ++checks >= 2 });

    expect(result.cancelled).toBe(true);
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("aborts a page request that is already in flight", async () => {
    const controller = new AbortController();
    const fetchText = vi.fn((_url: string, _timeoutMs: number, _maxBytes: number, signal?: AbortSignal) =>
      new Promise<never>((_, reject) => signal?.addEventListener("abort", () => {
        const error = new Error("discovery_run_cancelled");
        error.name = "AbortError";
        reject(error);
      }, { once: true }))
    );
    const pending = crawlDiscoverySeeds({
      seeds: ["https://example.com/seed"],
      maxDepth: 1,
      maxPagesPerDomain: 10,
      maxUrls: 10,
      delayMs: 0,
      timeoutMs: 30_000,
      respectRobots: false
    }, { fetchText, signal: controller.signal });

    await vi.waitFor(() => expect(fetchText).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).resolves.toMatchObject({ cancelled: true, fetchedPages: 0 });
  });
});

function response(url: string, body: string) {
  return { status: 200, headers: { "content-type": "text/html" }, body, url, redirects: 0 };
}
