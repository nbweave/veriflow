import type { Browser } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { PublicLinkBrowserPool, normalizePublicLinkBrowserPoolOptions } from "./public-link-browser-pool";

describe("PublicLinkBrowserPool", () => {
  it("reuses a connected browser and closes it during shutdown", async () => {
    const browser = fakeBrowser();
    const launchBrowser = vi.fn(async () => browser);
    const pool = new PublicLinkBrowserPool({}, { launchBrowser });

    await expect(pool.withBrowser(async (leased) => leased === browser)).resolves.toBe(true);
    await expect(pool.withBrowser(async (leased) => leased === browser)).resolves.toBe(true);

    expect(launchBrowser).toHaveBeenCalledOnce();
    expect(pool.snapshot()).toMatchObject({ connected: true, activeVerifications: 0, completedOnCurrentBrowser: 2 });
    await pool.close();
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it("bounds concurrent verifications until a lease is released", async () => {
    const browser = fakeBrowser();
    const pool = new PublicLinkBrowserPool(
      { maxConcurrentVerifications: 1, acquireTimeoutMs: 1_000 },
      { launchBrowser: async () => browser }
    );
    let releaseFirst!: () => void;
    let firstStarted = false;
    const first = pool.withBrowser(() => new Promise<void>((resolve) => {
      firstStarted = true;
      releaseFirst = resolve;
    }));
    await vi.waitFor(() => expect(firstStarted).toBe(true));

    const secondOperation = vi.fn(async () => undefined);
    const second = pool.withBrowser(secondOperation);
    await vi.waitFor(() => expect(pool.snapshot().waitingVerifications).toBe(1));
    expect(secondOperation).not.toHaveBeenCalled();

    releaseFirst();
    await Promise.all([first, second]);
    expect(secondOperation).toHaveBeenCalledOnce();
    await pool.close();
  });

  it("recycles only after the configured number of completed verifications", async () => {
    const firstBrowser = fakeBrowser();
    const secondBrowser = fakeBrowser();
    const launchBrowser = vi.fn()
      .mockResolvedValueOnce(firstBrowser)
      .mockResolvedValueOnce(secondBrowser);
    const pool = new PublicLinkBrowserPool({ recycleAfterVerifications: 2 }, { launchBrowser });

    await pool.withBrowser(async () => undefined);
    expect(firstBrowser.close).not.toHaveBeenCalled();
    await pool.withBrowser(async () => undefined);
    await vi.waitFor(() => expect(firstBrowser.close).toHaveBeenCalledOnce());
    await pool.withBrowser(async (browser) => expect(browser).toBe(secondBrowser));

    expect(launchBrowser).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("normalizes invalid limits to safe defaults", () => {
    expect(normalizePublicLinkBrowserPoolOptions({
      maxConcurrentVerifications: 0,
      recycleAfterVerifications: -1,
      acquireTimeoutMs: Number.NaN
    })).toEqual({
      maxConcurrentVerifications: 10,
      recycleAfterVerifications: 250,
      acquireTimeoutMs: 60_000
    });
  });
});

function fakeBrowser() {
  const browser = {
    isConnected: vi.fn(() => true),
    on: vi.fn(),
    close: vi.fn(async () => undefined)
  };
  return browser as unknown as Browser & typeof browser;
}
