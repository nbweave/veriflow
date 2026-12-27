import type { Browser, BrowserContext, BrowserContextOptions, LaunchOptions, Route } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { BrowserPool, isBrowserInfrastructureError, normalizeBrowserPoolOptions, type BrowserContextLease } from "./browser-pool";

// The network policy resolves hostnames with node:dns/promises. Here every answer is synthetic: nothing is looked up.
const dns = vi.hoisted(() => ({ answers: new Map<string, Array<{ address: string; family: number }>>() }));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (hostname: string) => {
    const answer = dns.answers.get(hostname);
    if (!answer) throw Object.assign(new Error("synthetic resolver: no answer"), { code: "ENOTFOUND" });
    return answer;
  }),
}));

describe("BrowserPool", () => {
  it("creates a new isolated context per lease and enforces per-browser capacity", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1, acquireTimeoutMs: 1_000 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const first = await pool.acquireContext({ proxy: { server: "http://proxy.example:8080" }, acceptDownloads: true });
    let secondResolved = false;
    const secondPromise = pool.acquireContext().then((lease) => {
      secondResolved = true;
      return lease;
    });

    await Promise.resolve();
    expect(secondResolved).toBe(false);
    expect(factory.browsers[0].newContext).toHaveBeenCalledTimes(1);
    expect(factory.launch).toHaveBeenCalledWith(expect.objectContaining({
      chromiumSandbox: true,
      args: expect.arrayContaining(["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
    }));
    expect(factory.startEgressProxy).toHaveBeenNthCalledWith(1, { server: "http://proxy.example:8080" });
    await first.release();
    const second = await secondPromise;

    expect(second.context).not.toBe(first.context);
    expect(factory.browsers[0].newContext).toHaveBeenNthCalledWith(1, expect.objectContaining({
      acceptDownloads: false,
      serviceWorkers: "block",
      proxy: expect.objectContaining({ server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/), bypass: "" })
    }));
    expect(factory.browsers[0].newContext).toHaveBeenNthCalledWith(2, expect.objectContaining({
      serviceWorkers: "block",
      proxy: expect.objectContaining({ server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/), bypass: "" })
    }));
    await second.release();
    await pool.close(0);
  });

  it("intersects each controlled fixture request with the worker-level allowlist", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["crowd-fixture.test"] },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );

    const lease = await pool.acquireContext(
      { ignoreHTTPSErrors: true },
      1_000,
      { controlledPrivateHost: "crowd-fixture.test" }
    );
    expect(factory.startEgressProxy).toHaveBeenCalledWith(
      undefined,
      undefined,
      new Set(["crowd-fixture.test"])
    );
    await lease.release();
    await expect(pool.acquireContext({}, 1_000, { controlledPrivateHost: "other-fixture.test" }))
      .rejects.toThrow(/not allowlisted/);
    await expect(pool.acquireContext(
      { proxy: { server: "http://public-proxy.example:8080" } },
      1_000,
      { controlledPrivateHost: "crowd-fixture.test" }
    )).rejects.toThrow(/cannot be used through an upstream proxy/);
    await pool.close(0);
  });

  it("keeps SOCKS broker ownership behind the pinned local egress wrapper", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const upstream = { server: "socks5://public-proxy.example:1080", username: "broker-user", password: "broker-pass" };

    const lease = await pool.acquireContext({ proxy: upstream });

    expect(factory.startEgressProxy).toHaveBeenCalledWith(upstream);
    expect(factory.browsers[0].newContext).toHaveBeenCalledWith(expect.objectContaining({
      proxy: { server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u), bypass: "" }
    }));
    await lease.release();
    await pool.close(0);
  });

  it("recycles a browser after the configured context count", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1, recycleAfterContexts: 2 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );

    await (await pool.acquireContext()).release();
    await (await pool.acquireContext()).release();
    const third = await pool.acquireContext();

    expect(factory.browsers).toHaveLength(2);
    expect(factory.browsers[0].close).toHaveBeenCalledTimes(1);
    expect(third.browserId).not.toBe(1);
    await third.release();
    await pool.close(0);
  });

  it("makes concurrent release calls idempotent", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool({ maxBrowsers: 1, maxContextsPerBrowser: 1 }, { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy });
    const lease = await pool.acquireContext();

    await Promise.all([lease.release(), lease.release(), lease.release()]);

    expect((factory.browsers[0].contexts[0].close as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect(pool.snapshot().activeContexts).toBe(0);
    await pool.close(0);
  });

  it("bounds hung isolation cleanup and keeps an unclosed browser quarantined in capacity", async () => {
    const factory = fakeBrowserFactory();
    const proxyClose = vi.fn(() => new Promise<undefined>(() => undefined));
    factory.startEgressProxy.mockResolvedValueOnce({
      server: "http://127.0.0.1:32123",
      close: proxyClose
    });
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1, releaseTimeoutMs: 5 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const lease = await pool.acquireContext();
    const contextClose = factory.browsers[0].contexts[0].close as ReturnType<typeof vi.fn>;
    contextClose.mockImplementationOnce(() => new Promise<void>(() => undefined));
    factory.browsers[0].close.mockImplementationOnce(() => new Promise<void>(() => undefined));

    await Promise.all([lease.release(), lease.release()]);

    expect(contextClose).toHaveBeenCalledTimes(1);
    expect(proxyClose).toHaveBeenCalledTimes(1);
    expect(pool.snapshot()).toMatchObject({
      browsers: 1,
      activeContexts: 0,
      slots: [expect.objectContaining({ retiring: true, closing: true })]
    });
    await expect(pool.acquireContext({}, 5)).rejects.toThrow(/timed out/i);
    expect(factory.launch).toHaveBeenCalledTimes(1);
    await pool.close(0);
  });

  it("bounds a hung browser close during shutdown", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, releaseTimeoutMs: 5 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const lease = await pool.acquireContext();
    await lease.release();
    factory.browsers[0].close.mockImplementationOnce(() => new Promise<void>(() => undefined));

    await pool.close(0);

    expect(pool.snapshot()).toMatchObject({ closing: true, browsers: 0, activeContexts: 0 });
  });

  it("does not close or penalize an already closed Playwright context twice", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1, recycleAfterBrowserErrors: 1 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const lease = await pool.acquireContext();

    await lease.context.close({ reason: "job timeout already closed the context" });
    await lease.release();

    expect(factory.browsers[0].contexts[0].close).toHaveBeenCalledTimes(1);
    expect(pool.snapshot().slots[0]).toMatchObject({ browserErrors: 0, retiring: false });
    const next = await pool.acquireContext();
    expect(next.browserId).toBe(lease.browserId);
    await next.release();
    await pool.close(0);
  });

  it("recycles on browser infrastructure errors but not site-level errors", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, maxContextsPerBrowser: 1, recycleAfterBrowserErrors: 1 },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );

    const siteFailure = await pool.acquireContext();
    await siteFailure.release(new Error("selector was not found"));
    const sameBrowser = await pool.acquireContext();
    expect(sameBrowser.browserId).toBe(siteFailure.browserId);
    await sameBrowser.release(new Error("Target page, context or browser has been closed"));

    const replacement = await pool.acquireContext();
    expect(replacement.browserId).not.toBe(sameBrowser.browserId);
    expect(factory.browsers).toHaveLength(2);
    await replacement.release();
    await pool.close(0);
  });

  it("replaces a disconnected browser without waiting on its dead contexts", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool({ maxBrowsers: 1, maxContextsPerBrowser: 2 }, { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy });
    const deadLease = await pool.acquireContext();
    factory.browsers[0].disconnect();

    const replacementLease = await pool.acquireContext();

    expect(factory.browsers).toHaveLength(2);
    expect(replacementLease.browserId).not.toBe(deadLease.browserId);
    await Promise.all([deadLease.release(), replacementLease.release()]);
    await pool.close(0);
  });

  it("stops accepting leases and drains active contexts during graceful shutdown", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool({ maxBrowsers: 1, maxContextsPerBrowser: 1 }, { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy });
    const lease = await pool.acquireContext();
    const closing = pool.close(1_000);

    await expect(pool.acquireContext()).rejects.toThrow(/shutting down/);
    expect(factory.browsers[0].close).not.toHaveBeenCalled();
    await lease.release();
    await closing;

    expect(factory.browsers[0].close).toHaveBeenCalledTimes(1);
    expect(pool.snapshot()).toMatchObject({ closing: true, browsers: 0, activeContexts: 0 });
  });

  it("normalizes production bounds and recognizes only browser-level failures", () => {
    expect(normalizeBrowserPoolOptions({ maxBrowsers: 0, shutdownGraceMs: -1 })).toMatchObject({
      maxBrowsers: 2,
      maxContextsPerBrowser: 10,
      recycleAfterContexts: 100,
      recycleAfterBrowserErrors: 3,
      releaseTimeoutMs: 5_000,
      shutdownGraceMs: 900_000
    });
    expect(isBrowserInfrastructureError(new Error("Protocol error: browser disconnected"))).toBe(true);
    expect(isBrowserInfrastructureError(new Error("registration form was not found"))).toBe(false);
  });

  it("adds --use-system-ca and the IPv4 pin only when the canonical fixture is configured", async () => {
    const without = fakeBrowserFactory();
    const plain = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["fixture.example.test"] },
      { launchBrowser: without.launch, startEgressProxy: without.startEgressProxy }
    );
    const plainLease = await plain.acquireContext({}, 1_000, { controlledPrivateHost: "fixture.example.test" });
    expect(without.launch).toHaveBeenCalledWith(expect.objectContaining({
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
    }));
    expect(without.startEgressProxy).toHaveBeenCalledWith(undefined, undefined, new Set(["fixture.example.test"]));
    await plainLease.release();
    await plain.close(0);

    const withFixture = fakeBrowserFactory();
    const pin = { origin: "https://fixture.example.test", hostname: "fixture.example.test", ipv4: "172.30.209.10" };
    const pool = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["fixture.example.test"], canonicalControlledFixture: pin },
      { launchBrowser: withFixture.launch, startEgressProxy: withFixture.startEgressProxy }
    );
    const lease = await pool.acquireContext({}, 1_000, { controlledPrivateHost: "fixture.example.test" });
    expect(withFixture.launch).toHaveBeenCalledWith(expect.objectContaining({
      args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--use-system-ca"]
    }));
    expect(withFixture.startEgressProxy).toHaveBeenCalledWith(undefined, undefined, new Set(["fixture.example.test"]), pin);
    await lease.release();
    await pool.close(0);
  });
});

describe("BrowserPool lease request policy", () => {
  dns.answers.set("public-site.example", [{ address: "93.184.216.34", family: 4 }]);
  dns.answers.set("mixed-site.example", [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]);
  dns.answers.set("crowd-fixture.test", [{ address: "10.20.30.40", family: 4 }]);
  dns.answers.set("fixture.example.test", [{ address: "172.30.209.10", family: 4 }]);
  dns.answers.set("other-fixture.example.test", [{ address: "172.30.209.11", family: 4 }]);

  const urls = [
    "https://public-site.example/verify?token=synthetic",
    "http://public-site.example/",
    "https://93.184.216.34/",
    "https://mixed-site.example/",
    "https://unresolved-site.example/",
    "https://127.0.0.1/",
    "https://127.0.0.1:8443/",
    "https://localhost/",
    "https://app.localhost/",
    "https://[::1]/",
    "https://10.20.30.40/",
    "https://crowd-fixture.test/",
    "https://crowd-fixture.test:8443/",
    "http://crowd-fixture.test/",
    "https://fixture.example.test/",
    "https://fixture.example.test:8443/",
    "http://fixture.example.test/",
    "https://other-fixture.example.test/",
    "data:text/html,<p>x</p>",
    "not a url",
  ];

  /** The context route the pool installed on this lease's context, driven with a synthetic request. */
  async function contextRouteDecision(context: BrowserContext, url: string) {
    const route = vi.mocked(context.route).mock.calls[0]?.[1] as ((route: Route) => Promise<void>) | undefined;
    if (!route) throw new Error("no context route installed");
    let decision: "abort" | "continue" | null = null;
    await route({
      request: () => ({ url: () => url }),
      abort: async () => { decision = "abort"; },
      continue: async () => { decision = "continue"; },
    } as unknown as Route);
    return decision;
  }
  async function decisions(lease: BrowserContextLease) {
    expect(typeof lease.requestPolicy).toBe("function");
    const rows: Array<{ url: string; policy: string | null; route: "abort" | "continue" | null }> = [];
    for (const url of urls) rows.push({ url, policy: await lease.requestPolicy!(url), route: await contextRouteDecision(lease.context, url) });
    return rows;
  }
  const refused = (rows: Awaited<ReturnType<typeof decisions>>) => rows.filter((row) => row.policy !== null).map((row) => row.url);

  it("gives every lease a request policy exactly as strict as its context route", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool({ maxBrowsers: 1 }, { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy });
    const lease = await pool.acquireContext();
    const rows = await decisions(lease);
    // The policy refuses exactly what the context route aborts.
    for (const row of rows) expect([row.url, row.policy === null ? "continue" : "abort"]).toEqual([row.url, row.route]);
    expect(rows.filter((row) => row.policy === null).map((row) => row.url)).toEqual([
      "https://public-site.example/verify?token=synthetic",
      "http://public-site.example/",
      "https://93.184.216.34/",
      "data:text/html,<p>x</p>",
    ]);
    expect(Object.fromEntries(rows.map((row) => [row.url, row.policy]))).toMatchObject({
      "https://unresolved-site.example/": "browser_request_dns_unresolved",
      "https://127.0.0.1/": "browser_request_ip_not_public",
      "https://localhost/": "browser_request_host_not_public",
      "https://crowd-fixture.test/": "browser_request_ip_not_public",
      "not a url": "browser_request_url_invalid",
    });
    await lease.release();
    await pool.close(0);
  });

  it("admits a controlled fixture host only on the lease that asked for it, https on 443 only", async () => {
    const factory = fakeBrowserFactory();
    const pool = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["crowd-fixture.test"] },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const controlled = await pool.acquireContext({}, 1_000, { controlledPrivateHost: "crowd-fixture.test" });
    const plain = await pool.acquireContext();
    const controlledRows = await decisions(controlled);
    const plainRows = await decisions(plain);
    for (const row of [...controlledRows, ...plainRows]) expect([row.url, row.policy === null ? "continue" : "abort"]).toEqual([row.url, row.route]);
    expect(refused(plainRows)).toContain("https://crowd-fixture.test/");
    expect(refused(controlledRows)).not.toContain("https://crowd-fixture.test/");
    expect(refused(controlledRows)).toEqual(expect.arrayContaining([
      "https://crowd-fixture.test:8443/",
      "http://crowd-fixture.test/",
      "https://10.20.30.40/",
      "https://fixture.example.test/",
    ]));
    // Nothing else differs between the two leases.
    expect(refused(plainRows).filter((url) => url !== "https://crowd-fixture.test/")).toEqual(refused(controlledRows));
    await controlled.release();
    await plain.release();
    await pool.close(0);
  });

  it("carries the canonical fixture pin of the lease, and only the exact pinned answer passes", async () => {
    const factory = fakeBrowserFactory();
    const pin = { origin: "https://fixture.example.test", hostname: "fixture.example.test", ipv4: "172.30.209.10" };
    const pool = new BrowserPool(
      { maxBrowsers: 1, controlledPrivateHosts: ["fixture.example.test", "other-fixture.example.test"], canonicalControlledFixture: pin },
      { launchBrowser: factory.launch, startEgressProxy: factory.startEgressProxy }
    );
    const pinned = await pool.acquireContext({}, 1_000, { controlledPrivateHost: "fixture.example.test" });
    const rows = await decisions(pinned);
    for (const row of rows) expect([row.url, row.policy === null ? "continue" : "abort"]).toEqual([row.url, row.route]);
    expect(refused(rows)).not.toContain("https://fixture.example.test/");
    expect(refused(rows)).toEqual(expect.arrayContaining(["https://fixture.example.test:8443/", "http://fixture.example.test/", "https://other-fixture.example.test/"]));

    // The pin follows the resolver answer: any other answer for the pinned host is refused, as on the context route.
    dns.answers.set("fixture.example.test", [{ address: "172.30.209.99", family: 4 }]);
    try {
      expect(await pinned.requestPolicy!("https://fixture.example.test/")).toBe("browser_request_ip_not_public");
      expect(await contextRouteDecision(pinned.context, "https://fixture.example.test/")).toBe("abort");
    } finally {
      dns.answers.set("fixture.example.test", [{ address: "172.30.209.10", family: 4 }]);
    }

    // A lease for the other controlled host admits its own host, and neither the pin nor the pinned host.
    const other = await pool.acquireContext({}, 1_000, { controlledPrivateHost: "other-fixture.example.test" });
    const otherRows = await decisions(other);
    for (const row of otherRows) expect([row.url, row.policy === null ? "continue" : "abort"]).toEqual([row.url, row.route]);
    expect(refused(otherRows)).not.toContain("https://other-fixture.example.test/");
    expect(refused(otherRows)).toContain("https://fixture.example.test/");
    await pinned.release();
    await other.release();
    await pool.close(0);
  });
});

function fakeBrowserFactory() {
  const startEgressProxy = vi.fn(async () => ({
    server: "http://127.0.0.1:32123",
    close: vi.fn(async () => undefined)
  }));
  const browsers: Array<{
    browser: Browser;
    newContext: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    contexts: BrowserContext[];
    disconnect: () => void;
  }> = [];
  const launch = vi.fn(async (_options: LaunchOptions) => {
    const contexts: BrowserContext[] = [];
    const listeners = new Set<() => void>();
    let connected = true;
    const newContext = vi.fn(async (_options: BrowserContextOptions = {}) => {
      let closed = false;
      const context = {
        route: vi.fn(async () => undefined),
        close: vi.fn(async () => {
          closed = true;
        }),
        isClosed: vi.fn(() => closed)
      } as unknown as BrowserContext;
      contexts.push(context);
      return context;
    });
    const close = vi.fn(async () => {
      connected = false;
    });
    const browser = {
      newContext,
      close,
      isConnected: vi.fn(() => connected),
      on: vi.fn((event: string, listener: () => void) => {
        if (event === "disconnected") listeners.add(listener);
        return browser;
      })
    } as unknown as Browser;
    const disconnect = () => {
      connected = false;
      for (const listener of listeners) listener();
    };
    browsers.push({ browser, newContext, close, contexts, disconnect });
    return browser;
  });
  return { launch, browsers, startEgressProxy };
}
