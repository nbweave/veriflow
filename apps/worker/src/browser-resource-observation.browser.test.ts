import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { attachBrowserResourceObserver, pageReadinessFrom, readPageReadiness, validateBrowserResourceObservation } from "./browser-resource-observation";

/**
 * Root3498 M2 in real Chromium: the observer's event semantics and the serialized readiness read. Every request is answered
 * by the test context's own route at https://site.test (a cross-origin asset is aborted the way the worker's network policy
 * aborts, "blockedbyclient"), so nothing reaches any network. Synthetic content only.
 */
const SITE = "https://site.test";
let browser: Browser;
beforeAll(async () => {
  const executablePath = process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE || undefined;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
});
afterAll(async () => { await browser?.close(); });

const DOC = `<!doctype html><html><head><meta charset="utf-8"><title>Fixture</title>
<link rel="stylesheet" href="/ok.css"><link rel="stylesheet" href="https://cdn.example/blocked.css"><link rel="stylesheet" href="/missing.css">
</head><body><p>fixture</p><img src="/missing.png"><script>console.error("synthetic console error"); setTimeout(() => { throw new Error("synthetic page error"); }, 0);</script></body></html>`;

describe("Root3498 M2 resource observation (real Chromium)", () => {
  it("counts real request outcomes, page and console errors, and reads readiness through a serialized evaluate", async () => {
    const context = await browser.newContext();
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== SITE) return route.abort("blockedbyclient");
        if (url.pathname === "/") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: DOC });
        if (url.pathname === "/ok.css") return route.fulfill({ status: 200, contentType: "text/css", body: "body{color:#123}" });
        return route.fulfill({ status: 404, contentType: "text/plain", body: "nf" });
      });
      const page = await context.newPage();
      const observer = attachBrowserResourceObserver(page, SITE);
      await page.goto(`${SITE}/`, { waitUntil: "load" });
      await page.waitForTimeout(100);
      const raw = await page.evaluate(readPageReadiness);
      const block = JSON.parse(JSON.stringify(observer.observation(pageReadinessFrom("READ", raw))));
      observer.detach();
      expect(validateBrowserResourceObservation(block)).toBe(true);
      const count = (resourceType: string, origin: string, outcome: string, failureClass: string | null = null) =>
        block.requests.currentDocument.rows.find((r: any) => r.resourceType === resourceType && r.origin === origin && r.outcome === outcome && r.failureClass === failureClass)?.count ?? 0;
      expect(count("document", "SAME_ORIGIN", "2XX")).toBe(1);
      expect(count("stylesheet", "SAME_ORIGIN", "2XX")).toBe(1);
      // Chromium aborts a 404 stylesheet after its response: the status class stays, with the failure class.
      expect(count("stylesheet", "SAME_ORIGIN", "4XX", "ABORTED")).toBe(1);
      expect(count("stylesheet", "CROSS_ORIGIN", "FAILED", "BLOCKED_BY_CLIENT")).toBe(1);
      expect(count("image", "SAME_ORIGIN", "4XX")).toBe(1);
      expect(block.requests.currentDocument.rows.reduce((n: number, r: any) => n + r.count, 0)).toBe(5);
      // consoleErrors includes Chromium's own resource-load error lines besides the page's console.error.
      expect(block).toMatchObject({ mainFrameNavigations: 1, pageErrors: 1, listenerErrors: 0 });
      expect(block.consoleErrors).toBeGreaterThanOrEqual(1);
      // Every link has settled (a failed load also gets a sheet object); success or failure is in the rows above.
      expect(block.readiness).toMatchObject({ status: "READ", readyState: "COMPLETE", stylesheetLinks: 3, stylesheetLinksSettled: 3, titlePresent: true });
      expect(["LT_500MS", "LT_2S"]).toContain(block.readiness.sinceDomContentLoaded);
      expect(["LOADING", "LOADED"]).toContain(block.readiness.fontsStatus);
      expect(JSON.stringify(block)).not.toMatch(/site\.test|cdn\.example|synthetic|missing|https?:/u);
    } finally { await context.close(); }
  });

  it("a capture at DOMContentLoaded with a stylesheet still loading shows it pending and not settled", async () => {
    const context = await browser.newContext();
    let release: () => void = () => undefined; const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html><head><title></title><link rel="stylesheet" href="/slow.css"></head><body><p>x</p></body></html>` });
        await held;
        return route.fulfill({ status: 200, contentType: "text/css", body: "p{color:#123}" }).catch(() => undefined);
      });
      const page = await context.newPage();
      const observer = attachBrowserResourceObserver(page, SITE);
      await page.goto(`${SITE}/`, { waitUntil: "domcontentloaded" });
      const block = JSON.parse(JSON.stringify(observer.observation(pageReadinessFrom("READ", await page.evaluate(readPageReadiness)))));
      observer.detach();
      expect(validateBrowserResourceObservation(block)).toBe(true);
      expect(block.requests.currentDocument.rows).toContainEqual({ resourceType: "stylesheet", origin: "SAME_ORIGIN", outcome: "PENDING", failureClass: null, count: 1 });
      expect(block.readiness).toMatchObject({ status: "READ", stylesheetLinks: 1, stylesheetLinksSettled: 0, titlePresent: false });
      expect(["LOADING", "INTERACTIVE"]).toContain(block.readiness.readyState);
    } finally { release(); await context.close(); }
  });
});
