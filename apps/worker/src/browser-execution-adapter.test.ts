import { describe, expect, it, vi } from "vitest";
import type { BrowserExecutionCommand, BrowserExecutionReceipt } from "@veriflow/shared";
import type { BrowserPool } from "./browser-pool";
import { InMemoryBrowserExecutionAdapter, WorkerBrowserExecutionAdapter } from "./browser-execution-adapter";
import {
  BrowserExecutionPreflightError,
  browserExecutionPreflightDiagnosticCode,
  isPermanentBrowserExecutionPreflightError,
  ProductionBrowserExecutionPreflight,
  type BrowserExecutionPreflightTransport
} from "./browser-execution-preflight";
import { MAIN_FRAME_GUARD_FAILED, MAIN_FRAME_GUARD_MAX_REDIRECTS } from "./fulfillment-main-frame-guard";

function command(overrides: Partial<BrowserExecutionCommand> = {}): BrowserExecutionCommand {
  const requestedAt = new Date(Date.now() - 1_000);
  const deadlineAt = new Date(requestedAt.getTime() + 60_000);
  return {
    schemaVersion: "browser-execution-command/v1",
    executionRef: "exec-123",
    operation: "OBSERVE_SAME_ORIGIN",
    siteId: "site-1",
    runId: "run-1",
    intentId: "intent-1",
    policyVersion: "policy-v1",
    requestedAt: requestedAt.toISOString(),
    deadlineAt: deadlineAt.toISOString(),
    contextGeneration: 1,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "coordinator-1", leaseGeneration: 3 },
    target: { canonicalOrigin: "https://example.test", path: "/register" },
    ...overrides
  };
}

describe("WorkerBrowserExecutionAdapter", () => {
  it("executes through a pooled fresh context and returns canonical bounded StructuredPageState", async () => {
    const harness = browserHarness({ finalUrl: "https://example.test/register?utm_source=test&next=profile" });
    const adapter = new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight());

    const result = await adapter.execute(command());

    expect(result).toMatchObject({
      status: "SUCCEEDED",
      executionRef: "exec-123",
      httpStatus: 200,
      pageState: {
        schemaVersion: "structured-page-state/v1",
        observationId: "exec-123",
        site: {
          siteId: "site-1",
          canonicalHost: "example.test",
          location: { origin: "https://example.test", path: "/register", pathClass: "REGISTER", queryKeys: ["next", "utm_source"] }
        },
        page: { kind: "REGISTRATION" },
        surfaces: [expect.objectContaining({ role: "REGISTRATION", method: "POST" })],
        controls: expect.arrayContaining([
          expect.objectContaining({ semanticRole: "EMAIL", accessibleName: "Email [email]" }),
          expect.objectContaining({ semanticRole: "PASSWORD", accessibleName: "Password" })
        ]),
        hashes: {
          executionStateHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          semanticStateHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          familyFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
        }
      }
    });
    expect(harness.acquireContext).toHaveBeenCalledOnce();
    expect(harness.release).toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/jane@example\.test|visible page secret|inputValue|cookies/iu);
  });

  it("bounds every returned catalog and redacts arbitrary labels without a counts-only fallback", async () => {
    const secretLabel = "Account jane@example.test token: abcdef1234567890";
    const controls = Array.from({ length: 120 }, (_, index) => ({
      tag: "input", type: "text", role: "", autocomplete: "", name: `field-${index}`,
      label: secretLabel, required: false, disabled: false, checked: null, readonly: false, aria: {}
    }));
    const rawState = {
      frameworkHints: ["secret-framework-must-not-pass"],
      dialogs: Array.from({ length: 20 }, () => ({ role: "dialog", label: secretLabel })),
      forms: Array.from({ length: 20 }, () => ({ method: "get", action: "/profile?token=must-not-pass", controls })),
      looseControls: controls,
      links: Array.from({ length: 100 }, (_, index) => ({ href: `https://example.test/profile/${index}?token=must-not-pass`, label: `Profile ${index}` })),
      captchaPresent: false
    };
    const harness = browserHarness({ rawState });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command());

    expect(result.status).toBe("SUCCEEDED");
    if (result.status !== "SUCCEEDED") throw new Error("expected success");
    expect(result.pageState.surfaces).toHaveLength(16);
    expect(result.pageState.controls).toHaveLength(96);
    expect(result.pageState.actions).toHaveLength(64);
    expect(result.pageState.page.dialogs.length).toBeLessThanOrEqual(8);
    expect(JSON.stringify(result)).not.toMatch(/jane@example\.test|abcdef1234567890|must-not-pass|secret-framework/iu);
    expect(result).not.toHaveProperty("signals");
  });

  it("fails closed on cross-origin redirect and releases the context", async () => {
    const harness = browserHarness({ finalUrl: "https://outside.test/register" });
    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(harness.redirectContinue).not.toHaveBeenCalled();
    expect(harness.redirectAbort).toHaveBeenCalledWith("blockedbyclient");
    expect(harness.release).toHaveBeenCalled();
  });

  it("rechecks DNS and robots for a same-origin redirect before Chromium follows it", async () => {
    const harness = browserHarness({ finalUrl: "https://example.test/private" });
    const preflight = { assertAllowed: vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/private") throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
    }) };

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command({ target: { canonicalOrigin: "https://example.test", path: "/" } }));

    expect(result).toMatchObject({ status: "FAILED", failureCode: "ROBOTS_BLOCKED" });
    expect(preflight.assertAllowed).toHaveBeenCalledTimes(2);
    expect(preflight.assertAllowed).toHaveBeenLastCalledWith("https://example.test/private", expect.any(Number), undefined);
    expect(harness.redirectContinue).not.toHaveBeenCalled();
    expect(harness.redirectAbort).toHaveBeenCalledWith("blockedbyclient");
    expect(harness.release).toHaveBeenCalled();
  });

  it("fails closed when same-origin redirect DNS rebinds during its fresh preflight", async () => {
    const harness = browserHarness({ finalUrl: "https://example.test/private" });
    const publicAddress = [{ address: "1.1.1.1", family: 4 as const }];
    const resolveHost = vi.fn()
      .mockResolvedValueOnce(publicAddress)
      .mockResolvedValueOnce(publicAddress)
      .mockResolvedValueOnce(publicAddress)
      .mockResolvedValueOnce(publicAddress)
      .mockResolvedValueOnce(publicAddress)
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 as const }]);
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost,
      fetchHop: vi.fn(async () => ({ status: 200, headers: {}, body: "User-agent: *\nAllow: /" })),
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command({
      target: { canonicalOrigin: "https://example.test", path: "/" },
    }));

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(resolveHost).toHaveBeenCalledTimes(6);
    expect(harness.redirectAbort).toHaveBeenCalledWith("blockedbyclient");
    expect(harness.redirectContinue).not.toHaveBeenCalled();
    expect(harness.evaluate).not.toHaveBeenCalled();
  });

  it("rechecks robots after same-document history.pushState and observes nothing when denied", async () => {
    const harness = browserHarness({ finalUrl: "https://example.test/private", sameDocumentNavigation: true });
    const preflight = { assertAllowed: vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/private") throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
    }) };

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command({ target: { canonicalOrigin: "https://example.test", path: "/" } }));

    expect(result).toMatchObject({ status: "FAILED", failureCode: "ROBOTS_BLOCKED" });
    expect(preflight.assertAllowed).toHaveBeenCalledTimes(2);
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.redirectContinue).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalled();
  });

  it("aborts an active execution and releases the context", async () => {
    const controller = new AbortController();
    const harness = browserHarness({ navigation: new Promise(() => undefined) });
    const execution = new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command(), controller.signal);
    await vi.waitFor(() => expect(harness.acquireContext).toHaveBeenCalledOnce());
    controller.abort(new Error("cancelled"));

    await expect(execution).resolves.toMatchObject({ status: "ABORTED", failureCode: "ABORTED" });
    expect(harness.release).toHaveBeenCalled();
  });

  it("does not acquire a browser after the command deadline", async () => {
    const requestedAt = new Date(Date.now() - 2_000);
    const harness = browserHarness({});
    const preflight = allowPreflight();
    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command({
      requestedAt: requestedAt.toISOString(),
      deadlineAt: new Date(requestedAt.getTime() + 1_000).toISOString()
    }));

    expect(result).toMatchObject({ status: "ABORTED", failureCode: "DEADLINE_EXCEEDED" });
    expect(preflight.assertAllowed).not.toHaveBeenCalled();
    expect(harness.acquireContext).not.toHaveBeenCalled();
  });

  it.each([
    ["loopback", [{ address: "127.0.0.1", family: 4 }]],
    ["RFC1918", [{ address: "10.0.0.9", family: 4 }]],
    ["link-local metadata", [{ address: "169.254.169.254", family: 4 }]],
    ["mixed public/private DNS", [{ address: "1.1.1.1", family: 4 }, { address: "127.0.0.1", family: 4 }]]
  ])("blocks %s before browser acquisition or target navigation", async (_label, addresses) => {
    const harness = browserHarness({});
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: vi.fn(async () => addresses),
      fetchHop: vi.fn()
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("preserves ROBOTS_BLOCKED and performs zero target navigation", async () => {
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(async () => ({
      status: 200,
      headers: {},
      body: "User-agent: VeriFlowCrawler\nDisallow: /register"
    }));
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: publicResolver(),
      fetchHop
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "ROBOTS_BLOCKED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
    expect(fetchHop).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.objectContaining({ pathname: "/robots.txt" }),
      maxBytes: 256_000,
      headers: {
        accept: "text/plain,*/*;q=0.1",
        "accept-encoding": "identity",
        "user-agent": "VeriFlowCrawler/1.0"
      }
    }));
    const robotsRequest = fetchHop.mock.calls[0]![0];
    expect(robotsRequest.timeoutMs).toBeGreaterThan(0);
    expect(robotsRequest.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(JSON.stringify(robotsRequest.headers)).not.toMatch(/authorization|cookie|credential|password/iu);
  });

  it.each([404, 410, 503])("allows an authorized public target when robots returns HTTP %s", async (status) => {
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(async () => ({ status, headers: {}, body: "" }));
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost: publicResolver(), fetchHop });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.goto).toHaveBeenCalledOnce();
    expect(fetchHop).toHaveBeenCalledOnce();
  });

  it("allows an authorized public target when robots transport is unavailable", async () => {
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(async () => {
      throw new Error("BROWSER_EXECUTION_PREFLIGHT_TIMEOUT");
    });
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost: publicResolver(), fetchHop });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.goto).toHaveBeenCalledOnce();
    expect(fetchHop).toHaveBeenCalledOnce();
  });

  it("briefly caches an unavailable robots response without skipping DNS rechecks", async () => {
    const resolveHost = publicResolver();
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(async () => ({ status: 503, headers: {}, body: "" }));
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost, fetchHop, now: () => 1_000 });

    await preflight.assertAllowed("https://example.test/register", 10_000);
    await preflight.assertAllowed("https://example.test/login", 10_000);

    expect(fetchHop).toHaveBeenCalledOnce();
    expect(resolveHost).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["unsupported content encoding", async () => ({ status: 200, headers: { "content-encoding": "gzip" }, body: "" })],
    ["oversized response", async () => ({ status: 200, headers: {}, body: "x".repeat(256_001) })],
    ["oversized rule", async () => ({ status: 200, headers: {}, body: `User-agent: *\nDisallow: /${"x".repeat(1_025)}` })],
    ["too many rules", async () => ({ status: 200, headers: {}, body: `User-agent: *\n${"Disallow: /x\n".repeat(1_025)}` })],
  ])("keeps %s fail-closed when robots is reachable", async (_label, respond) => {
    const harness = browserHarness({});
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: publicResolver(),
      fetchHop: vi.fn<BrowserExecutionPreflightTransport>(respond),
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("keeps the robots redirect limit fail-closed", async () => {
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(async () => ({
      status: 302,
      headers: { location: "/robots.txt" },
      body: "",
    }));
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost: publicResolver(), fetchHop });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(fetchHop).toHaveBeenCalledTimes(4);
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("does not swallow an abort while robots is unavailable", async () => {
    const controller = new AbortController();
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(() => new Promise(() => undefined));
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost: publicResolver(), fetchHop });
    const execution = new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command(), controller.signal);
    await vi.waitFor(() => expect(fetchHop).toHaveBeenCalledOnce());

    controller.abort();

    await expect(execution).resolves.toMatchObject({ status: "ABORTED", failureCode: "ABORTED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("does not swallow the command deadline while robots is unavailable", async () => {
    const harness = browserHarness({});
    const fetchHop = vi.fn<BrowserExecutionPreflightTransport>(() => new Promise(() => undefined));
    const preflight = new ProductionBrowserExecutionPreflight({ resolveHost: publicResolver(), fetchHop });
    const requestedAt = new Date();

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command({
      requestedAt: requestedAt.toISOString(),
      deadlineAt: new Date(requestedAt.getTime() + 100).toISOString(),
    }));

    expect(result).toMatchObject({ status: "ABORTED", failureCode: "DEADLINE_EXCEEDED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("still maps a policy implementation failure to a transient browser receipt", async () => {
    const harness = browserHarness({});
    const preflight = {
      assertAllowed: vi.fn(async () => {
        throw new BrowserExecutionPreflightError("POLICY_REJECTED", "ROBOTS_POLICY_UNAVAILABLE");
      }),
    };

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("allows a public target when robots permits the exact path", async () => {
    const harness = browserHarness({});
    const resolver = publicResolver();
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: resolver,
      fetchHop: vi.fn(async () => ({ status: 200, headers: {}, body: "User-agent: *\nAllow: /" }))
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "SUCCEEDED" });
    expect(harness.goto).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledTimes(3);
  });

  it("fails closed on a cross-origin robots redirect before target navigation", async () => {
    const harness = browserHarness({});
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: publicResolver(),
      fetchHop: vi.fn(async () => ({ status: 302, headers: { location: "https://outside.test/robots.txt" }, body: "" }))
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("detects DNS rebinding after robots and fails closed before target navigation", async () => {
    const harness = browserHarness({});
    const resolveHost = vi.fn()
      .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
      .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost,
      fetchHop: vi.fn(async () => ({ status: 404, headers: {}, body: "" }))
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(resolveHost).toHaveBeenCalledTimes(3);
    expect(harness.acquireContext).not.toHaveBeenCalled();
    expect(harness.goto).not.toHaveBeenCalled();
  });

  it("installs installMainFrameGuard before navigation and leaves allowed direct and same-origin redirect hops unchanged", async () => {
    const hopChain = ["https://example.test/", "https://example.test/register"];
    const harness = browserHarness({
      finalUrl: "https://example.test/register",
      sameDocumentNavigation: true,
      cdpMainFrameChain: hopChain,
    });
    const preflight = allowPreflight();

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(
      command({ target: { canonicalOrigin: "https://example.test", path: "/" } }),
    );

    expect(result).toMatchObject({
      status: "SUCCEEDED",
      executionRef: "exec-123",
      httpStatus: 200,
      pageState: {
        schemaVersion: "structured-page-state/v1",
        site: { location: { origin: "https://example.test", path: "/register", pathClass: "REGISTER" } },
        page: { kind: "REGISTRATION" },
      },
    });
    expect(harness.cdpSession.enablePatterns).toEqual([
      [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    ]);
    expect(harness.guardInstalledBeforeGoto()).toBe(true);
    expect(harness.cdpSession.continuedRequests).toEqual(["req-0", "req-1"]);
    expect(harness.cdpSession.failedRequests).toEqual([]);
    expect(harness.requestPolicy).toHaveBeenCalledTimes(1);
    expect(harness.requestPolicy).toHaveBeenCalledWith("https://example.test/register");
    expect(preflight.assertAllowed).toHaveBeenCalledWith("https://example.test/", expect.any(Number), undefined);
    expect(preflight.assertAllowed).toHaveBeenCalledWith("https://example.test/register", expect.any(Number), undefined);
  });

  it("allows up to MAIN_FRAME_GUARD_MAX_REDIRECTS same-origin redirect hops unchanged", async () => {
    const hopChain = [
      "https://example.test/",
      ...Array.from({ length: MAIN_FRAME_GUARD_MAX_REDIRECTS - 1 }, (_, i) => `https://example.test/step-${i + 1}`),
      "https://example.test/register",
    ];
    const harness = browserHarness({
      finalUrl: "https://example.test/register",
      sameDocumentNavigation: true,
      cdpMainFrameChain: hopChain,
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(
      command({ target: { canonicalOrigin: "https://example.test", path: "/" } }),
    );

    expect(result).toMatchObject({ status: "SUCCEEDED", httpStatus: 200 });
    expect(harness.cdpSession.continuedRequests).toHaveLength(MAIN_FRAME_GUARD_MAX_REDIRECTS + 1);
    expect(harness.cdpSession.failedRequests).toEqual([]);
  });

  it.each([
    [
      "cross-origin redirect hop (even with a return hop queued behind it)",
      ["https://example.test/", "https://outside.test/bounce?token=fixture-sentinel", "https://example.test/register"],
      undefined,
      1,
    ],
    [
      "HTTP downgrade redirect hop",
      ["https://example.test/", "http://example.test/register?token=fixture-sentinel"],
      undefined,
      1,
    ],
    [
      "credential-bearing same-origin redirect hop",
      ["https://example.test/", ["https://", "user:", "fixture-sentinel", "@example.test/register"].join("")],
      undefined,
      1,
    ],
    [
      "redirect chain exceeding MAIN_FRAME_GUARD_MAX_REDIRECTS",
      [
        "https://example.test/",
        ...Array.from({ length: MAIN_FRAME_GUARD_MAX_REDIRECTS }, (_, i) => `https://example.test/hop-${i + 1}`),
        "https://example.test/register",
      ],
      undefined,
      MAIN_FRAME_GUARD_MAX_REDIRECTS + 1,
    ],
    [
      "same-origin redirect hop rejected by lease requestPolicy",
      ["https://example.test/", "https://example.test/register"],
      async () => "browser_request_ip_not_public",
      1,
    ],
  ])("blocks %s cleanly via CDP Fetch before sending and returns POLICY_REJECTED", async (_label, hopChain, policyOverride, blockedIndex) => {
    const harness = browserHarness({
      finalUrl: "https://example.test/register",
      sameDocumentNavigation: true,
      cdpMainFrameChain: hopChain,
      ...(policyOverride ? { requestPolicyImpl: policyOverride } : {}),
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(
      command({ target: { canonicalOrigin: "https://example.test", path: "/" } }),
    );

    expect(result).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
    expect(harness.cdpSession.continuedRequests).toEqual(
      Array.from({ length: blockedIndex }, (_, i) => `req-${i}`),
    );
    expect(harness.cdpSession.failedRequests).toEqual([
      { requestId: `req-${blockedIndex}`, errorReason: "BlockedByClient" },
    ]);
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain("fixture-sentinel");
  });

  it("blocks a robots-disallowed same-origin redirect hop via CDP Fetch before sending and preserves ROBOTS_BLOCKED", async () => {
    const harness = browserHarness({
      finalUrl: "https://example.test/private",
      sameDocumentNavigation: true,
      cdpMainFrameChain: ["https://example.test/", "https://example.test/private"],
    });
    const preflight = {
      assertAllowed: vi.fn(async (url: string) => {
        if (new URL(url).pathname === "/private") {
          throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
        }
      }),
    };

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, preflight).execute(
      command({ target: { canonicalOrigin: "https://example.test", path: "/" } }),
    );

    expect(result).toMatchObject({ status: "FAILED", failureCode: "ROBOTS_BLOCKED" });
    expect(harness.cdpSession.continuedRequests).toEqual(["req-0"]);
    expect(harness.cdpSession.failedRequests).toEqual([{ requestId: "req-1", errorReason: "BlockedByClient" }]);
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it("maps an unresolved DNS redirect hop (FULFILLMENT_NAVIGATION_HOP_UNRESOLVED) to transient BROWSER_UNAVAILABLE after blocking it", async () => {
    const harness = browserHarness({
      finalUrl: "https://example.test/register",
      sameDocumentNavigation: true,
      cdpMainFrameChain: ["https://example.test/", "https://example.test/register"],
      requestPolicyImpl: async () => "browser_request_dns_unresolved",
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(
      command({ target: { canonicalOrigin: "https://example.test", path: "/" } }),
    );

    expect(result).toMatchObject({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" });
    expect(harness.cdpSession.continuedRequests).toEqual(["req-0"]);
    expect(harness.cdpSession.failedRequests).toEqual([{ requestId: "req-1", errorReason: "BlockedByClient" }]);
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it("refuses to navigate when the lease lacks requestPolicy (guard installation failure -> BROWSER_UNAVAILABLE)", async () => {
    const harness = browserHarness({ omitRequestPolicy: true });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" });
    expect(harness.goto).not.toHaveBeenCalled();
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it("fails closed with BROWSER_UNAVAILABLE when the guard CDP session closes unexpectedly during navigation", async () => {
    const harness = browserHarness({ detachGuardDuringGoto: true });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command());

    expect(result).toMatchObject({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" });
    expect(harness.pageClose).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it("aborts popup document requests on the context while keeping allowed main-page observation intact", async () => {
    const popupAbort = vi.fn(async () => undefined);
    const popupFallback = vi.fn(async () => undefined);
    const harness = browserHarness({
      onGoto: async ({ dispatchContextRoute }) => {
        await dispatchContextRoute({
          resourceType: "document",
          ownerPage: {},
          abort: popupAbort,
          fallback: popupFallback,
        });
      },
    });

    const result = await new WorkerBrowserExecutionAdapter(harness.pool, allowPreflight()).execute(command());

    expect(result).toMatchObject({ status: "SUCCEEDED", httpStatus: 200 });
    expect(popupAbort).toHaveBeenCalledWith("blockedbyclient");
    expect(popupFallback).not.toHaveBeenCalled();
  });
});

describe("SAFE_BROWSER_PREFLIGHT_DIAGNOSTIC_CODES", () => {
  it("exposes fulfillment_navigation_guard_failed and fulfillment_navigation_hop_unresolved as non-permanent value-free codes", () => {
    const guardFailed = new BrowserExecutionPreflightError("POLICY_REJECTED", MAIN_FRAME_GUARD_FAILED);
    const hopUnresolved = new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_HOP_UNRESOLVED");

    expect(browserExecutionPreflightDiagnosticCode(guardFailed)).toBe("fulfillment_navigation_guard_failed");
    expect(isPermanentBrowserExecutionPreflightError(guardFailed)).toBe(false);

    expect(browserExecutionPreflightDiagnosticCode(hopUnresolved)).toBe("fulfillment_navigation_hop_unresolved");
    expect(isPermanentBrowserExecutionPreflightError(hopUnresolved)).toBe(false);
  });

  it.each([
    ["BROWSER_EXECUTION_DNS_NOT_PUBLIC", "browser_execution_dns_not_public", true],
    ["BROWSER_EXECUTION_TARGET_INVALID", "browser_execution_target_invalid", true],
    ["FULFILLMENT_NAVIGATION_ORIGIN_INVALID", "fulfillment_navigation_origin_invalid", true],
    ["FULFILLMENT_NAVIGATION_REDIRECT_INVALID", "fulfillment_navigation_redirect_invalid", true],
    ["ROBOTS_BLOCKED", "robots_blocked", true],
    ["ROBOTS_CONTENT_ENCODING_UNSUPPORTED", "robots_content_encoding_unsupported", true],
    ["ROBOTS_REDIRECT_LIMIT_EXCEEDED", "robots_redirect_limit_exceeded", true],
    ["ROBOTS_REDIRECT_OUTSIDE_ORIGIN", "robots_redirect_outside_origin", true],
    ["ROBOTS_RESPONSE_TOO_LARGE", "robots_response_too_large", true],
    ["ROBOTS_RULE_LIMIT_EXCEEDED", "robots_rule_limit_exceeded", true],
    ["ROBOTS_RULE_TOO_LARGE", "robots_rule_too_large", true],
    ["BROWSER_EXECUTION_PREFLIGHT_ABORTED", "browser_execution_preflight_aborted", false],
    ["BROWSER_EXECUTION_PREFLIGHT_DEADLINE", "browser_execution_preflight_deadline", false],
    ["BROWSER_EXECUTION_PREFLIGHT_REJECTED", "browser_execution_preflight_rejected", false],
    ["BROWSER_EXECUTION_PREFLIGHT_TIMEOUT", "browser_execution_preflight_timeout", false],
    ["FULFILLMENT_NAVIGATION_GUARD_FAILED", "fulfillment_navigation_guard_failed", false],
    ["FULFILLMENT_NAVIGATION_HOP_UNRESOLVED", "fulfillment_navigation_hop_unresolved", false],
    ["ROBOTS_POLICY_UNAVAILABLE", "robots_policy_unavailable", false],
    ["ROBOTS_RESPONSE_ABORTED", "robots_response_aborted", false],
  ])("maps allowlisted %s -> %s (permanent=%s)", (rawCode, expectedDiagnostic, expectedPermanent) => {
    const failureCode = rawCode === "ROBOTS_BLOCKED" ? "ROBOTS_BLOCKED" : "POLICY_REJECTED";
    const err = new BrowserExecutionPreflightError(failureCode, rawCode);

    expect(browserExecutionPreflightDiagnosticCode(err)).toBe(expectedDiagnostic);
    expect(isPermanentBrowserExecutionPreflightError(err)).toBe(expectedPermanent);
  });

  it.each([
    ["unlisted uppercase code", "POLICY_REJECTED" as const, "UNLISTED_INTERNAL_GUARD_CODE", "policy_rejected"],
    ["credential-shaped uppercase token", "POLICY_REJECTED" as const, ["AKIA", "ABCDEFGHIJKLMNOP"].join(""), "policy_rejected"],
    ["URL with query secret", "POLICY_REJECTED" as const, "https://example.test/verify?token=fixture-secret", "policy_rejected"],
    ["email address", "POLICY_REJECTED" as const, "member@example.test", "policy_rejected"],
    ["lowercase code string", "POLICY_REJECTED" as const, "fulfillment_navigation_guard_failed", "policy_rejected"],
    ["overlong uppercase string (>128 chars)", "POLICY_REJECTED" as const, "A".repeat(129), "policy_rejected"],
    ["empty message", "POLICY_REJECTED" as const, "", "policy_rejected"],
    ["unlisted robots failure message", "ROBOTS_BLOCKED" as const, "https://example.test/private?secret=1", "robots_blocked"],
  ])("strips %s down to closed-set failureCode fallback without leaking values", (_label, failureCode, rawMessage, expectedFallback) => {
    const err = new BrowserExecutionPreflightError(failureCode, rawMessage);

    expect(browserExecutionPreflightDiagnosticCode(err)).toBe(expectedFallback);
    expect(isPermanentBrowserExecutionPreflightError(err)).toBe(failureCode === "ROBOTS_BLOCKED");
  });
});

describe("InMemoryBrowserExecutionAdapter", () => {
  it("is deterministic and validates its typed receipt", async () => {
    const expected: BrowserExecutionReceipt = {
      schemaVersion: "browser-execution-receipt/v1",
      executionRef: "exec-123",
      status: "FAILED",
      startedAt: "2026-08-17T10:00:00.000Z",
      finishedAt: "2026-08-17T10:00:00.000Z",
      contextGeneration: 1,
      browserSeconds: 0,
      failureCode: "NAVIGATION_FAILED"
    };
    const adapter = new InMemoryBrowserExecutionAdapter(() => expected);

    await expect(adapter.execute(command())).resolves.toEqual(expected);
    await expect(adapter.execute(command())).resolves.toEqual(expected);
    expect(adapter.executions).toEqual(["exec-123", "exec-123"]);
  });
});

type ContextRouteDispatch = {
  resourceType: string;
  ownerPage: object | null;
  abort: (errorCode?: string) => Promise<void>;
  fallback: () => Promise<void>;
};

function browserHarness(input: {
  finalUrl?: string;
  navigation?: Promise<unknown>;
  rawState?: unknown;
  sameDocumentNavigation?: boolean;
  cdpMainFrameChain?: readonly string[];
  requestPolicyImpl?: (url: string) => Promise<string | null>;
  omitRequestPolicy?: boolean;
  detachGuardDuringGoto?: boolean;
  onGoto?: (helpers: { dispatchContextRoute: (item: ContextRouteDispatch) => Promise<void> }) => Promise<void>;
}) {
  const release = vi.fn(async () => undefined);
  const locators: Record<string, number> = {
    form: 1,
    "dialog, [role=dialog], [role=alertdialog]": 0,
    'input[type="email"], input[autocomplete="email"]': 1,
    'input[type="password"], input[autocomplete="new-password"], input[autocomplete="current-password"]': 1
  };
  const mainFrame = {};
  let routeHandler: ((route: ReturnType<typeof pageRoute>) => Promise<void>) | undefined;
  let contextRouteHandler: ((route: {
    request: () => { resourceType: () => string; frame: () => { page: () => object | null } };
    abort: (errorCode?: string) => Promise<void>;
    fallback: () => Promise<void>;
  }) => Promise<void>) | undefined;
  let closed = false;
  let guardEnabledBeforeGoto = false;
  const cdpSession = fakeGuardSession();
  const redirectAbort = vi.fn(async () => undefined);
  const redirectContinue = vi.fn(async () => undefined);
  const dispatchContextRoute = async (item: ContextRouteDispatch) => {
    if (!contextRouteHandler) throw new Error("context route handler not installed");
    await contextRouteHandler({
      request: () => ({
        resourceType: () => item.resourceType,
        frame: () => ({ page: () => item.ownerPage }),
      }),
      abort: item.abort,
      fallback: item.fallback,
    });
  };
  const goto = vi.fn(async () => {
    guardEnabledBeforeGoto = cdpSession.enablePatterns.length > 0;
    if (input.navigation) await input.navigation;
    if (input.onGoto) await input.onGoto({ dispatchContextRoute });
    if (input.detachGuardDuringGoto) {
      cdpSession.emitClose();
      throw new Error("page.goto: Target page, context or browser has been closed");
    }
    if (input.cdpMainFrameChain) {
      for (let index = 0; index < input.cdpMainFrameChain.length; index += 1) {
        const requestId = `req-${index}`;
        const decision = await cdpSession.pauseRequest({
          requestId,
          frameId: "main",
          ...(index > 0 ? { redirectedRequestId: `req-${index - 1}` } : {}),
          request: { url: input.cdpMainFrameChain[index]! },
        });
        if (decision === "failed") {
          throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT");
        }
      }
    }
    if (input.finalUrl && !input.sameDocumentNavigation && input.finalUrl !== "https://example.test/register?utm_source=test&next=profile" && routeHandler) {
      const redirect = pageRoute(input.finalUrl, mainFrame, redirectAbort, redirectContinue);
      await routeHandler(redirect);
      if (redirectAbort.mock.calls.length) throw new Error("redirect blocked");
    }
    return { status: () => 200 };
  });
  const evaluate = vi.fn(async () => input.rawState ?? defaultRawState());
  const pageClose = vi.fn(async (_options?: { runBeforeUnload?: boolean }) => { closed = true; });
  const page = {
    on: vi.fn(),
    close: pageClose,
    isClosed: vi.fn(() => closed),
    route: vi.fn(async (_pattern: string, handler: typeof routeHandler) => { routeHandler = handler; }),
    mainFrame: vi.fn(() => mainFrame),
    goto,
    url: vi.fn(() => input.finalUrl ?? "https://example.test/register"),
    locator: vi.fn((selector: string) => ({ count: vi.fn(async () => locators[selector] ?? 0) })),
    evaluate
  };
  const context = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    newPage: vi.fn(async () => page),
    route: vi.fn(async (_pattern: string, handler: typeof contextRouteHandler) => { contextRouteHandler = handler; }),
    newCDPSession: vi.fn(async () => cdpSession)
  };
  const requestPolicy = vi.fn(async (url: string) => input.requestPolicyImpl ? input.requestPolicyImpl(url) : null);
  const acquireContext = vi.fn(async () => ({
    context,
    browserId: 1,
    ...(input.omitRequestPolicy ? {} : { requestPolicy }),
    markBrowserError: vi.fn(),
    release,
  }));
  return {
    pool: { acquireContext } as unknown as BrowserPool,
    acquireContext,
    release,
    goto,
    redirectAbort,
    redirectContinue,
    evaluate,
    pageClose,
    requestPolicy,
    cdpSession,
    guardInstalledBeforeGoto: () => guardEnabledBeforeGoto,
  };
}

/** Interactive CDP Fetch double driving the real installMainFrameGuard state machine. */
function fakeGuardSession() {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const pendingDecisions = new Map<string, (decision: "continued" | "failed") => void>();
  const continuedRequests: string[] = [];
  const failedRequests: Array<{ requestId: string; errorReason?: string }> = [];
  const enablePatterns: unknown[] = [];

  return {
    continuedRequests,
    failedRequests,
    enablePatterns,
    on: vi.fn((event: string, listener: (payload: any) => void) => {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
    }),
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Target.getTargetInfo") return { targetInfo: { targetId: "main" } };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Fetch.enable") {
        enablePatterns.push(params?.patterns);
        return {};
      }
      if (method === "Fetch.continueRequest") {
        const requestId = String(params?.requestId ?? "");
        continuedRequests.push(requestId);
        pendingDecisions.get(requestId)?.("continued");
        pendingDecisions.delete(requestId);
        return {};
      }
      if (method === "Fetch.failRequest") {
        const requestId = String(params?.requestId ?? "");
        failedRequests.push({
          requestId,
          ...(typeof params?.errorReason === "string" ? { errorReason: params.errorReason } : {}),
        });
        pendingDecisions.get(requestId)?.("failed");
        pendingDecisions.delete(requestId);
        return {};
      }
      return {};
    }),
    pauseRequest(event: {
      requestId: string;
      frameId?: string;
      redirectedRequestId?: string;
      request: { url: string };
    }): Promise<"continued" | "failed"> {
      const pausedListeners = listeners.get("Fetch.requestPaused") ?? [];
      if (pausedListeners.length === 0) throw new Error("Fetch.requestPaused listener not installed");
      return new Promise<"continued" | "failed">((resolve) => {
        pendingDecisions.set(event.requestId, resolve);
        for (const listener of pausedListeners) listener(event);
      });
    },
    emitClose() {
      for (const listener of listeners.get("close") ?? []) listener({});
    },
  };
}

function defaultRawState() {
  return {
    frameworkHints: [],
    dialogs: [],
    forms: [{
      method: "post",
      action: "/register",
      controls: [
        { tag: "input", type: "email", role: "", autocomplete: "email", name: "email", label: "Email jane@example.test", required: true, disabled: false, checked: null, readonly: false, aria: {} },
        { tag: "input", type: "password", role: "", autocomplete: "new-password", name: "password", label: "Password", required: true, disabled: false, checked: null, readonly: false, aria: {} },
        { tag: "button", type: "submit", role: "button", autocomplete: "", name: "", label: "Create account", required: false, disabled: false, checked: null, readonly: false, aria: {} }
      ]
    }],
    looseControls: [],
    links: [{ href: "https://example.test/login", label: "Log in" }],
    captchaPresent: false
  };
}

function allowPreflight() {
  return { assertAllowed: vi.fn(async () => undefined) };
}

function publicResolver() {
  return vi.fn(async () => [{ address: "1.1.1.1", family: 4 }]);
}

function pageRoute(url: string, frame: object, abort: ReturnType<typeof vi.fn>, fallback: ReturnType<typeof vi.fn>) {
  return {
    request: () => ({ url: () => url, isNavigationRequest: () => true, frame: () => frame }),
    abort,
    fallback
  };
}
