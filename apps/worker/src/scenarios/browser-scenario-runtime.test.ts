import type { Browser, BrowserContext, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { BrowserPool, type BrowserContextLease } from "../browser-pool";
import {
  browserContextOptionsForSpecialJob,
  shouldArmDiagnosticTrace,
  withPooledBrowserContext
} from "./browser-scenario-runtime";

// The lease policy resolves hostnames with node:dns/promises; here the only answer is synthetic and nothing is looked up.
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (hostname: string) => {
    if (hostname === "crowd-fixture.test") return [{ address: "10.20.30.40", family: 4 }];
    throw Object.assign(new Error("synthetic resolver: no answer"), { code: "ENOTFOUND" });
  })
}));

describe("special browser scenario runtime", () => {
  it("uses the shared pool, configures the isolated context and releases the lease", async () => {
    const fixture = runtimeFixture();

    const result = await withPooledBrowserContext(
      { browserPool: fixture.pool, deadlineAt: Date.now() + 20_000 },
      { proxy: { server: "http://proxy.example:8080" } },
      async (context, controls) => {
        const page = { on: vi.fn() } as unknown as Page;
        controls.trackPage(page);
        expect(controls.remainingMs(5_000)).toBeGreaterThan(0);
        return context === fixture.context ? "ok" : "wrong-context";
      }
    );

    expect(result).toBe("ok");
    expect(fixture.acquireContext).toHaveBeenCalledWith(
      { proxy: { server: "http://proxy.example:8080" } },
      expect.any(Number)
    );
    expect(fixture.context.setDefaultTimeout).toHaveBeenCalledOnce();
    expect(fixture.context.setDefaultNavigationTimeout).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalled();
  });

  it("closes the active pooled context when the worker aborts", async () => {
    const fixture = runtimeFixture();
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = withPooledBrowserContext(
      { browserPool: fixture.pool, abortSignal: controller.signal, deadlineAt: Date.now() + 20_000 },
      {},
      async (_context, controls) => {
        started();
        return new Promise<never>((_, reject) => {
          controls.signal.addEventListener("abort", () => reject(controls.signal.reason), { once: true });
        });
      }
    );

    await running;
    const reason = new Error("worker timeout");
    controller.abort(reason);

    await expect(run).rejects.toBe(reason);
    expect(fixture.release).toHaveBeenCalledWith(reason);
  });

  it("observes a renewed dynamic deadline without replacing the browser context", async () => {
    const fixture = runtimeFixture();
    let deadlineAt = Date.now() + 40;

    const result = await withPooledBrowserContext(
      { browserPool: fixture.pool, deadlineAt: () => deadlineAt },
      {},
      async (_context, controls) => {
        deadlineAt = Date.now() + 200;
        await new Promise((resolve) => setTimeout(resolve, 60));
        controls.throwIfAborted();
        return "renewed";
      },
    );

    expect(result).toBe("renewed");
    expect(fixture.acquireContext).toHaveBeenCalledOnce();
  });

  it("hands the scenario its lease's request policy", async () => {
    const requestPolicy = vi.fn(async (url: string) => url.includes("forbidden") ? "browser_request_ip_not_public" : null);
    const fixture = runtimeFixture({ requestPolicy });

    const answers = await withPooledBrowserContext(
      { browserPool: fixture.pool, deadlineAt: Date.now() + 20_000 },
      {},
      async (_context, controls) => {
        expect(typeof controls.requestPolicy).toBe("function");
        return [await controls.requestPolicy!("https://site.example/allowed"), await controls.requestPolicy!("https://site.example/forbidden")];
      }
    );

    expect(answers).toEqual([null, "browser_request_ip_not_public"]);
    expect(requestPolicy.mock.calls).toEqual([["https://site.example/allowed"], ["https://site.example/forbidden"]]);
  });

  it("leaves the request policy absent for a lease without one, so a guard that needs it refuses", async () => {
    const fixture = runtimeFixture();

    const present = await withPooledBrowserContext(
      { browserPool: fixture.pool, deadlineAt: Date.now() + 20_000 },
      {},
      async (_context, controls) => "requestPolicy" in controls || controls.requestPolicy !== undefined
    );

    expect(present).toBe(false);
  });

  it("carries the real BrowserPool lease policy through, with the lease's own controlled host", async () => {
    const contexts: BrowserContext[] = [];
    const browser = {
      newContext: vi.fn(async () => {
        let closed = false;
        const context = {
          route: vi.fn(async () => undefined),
          setDefaultTimeout: vi.fn(),
          setDefaultNavigationTimeout: vi.fn(),
          close: vi.fn(async () => { closed = true; }),
          isClosed: vi.fn(() => closed)
        } as unknown as BrowserContext;
        contexts.push(context);
        return context;
      }),
      close: vi.fn(async () => undefined),
      isConnected: vi.fn(() => true),
      on: vi.fn()
    } as unknown as Browser;
    const pool = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["crowd-fixture.test"] },
      {
        launchBrowser: vi.fn(async () => browser),
        startEgressProxy: vi.fn(async () => ({ server: "http://127.0.0.1:32123", close: vi.fn(async () => undefined) }))
      }
    );
    const runtime = { browserPool: pool, deadlineAt: Date.now() + 20_000 };
    const probe = async (_context: BrowserContext, controls: { requestPolicy?: (url: string) => Promise<string | null> }) => [
      await controls.requestPolicy!("https://127.0.0.1/"),
      await controls.requestPolicy!("https://93.184.216.34/"),
      await controls.requestPolicy!("https://localhost/"),
      await controls.requestPolicy!("https://crowd-fixture.test/"),
      await controls.requestPolicy!("https://crowd-fixture.test:8443/")
    ];

    expect(await withPooledBrowserContext(runtime, {}, probe)).toEqual([
      "browser_request_ip_not_public", null, "browser_request_host_not_public", "browser_request_ip_not_public", "browser_request_ip_not_public"
    ]);
    expect(await withPooledBrowserContext(runtime, {}, probe, { controlledPrivateHost: "crowd-fixture.test" })).toEqual([
      "browser_request_ip_not_public", null, "browser_request_host_not_public", null, "browser_request_ip_not_public"
    ]);
    expect(contexts).toHaveLength(2);
    await pool.close(0);
  });

  it("builds proxy context options and arms traces only for diagnostics", () => {
    expect(
      browserContextOptionsForSpecialJob(
        {
          proxy: { protocol: "http", host: "proxy.example", port: 8080, username: "user", password: "secret" }
        } as never,
        { viewport: { width: 1440, height: 1000 } }
      )
    ).toEqual({
      proxy: { server: "http://proxy.example:8080", username: "user", password: "secret" },
      viewport: { width: 1440, height: 1000 }
    });
    expect(shouldArmDiagnosticTrace({ attempt: 1, purpose: "production_placement" })).toBe(false);
    expect(shouldArmDiagnosticTrace({ attempt: 2, purpose: "production_placement" })).toBe(true);
    expect(shouldArmDiagnosticTrace({ attempt: 1, purpose: "cms_publication_canary" })).toBe(true);
  });
});

function runtimeFixture(options: { requestPolicy?: (url: string) => Promise<string | null> } = {}) {
  const context = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn()
  } as unknown as BrowserContext & {
    setDefaultTimeout: ReturnType<typeof vi.fn>;
    setDefaultNavigationTimeout: ReturnType<typeof vi.fn>;
  };
  const release = vi.fn(async () => undefined);
  const lease: BrowserContextLease = {
    context,
    browserId: 1,
    ...(options.requestPolicy ? { requestPolicy: options.requestPolicy } : {}),
    markBrowserError: vi.fn(),
    release
  };
  const acquireContext = vi.fn(async () => lease);
  const pool = { acquireContext } as unknown as BrowserPool;
  return { context, release, acquireContext, pool };
}
