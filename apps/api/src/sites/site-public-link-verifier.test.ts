import type { Browser } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { verifyPublicLink } from "./site-public-link-verifier";

describe("GET-only public-link verifier", () => {
  it("collects exact public evidence without submitting or authenticating", async () => {
    const dispose = vi.fn(async () => undefined);
    const robotsGet = vi.fn(async () => ({
      status: () => 200,
      text: async () => "User-agent: *\nAllow: /",
      dispose
    }));
    const goto = vi.fn(async () => ({
      status: () => 200,
      headers: () => ({ "content-type": "text/html; charset=utf-8", "x-robots-tag": "index,follow" })
    }));
    const page = {
      goto,
      waitForTimeout: vi.fn(async () => undefined),
      url: () => "https://8.8.8.8/public/note",
      evaluate: vi.fn(async () => ({
        links: [{ href: "https://target.example/page", rel: null, text: "Exact anchor" }],
        metaRobots: ["index,follow"],
        canonicalUrl: "https://8.8.8.8/public/note"
      }))
    };
    const closeContext = vi.fn(async () => undefined);
    const context = {
      route: vi.fn(async () => undefined),
      newPage: vi.fn(async () => page),
      request: { get: robotsGet },
      close: closeContext
    };
    const closeBrowser = vi.fn(async () => undefined);
    const browser = {
      newContext: vi.fn(async () => context),
      close: closeBrowser
    } as unknown as Browser;

    const result = await verifyPublicLink(
      {
        placedUrl: "https://8.8.8.8/public/note",
        targetUrl: "https://target.example/page",
        expectedAnchor: "Exact anchor"
      },
      { launchBrowser: async () => browser, settleMs: 0 }
    );

    expect(result).toEqual({ ok: true, classification: "strict_dofollow", reason: "verified" });
    expect(browser.newContext).toHaveBeenNthCalledWith(1, { serviceWorkers: "block", javaScriptEnabled: false });
    expect(browser.newContext).toHaveBeenNthCalledWith(2, { serviceWorkers: "block", javaScriptEnabled: true });
    expect(goto).toHaveBeenCalledTimes(2);
    expect(context.route).toHaveBeenCalledWith("**/*", expect.any(Function));
    expect(context.route.mock.invocationCallOrder[0]).toBeLessThan(context.newPage.mock.invocationCallOrder[0]);
    expect(robotsGet).toHaveBeenCalledTimes(2);
    expect(robotsGet).toHaveBeenNthCalledWith(
      1,
      "https://8.8.8.8/robots.txt",
      expect.objectContaining({
        maxRedirects: 0,
        headers: { "user-agent": "VeriFlow-Public-Placement-Verification/1.0" }
      })
    );
    expect(closeContext).toHaveBeenCalledTimes(2);
    expect(closeBrowser).toHaveBeenCalledOnce();
  });

  it("keeps the weaker nofollow classification across static and rendered views", async () => {
    const robotsResponse = {
      status: () => 404,
      text: async () => "",
      dispose: vi.fn(async () => undefined)
    };
    const page = {
      goto: vi.fn(async () => ({
        status: () => 200,
        headers: () => ({ "content-type": "text/html; charset=utf-8" })
      })),
      waitForTimeout: vi.fn(async () => undefined),
      url: () => "https://8.8.8.8/public/note",
      evaluate: vi.fn(async () => ({
        links: [{ href: "https://target.example/page", rel: "nofollow", text: "Exact anchor" }],
        metaRobots: ["index,follow"],
        canonicalUrl: "https://8.8.8.8/public/note"
      }))
    };
    const newContext = vi.fn(async (_options: { javaScriptEnabled?: boolean }) => {
      return {
        route: vi.fn(async () => undefined),
        newPage: vi.fn(async () => page),
        request: { get: vi.fn(async () => robotsResponse) },
        close: vi.fn(async () => undefined)
      };
    });
    const browser = {
      newContext,
      close: vi.fn(async () => undefined)
    } as unknown as Browser;

    await expect(
      verifyPublicLink(
        {
          placedUrl: "https://8.8.8.8/public/note",
          targetUrl: "https://target.example/page",
          expectedAnchor: "Exact anchor"
        },
        { launchBrowser: async () => browser, settleMs: 0 }
      )
    ).resolves.toEqual({
      ok: true,
      classification: "public_nofollow",
      reason: "Target link has a blocked rel"
    });
    expect(newContext).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      restriction: "nofollow",
      renderedEvidence: {
        links: [{ href: "https://target.example/page", rel: "nofollow", text: "Exact anchor" }],
        metaRobots: ["index,follow"],
        canonicalUrl: "https://8.8.8.8/public/note"
      },
      expected: {
        ok: true,
        classification: "public_nofollow",
        reason: "Target link has a blocked rel"
      }
    },
    {
      restriction: "noindex",
      renderedEvidence: {
        links: [{ href: "https://target.example/page", rel: null, text: "Exact anchor" }],
        metaRobots: ["noindex,follow"],
        canonicalUrl: "https://8.8.8.8/public/note"
      },
      expected: {
        ok: true,
        classification: "non_indexable",
        reason: "Delayed verification page is blocked by robots directives"
      }
    }
  ])("accepts the placement and records when client-side scripts add $restriction", async ({ renderedEvidence, expected }) => {
    const staticEvidence = {
      links: [{ href: "https://target.example/page", rel: null, text: "Exact anchor" }],
      metaRobots: ["index,follow"],
      canonicalUrl: "https://8.8.8.8/public/note"
    };
    const contexts: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    const newContext = vi.fn(async (options: { javaScriptEnabled?: boolean }) => {
      const page = {
        goto: vi.fn(async () => ({
          status: () => 200,
          headers: () => ({ "content-type": "text/html; charset=utf-8" })
        })),
        waitForTimeout: vi.fn(async () => undefined),
        url: () => "https://8.8.8.8/public/note",
        evaluate: vi.fn(async () => (options.javaScriptEnabled ? renderedEvidence : staticEvidence))
      };
      const context = {
        route: vi.fn(async () => undefined),
        newPage: vi.fn(async () => page),
        request: {
          get: vi.fn(async () => ({
            status: () => 404,
            text: async () => "",
            dispose: vi.fn(async () => undefined)
          }))
        },
        close: vi.fn(async () => undefined)
      };
      contexts.push(context);
      return context;
    });
    const browser = {
      newContext,
      close: vi.fn(async () => undefined)
    } as unknown as Browser;

    await expect(
      verifyPublicLink(
        {
          placedUrl: "https://8.8.8.8/public/note",
          targetUrl: "https://target.example/page",
          expectedAnchor: "Exact anchor"
        },
        { launchBrowser: async () => browser, settleMs: 0 }
      )
    ).resolves.toEqual(expected);

    expect(newContext).toHaveBeenNthCalledWith(1, { serviceWorkers: "block", javaScriptEnabled: false });
    expect(newContext).toHaveBeenNthCalledWith(2, { serviceWorkers: "block", javaScriptEnabled: true });
    expect(contexts).toHaveLength(2);
    expect(contexts[0].close).toHaveBeenCalledOnce();
    expect(contexts[1].close).toHaveBeenCalledOnce();
  });

  it("rejects search-result URLs before launching a browser", async () => {
    const launchBrowser = vi.fn<() => Promise<Browser>>();
    await expect(
      verifyPublicLink(
        { placedUrl: "https://placed.example/search?q=target", targetUrl: "https://target.example/" },
        { launchBrowser }
      )
    ).resolves.toMatchObject({ ok: false, classification: "blocked" });
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it.each([
    "https://localhost/private",
    "https://127.0.0.1/private",
    "https://10.0.0.1/private",
    "https://172.16.0.1/private",
    "https://192.168.1.1/private",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/private",
    "https://224.0.0.1/private",
    "https://[::]/private",
    "https://[::1]/private",
    "https://[::ffff:127.0.0.1]/private",
    "https://[fc00::1]/private",
    "https://[fe80::1]/private",
    "https://[ff02::1]/private",
    "http://8.8.8.8/insecure",
    "https://8.8.8.8:8443/private"
  ])("rejects a syntactically private or non-standard placement URL before browser launch: %s", async (placedUrl) => {
    const launchBrowser = vi.fn<() => Promise<Browser>>();

    await expect(
      verifyPublicLink({ placedUrl, targetUrl: "https://target.example/" }, { launchBrowser })
    ).resolves.toEqual({
      ok: false,
      classification: "blocked",
      reason: "Delayed verification rejected a non-public HTTPS placement URL"
    });
    expect(launchBrowser).not.toHaveBeenCalled();
  });

  it("rechecks the final URL before reading redirected page evidence or robots.txt", async () => {
    const evaluate = vi.fn();
    const robotsGet = vi.fn();
    const page = {
      goto: vi.fn(async () => ({
        status: () => 200,
        headers: () => ({ "content-type": "text/html" })
      })),
      waitForTimeout: vi.fn(async () => undefined),
      url: () => "https://127.0.0.1/private",
      evaluate
    };
    const context = {
      route: vi.fn(async () => undefined),
      newPage: vi.fn(async () => page),
      request: { get: robotsGet },
      close: vi.fn(async () => undefined)
    };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => undefined)
    } as unknown as Browser;

    await expect(
      verifyPublicLink(
        { placedUrl: "https://8.8.8.8/public", targetUrl: "https://target.example/" },
        { launchBrowser: async () => browser, settleMs: 0 }
      )
    ).resolves.toEqual({
      ok: false,
      classification: "blocked",
      reason: "Delayed verification redirected to a non-public HTTPS URL"
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(robotsGet).not.toHaveBeenCalled();
  });

  it("blocks a private redirect or subresource before the browser request can continue", async () => {
    const abort = vi.fn(async () => undefined);
    const continueRequest = vi.fn(async () => undefined);
    let requestGuard: ((route: any) => Promise<void>) | undefined;
    const context = {
      route: vi.fn(async (_pattern: string, handler: (route: any) => Promise<void>) => {
        requestGuard = handler;
      }),
      newPage: vi.fn(async () => ({
        goto: vi.fn(async () => {
          await requestGuard!({
            request: () => ({ method: () => "GET", url: () => "https://169.254.169.254/latest/meta-data" }),
            abort,
            continue: continueRequest
          });
          throw new Error("navigation blocked");
        })
      })),
      request: { get: vi.fn() },
      close: vi.fn(async () => undefined)
    };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => undefined)
    } as unknown as Browser;

    await expect(
      verifyPublicLink(
        { placedUrl: "https://8.8.8.8/public", targetUrl: "https://target.example/" },
        { launchBrowser: async () => browser, settleMs: 0 }
      )
    ).resolves.toMatchObject({ ok: false, classification: "blocked" });
    expect(abort).toHaveBeenCalledWith("blockedbyclient");
    expect(continueRequest).not.toHaveBeenCalled();
  });

  it("does not follow a robots.txt redirect to a private address", async () => {
    const dispose = vi.fn(async () => undefined);
    const robotsGet = vi.fn(async () => ({
      status: () => 302,
      headers: () => ({ location: "https://127.0.0.1/private" }),
      text: async () => "",
      dispose
    }));
    const page = {
      goto: vi.fn(async () => ({
        status: () => 200,
        headers: () => ({ "content-type": "text/html" })
      })),
      waitForTimeout: vi.fn(async () => undefined),
      url: () => "https://8.8.8.8/public",
      evaluate: vi.fn(async () => ({
        links: [{ href: "https://target.example/", rel: null, text: "" }],
        metaRobots: [],
        canonicalUrl: "https://8.8.8.8/public"
      }))
    };
    const context = {
      route: vi.fn(async () => undefined),
      newPage: vi.fn(async () => page),
      request: { get: robotsGet },
      close: vi.fn(async () => undefined)
    };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => undefined)
    } as unknown as Browser;

    await expect(
      verifyPublicLink(
        { placedUrl: "https://8.8.8.8/public", targetUrl: "https://target.example/" },
        { launchBrowser: async () => browser, settleMs: 0 }
      )
    ).resolves.toMatchObject({
      ok: false,
      classification: "blocked",
      cooldown: true,
      reason: expect.stringContaining("robots.txt failed")
    });
    expect(robotsGet).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledOnce();
  });
});
