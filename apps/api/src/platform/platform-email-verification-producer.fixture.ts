import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import JSZip from "jszip";
import type { Browser, BrowserContext, Route } from "playwright";
import type { AnonymousBrowserFactory } from "./platform-anonymous-browser-observation.service";

/**
 * Test-only loopback site for the L1 browser observer (P9 producer proof). Never used by production code, and it
 * launches no browser itself: the calling test file passes the Chromium launcher, so this module adds no API-local
 * browser construction site (platform-browser-ownership.test.ts).
 *
 * A plain HTTP server on 127.0.0.1 (random port) serves the fixture pages. The observer is pointed at an https origin
 * on a reserved test name; Chromium resolves no host name at all (every name maps to NOTFOUND), and every request the
 * observer's own route guard lets through for that exact host is fulfilled from the loopback server instead of the
 * network. Requests for any other host are aborted. Nothing leaves the machine.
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
 * contexts fulfil each request that the observer's guard continues for `host` from the loopback site. */
export function loopbackBrowserFactory(site: LoopbackSite, host: string, launchChromium: () => Promise<Browser>): AnonymousBrowserFactory {
  return {
    launch: async () => {
      const real = await launchChromium();
      return delegate(real, { newContext: async (options?: Parameters<Browser["newContext"]>[0]) => loopbackContext(await real.newContext(options), site, host) }) as Browser;
    },
  };
}

function loopbackContext(context: BrowserContext, site: LoopbackSite, host: string) {
  return delegate(context, {
    route: (pattern: string, handler: (route: Route) => unknown) => context.route(pattern, (route) => handler(delegate(route, {
      continue: async () => {
        const url = new URL(route.request().url());
        if (url.protocol !== "https:" || url.hostname !== host) return route.abort("blockedbyclient");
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

/** The observer's Playwright API calls recorded in a saved trace zip ("before" and "after" events), and those whose
 * JSON carries any of `texts`. The fixture's own Route.fulfill calls, whose params carry the served page, are left out:
 * production continues the request instead. (The trace's DOM snapshots and screenshots are page renderings by design
 * and are not API calls.) */
export async function traceApiCalls(tracePath: string, texts: readonly string[]) {
  const zip = await JSZip.loadAsync(await readFile(tracePath));
  const events = (await zip.file("trace.trace")!.async("string")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const fixtureCalls = new Set(events.filter((event) => event.type === "before" && event.class === "Route" && event.method === "fulfill").map((event) => event.callId));
  const calls = events.filter((event) => (event.type === "before" || event.type === "after") && !fixtureCalls.has(event.callId));
  return { calls, carrying: calls.filter((event) => texts.some((text) => JSON.stringify(event).includes(text))).map((event) => `${String(event.type)} ${String(event.callId)}`) };
}
