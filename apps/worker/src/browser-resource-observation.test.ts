import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  attachBrowserResourceObserver, BROWSER_RESOURCE_OBSERVATION_SCHEMA, pageReadinessFrom, resourceFailureClass, validateBrowserResourceObservation,
} from "./browser-resource-observation";

// Root3498 M2 focused checks: aggregation, the closed validator, no raw value can enter the block, swallowed listener errors.
// Synthetic values only; no browser here (see browser-resource-observation.browser.test.ts for real Chromium events).
const SITE = "https://site.test";
const mainFrame = { name: "main" };
const childFrame = { name: "child" };

function fakePage() {
  const page = new EventEmitter() as EventEmitter & { mainFrame: () => unknown };
  page.mainFrame = () => mainFrame;
  return page;
}
function request(url: string, resourceType: string, options: { navigation?: boolean; frame?: unknown; errorText?: string } = {}) {
  return { url: () => url, resourceType: () => resourceType, isNavigationRequest: () => options.navigation === true, frame: () => options.frame ?? mainFrame,
    failure: () => (options.errorText === undefined ? null : { errorText: options.errorText }) };
}
const finish = (page: EventEmitter, req: ReturnType<typeof request>, status: number | null) => {
  page.emit("request", req);
  if (status !== null) page.emit("response", { request: () => req, status: () => status });
  page.emit("requestfinished", req);
};
const fail = (page: EventEmitter, req: ReturnType<typeof request>) => { page.emit("request", req); page.emit("requestfailed", req); };
const READ = pageReadinessFrom("READ", { readyState: "interactive", styleSheets: 1, stylesheetLinks: 2, stylesheetLinksSettled: 1, fontsStatus: "loading", titlePresent: false, dclEnd: 1000, now: 1300 });
const row = (resourceType: string, origin: string, outcome: string, count: number, failureClass: string | null = null) => ({ resourceType, origin, outcome, failureClass, count });

describe("Root3498 M2 passive resource observation", () => {
  it("counts by resource type x origin class x outcome, splits the current document, and counts page and console errors", () => {
    const page = fakePage();
    const observer = attachBrowserResourceObserver(page as never, SITE);
    // Login document and its assets.
    finish(page, request(`${SITE}/login`, "document", { navigation: true }), 200);
    finish(page, request(`${SITE}/login.css`, "stylesheet"), 200);
    const slowOld = request(`${SITE}/old.js`, "script"); page.emit("request", slowOld);
    // Post-login document: a redirect hop, then the document.
    finish(page, request(`${SITE}/session`, "document", { navigation: true }), 302);
    finish(page, request(`${SITE}/`, "document", { navigation: true }), 200);
    finish(page, request(`${SITE}/app.css`, "stylesheet"), 200);
    fail(page, request("https://cdn.example/app.css", "stylesheet", { errorText: "net::ERR_BLOCKED_BY_CLIENT" }));
    fail(page, request("https://cdn.example/app.js", "script", { errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }));
    finish(page, request(`${SITE}/missing.png`, "image"), 404);
    finish(page, request("data:image/png;base64,AAAA", "image"), null);
    finish(page, request(`${SITE}/api`, "fetch"), 500);
    finish(page, request(`${SITE}/frame-doc`, "document", { navigation: true, frame: childFrame }), 200);   // a subframe navigation: no new epoch
    page.emit("request", request("https://fonts.example/f.woff2", "font"));   // still pending
    page.emit("requestfinished", slowOld);   // an old-document request finishing late counts only in "all"
    page.emit("pageerror", new Error("x")); page.emit("pageerror", new Error("y"));
    page.emit("console", { type: () => "error" }); page.emit("console", { type: () => "log" });
    const block = observer.observation(READ);
    expect(block.requests.all.rows).toEqual([
      row("document", "SAME_ORIGIN", "2XX", 3), row("document", "SAME_ORIGIN", "3XX", 1),
      row("stylesheet", "SAME_ORIGIN", "2XX", 2), row("stylesheet", "CROSS_ORIGIN", "FAILED", 1, "BLOCKED_BY_CLIENT"),
      row("image", "SAME_ORIGIN", "4XX", 1), row("image", "NON_NETWORK", "NO_STATUS", 1),
      row("font", "CROSS_ORIGIN", "PENDING", 1),
      row("script", "SAME_ORIGIN", "NO_STATUS", 1), row("script", "CROSS_ORIGIN", "FAILED", 1, "PROXY_OR_TUNNEL"),
      row("fetch", "SAME_ORIGIN", "5XX", 1),
    ]);
    expect(block.requests.currentDocument.rows).toEqual([
      row("document", "SAME_ORIGIN", "2XX", 2),
      row("stylesheet", "SAME_ORIGIN", "2XX", 1), row("stylesheet", "CROSS_ORIGIN", "FAILED", 1, "BLOCKED_BY_CLIENT"),
      row("image", "SAME_ORIGIN", "4XX", 1), row("image", "NON_NETWORK", "NO_STATUS", 1),
      row("font", "CROSS_ORIGIN", "PENDING", 1),
      row("script", "CROSS_ORIGIN", "FAILED", 1, "PROXY_OR_TUNNEL"),
      row("fetch", "SAME_ORIGIN", "5XX", 1),
    ]);
    expect(block).toMatchObject({ schema: BROWSER_RESOURCE_OBSERVATION_SCHEMA, observedFrom: "CALLBACK_START", mainFrameNavigations: 3, pageErrors: 2, consoleErrors: 1, listenerErrors: 0,
      requests: { untracked: 0, all: { rowsTruncated: false }, currentDocument: { rowsTruncated: false } } });
    expect(block.readiness).toEqual({ status: "READ", readyState: "INTERACTIVE", styleSheets: 1, stylesheetLinks: 2, stylesheetLinksSettled: 1, fontsStatus: "LOADING", titlePresent: false, sinceDomContentLoaded: "LT_500MS" });
    expect(validateBrowserResourceObservation(JSON.parse(JSON.stringify(block)))).toBe(true);
    observer.detach();
    for (const event of ["request", "response", "requestfinished", "requestfailed", "pageerror", "console"]) expect(page.listenerCount(event)).toBe(0);
    finish(page, request(`${SITE}/after.css`, "stylesheet"), 200);   // detached: not counted
    expect(observer.observation(READ).requests.all.rows).toEqual(block.requests.all.rows);
  });

  it("a failure after a response keeps its status class with the failure class; before any response it is FAILED", () => {
    const page = fakePage();
    const observer = attachBrowserResourceObserver(page as never, SITE);
    const missing = request(`${SITE}/missing.css`, "stylesheet", { errorText: "net::ERR_ABORTED" });
    page.emit("request", missing); page.emit("response", { request: () => missing, status: () => 404 }); page.emit("requestfailed", missing);
    fail(page, request(`${SITE}/never.css`, "stylesheet", { errorText: "net::ERR_ABORTED" }));
    const block = observer.observation(READ);
    expect(block.requests.all.rows).toEqual([row("stylesheet", "SAME_ORIGIN", "4XX", 1, "ABORTED"), row("stylesheet", "SAME_ORIGIN", "FAILED", 1, "ABORTED")]);
    expect(validateBrowserResourceObservation(JSON.parse(JSON.stringify(block)))).toBe(true);
  });

  it("maps failures to a fixed class list and never keeps the error text", () => {
    expect(["net::ERR_BLOCKED_BY_CLIENT", "net::ERR_BLOCKED_BY_ORB", "net::ERR_ABORTED", "net::ERR_NAME_NOT_RESOLVED", "net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_CONNECTION_RESET",
      "net::ERR_TIMED_OUT", "net::ERR_CERT_AUTHORITY_INVALID", "net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_FAILED", "net::ERR_SOMETHING_NEW", "free text", null].map(resourceFailureClass))
      .toEqual(["BLOCKED_BY_CLIENT", "BLOCKED_BY_RESPONSE", "ABORTED", "DNS", "PROXY_OR_TUNNEL", "CONNECTION", "TIMEOUT", "TLS", "TLS", "GENERIC", "OTHER", "OTHER", "OTHER"]);
  });

  it("buckets readiness and turns anything unexpected into a closed class or null", () => {
    const at = (dclEnd: unknown, now: unknown) => pageReadinessFrom("READ", { readyState: "complete", dclEnd, now }).sinceDomContentLoaded;
    expect([at(0, 50), at(100, 400), at(100, 1500), at(100, 4000), at(100, 9000), at(100, 20000), at(null, 1), at(500, 100), at("1", 2)])
      .toEqual(["NOT_REACHED", "LT_500MS", "LT_2S", "LT_5S", "LT_15S", "GE_15S", "UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE"]);
    expect(pageReadinessFrom("READ", { readyState: "prerender", styleSheets: -1, stylesheetLinks: 1, stylesheetLinksSettled: 3, fontsStatus: "x", titlePresent: "yes" }))
      .toEqual({ status: "READ", readyState: "OTHER", styleSheets: null, stylesheetLinks: 1, stylesheetLinksSettled: null, fontsStatus: "UNAVAILABLE", titlePresent: null, sinceDomContentLoaded: "UNAVAILABLE" });
    expect(pageReadinessFrom("READ", "not an object")).toMatchObject({ status: "READ_INVALID", readyState: null });
    expect(pageReadinessFrom("DEADLINE", { readyState: "complete" })).toEqual({ status: "DEADLINE", readyState: null, styleSheets: null, stylesheetLinks: null,
      stylesheetLinksSettled: null, fontsStatus: null, titlePresent: null, sinceDomContentLoaded: null });
  });

  it("no URL, host, path, query, error text, console text or page text can enter the block", () => {
    const SENTINELS = ["secret-host", "SENTINELPATH", "SENTINELQ", "SENTINELERR", "SENTINELCONSOLE", "SENTINELTITLE", "SENTINELFONT", "SENTINELSTATE", "site.test"];
    const page = fakePage();
    const observer = attachBrowserResourceObserver(page as never, SITE);
    finish(page, request(`${SITE}/SENTINELPATH?q=SENTINELQ`, "document", { navigation: true }), 200);
    fail(page, request("https://secret-host.example/SENTINELPATH.css?q=SENTINELQ", "stylesheet", { errorText: "net::ERR_FAILED at https://secret-host.example/SENTINELERR" }));
    finish(page, request("https://secret-host.example/x", "SENTINELTYPE-https://secret-host.example", {}), 200);
    page.emit("pageerror", new Error("SENTINELERR at https://secret-host.example"));
    page.emit("console", { type: () => "error", text: () => "SENTINELCONSOLE https://secret-host.example" });
    const readiness = pageReadinessFrom("READ", { readyState: "SENTINELSTATE https://secret-host.example", styleSheets: "3", stylesheetLinks: 1, stylesheetLinksSettled: 1,
      fontsStatus: "SENTINELFONT", titlePresent: "SENTINELTITLE", dclEnd: "https://secret-host.example", now: 1 });
    const json = JSON.stringify(observer.observation(readiness));
    for (const sentinel of SENTINELS) expect(json).not.toContain(sentinel);
    expect(json).not.toMatch(/https?:|\/\/|\?/u);
    expect(validateBrowserResourceObservation(JSON.parse(json))).toBe(true);
    // The block's only strings are the schema and closed class names.
    const strings: string[] = []; JSON.parse(json, (_key, value) => { if (typeof value === "string") strings.push(value); return value; });
    for (const value of strings) expect(value === BROWSER_RESOURCE_OBSERVATION_SCHEMA || /^[A-Za-z0-9_]{1,24}$/u.test(value), value).toBe(true);
  });

  it("the closed validator refuses extra keys, unknown classes, unsorted or duplicate rows and inconsistent readiness", () => {
    const page = fakePage();
    const observer = attachBrowserResourceObserver(page as never, SITE);
    finish(page, request(`${SITE}/`, "document", { navigation: true }), 200);
    fail(page, request("https://cdn.example/a.css", "stylesheet", { errorText: "net::ERR_ABORTED" }));
    const good = JSON.parse(JSON.stringify(observer.observation(READ)));
    expect(validateBrowserResourceObservation(good)).toBe(true);
    const rows = good.requests.all.rows;
    const withRows = (r: unknown[]) => ({ ...good, requests: { ...good.requests, all: { ...good.requests.all, rows: r } } });
    const variants = [
      { ...good, extra: 1 }, { ...good, schema: "browser-resource-observation/v0" }, { ...good, observedFrom: "PAGE_OPEN" }, { ...good, pageErrors: -1 }, { ...good, consoleErrors: "1" },
      { ...good, requests: { ...good.requests, hosts: [] } }, { ...good, requests: { ...good.requests, untracked: 1.5 } },
      withRows([{ ...rows[0], url: "https://site.test/" }, rows[1]]), withRows([{ ...rows[0], resourceType: "beacon" }, rows[1]]),
      withRows([{ ...rows[0], origin: "site.test" }, rows[1]]), withRows([{ ...rows[0], outcome: "200" }, rows[1]]),
      withRows([{ ...rows[0], outcome: "PENDING", failureClass: "ABORTED" }, rows[1]]), withRows([{ ...rows[0], failureClass: "SENTINEL" }, rows[1]]), withRows([rows[0], { ...rows[1], failureClass: null }]), withRows([rows[0], { ...rows[1], failureClass: "net::ERR_ABORTED" }]),
      withRows([rows[1], rows[0]]), withRows([rows[0], rows[0]]), withRows([{ ...rows[0], count: 0 }]), withRows([{ ...rows[0], count: 2_000_000 }]),
      withRows(Array.from({ length: 65 }, () => rows[0])),
      { ...good, readiness: { ...good.readiness, title: "x" } }, { ...good, readiness: { ...good.readiness, readyState: "complete" } },
      { ...good, readiness: { ...good.readiness, stylesheetLinksSettled: 3 } }, { ...good, readiness: { ...good.readiness, sinceDomContentLoaded: 120 } },
      { ...good, readiness: { ...good.readiness, status: "DEADLINE" } }, { ...good, readiness: { ...good.readiness, titlePresent: "t" } },
    ];
    for (const v of variants) expect(validateBrowserResourceObservation(v), JSON.stringify(v).slice(0, 100)).toBe(false);
  });

  it("listener errors are swallowed and counted; a page without listeners or with a throwing off() never throws", () => {
    const page = fakePage();
    const observer = attachBrowserResourceObserver(page as never, SITE);
    const hostile = { url: () => { throw new Error("url"); }, resourceType: () => { throw new Error("type"); }, isNavigationRequest: () => { throw new Error("nav"); }, frame: () => mainFrame, failure: () => { throw new Error("failure"); } };
    expect(() => page.emit("request", hostile)).not.toThrow();
    expect(() => page.emit("response", { request: () => { throw new Error("request"); }, status: () => 200 })).not.toThrow();
    expect(() => page.emit("console", { type: () => { throw new Error("console"); } })).not.toThrow();
    // A request whose failure() throws still settles as FAILED/OTHER.
    const req = request(`${SITE}/x.css`, "stylesheet"); page.emit("request", req);
    expect(() => page.emit("requestfailed", { ...req, failure: () => { throw new Error("f"); } })).not.toThrow();   // not the tracked object: ignored
    page.emit("requestfailed", Object.assign(req, { failure: () => { throw new Error("f"); } }));
    const block = observer.observation(READ);
    expect(block.listenerErrors).toBe(3);
    expect(block.requests.all.rows).toEqual([row("stylesheet", "SAME_ORIGIN", "FAILED", 1, "OTHER")]);
    expect(validateBrowserResourceObservation(JSON.parse(JSON.stringify(block)))).toBe(true);
    for (const bad of [null, undefined, {}, { on: () => { throw new Error("on"); } }]) {
      const inert = attachBrowserResourceObserver(bad as never, SITE);
      expect(validateBrowserResourceObservation(JSON.parse(JSON.stringify(inert.observation(READ))))).toBe(true);
      expect(() => inert.detach()).not.toThrow();
    }
    const offThrows = Object.assign(fakePage(), { off: () => { throw new Error("off"); } });
    expect(() => attachBrowserResourceObserver(offThrows as never, SITE).detach()).not.toThrow();
  });
});
