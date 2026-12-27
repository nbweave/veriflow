import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser, BrowserContext, Route } from "playwright";
import type { AnonymousBrowserFactory } from "../../platform-anonymous-browser-observation.service";

/**
 * Test-only loopback site for the real L1 browser observer (W3C, mission VERIFLOW-EMAIL-CONFIRMATION-20261024). A copy
 * of P9's platform-email-verification-producer.fixture.ts seam (a881e76), kept here so the W3C tests also run on the
 * pre-P9 core head for their RED record. Never used by production code, and it launches no browser itself: the test
 * file passes the Chromium launcher, so this module adds no API browser construction site
 * (platform-browser-ownership.test.ts).
 *
 * A plain HTTP server on 127.0.0.1 (random port) serves the pages. The observer is pointed at an https origin on a
 * reserved test name. The test's Chromium resolves no host name at all (LOOPBACK_CHROMIUM_ARGS replaces the
 * observer's own pinned host-resolver rule), and every request that the observer's own route guard continues for that
 * exact host is fulfilled from the loopback server; a request for any other host is aborted. Nothing leaves the machine.
 */
export class LoopbackSite {
  readonly hits = new Map<string, number>();
  private server?: Server;
  port = 0;
  constructor(private readonly pages: Record<string, string>) {}

  async start() {
    this.server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://loopback.invalid").pathname;
      this.hits.set(path, (this.hits.get(path) ?? 0) + 1);
      const body = this.pages[path];
      response.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      response.end(body ?? "<!doctype html><title>Not found</title>");
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop() { await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve()); }
}

/** Chromium arguments for the loopback observer: no host name resolves at all. */
export const LOOPBACK_CHROMIUM_ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND"] as const;

/** A browser factory for the observer: the test's own headless Chromium (launched with LOOPBACK_CHROMIUM_ARGS), whose
 * contexts fulfil each request that the observer's guard continues for `host` from the loopback site. Counts the
 * requests it refused for any other origin. */
export function loopbackBrowserFactory(site: LoopbackSite, host: string, launchChromium: () => Promise<Browser>): AnonymousBrowserFactory & { readonly refused: string[] } {
  const refused: string[] = [];
  return {
    refused,
    launch: async () => {
      const real = await launchChromium();
      return delegate(real, { newContext: async (options?: Parameters<Browser["newContext"]>[0]) => loopbackContext(await real.newContext(options), site, host, refused) }) as Browser;
    },
  };
}

function loopbackContext(context: BrowserContext, site: LoopbackSite, host: string, refused: string[]) {
  return delegate(context, {
    route: (pattern: string, handler: (route: Route) => unknown) => context.route(pattern, (route) => handler(delegate(route, {
      continue: async () => {
        const url = new URL(route.request().url());
        if (url.protocol !== "https:" || url.hostname !== host) { refused.push(url.origin); return route.abort("blockedbyclient"); }
        const response = await fetch(`http://127.0.0.1:${site.port}${url.pathname}`);
        return route.fulfill({ status: response.status, contentType: response.headers.get("content-type") ?? "text/html", body: await response.text() });
      },
    }) as Route)),
  });
}

function delegate<T extends object>(target: T, overrides: Record<string, unknown>): T {
  return new Proxy(target, { get(object, key) {
    if (typeof key === "string" && key in overrides) return overrides[key];
    const value = Reflect.get(object, key);
    return typeof value === "function" ? value.bind(object) : value;
  } });
}
