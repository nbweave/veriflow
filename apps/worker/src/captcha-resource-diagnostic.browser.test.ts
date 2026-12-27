import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { captureCaptchaResourceDiagnostic, type CaptchaResourceDiagnosticScope } from "./captcha-resource-diagnostic";

describe("resource diagnostic real Chromium with local responses only", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser?.close(); });

  it.each(["capture", "post", "redirect"])("enforces the passive contract for %s", async (variant) => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-resource-browser-"));
    const context = await browser.newContext({ serviceWorkers: "block", offline: true });
    const script = "function captchaVerifyContract() { return 'fixture-only'; }";
    const reached: string[] = [];
    try {
      // Registered first: diagnostic fallback reaches only this local fixture.
      // Offline context additionally prevents accidental real network egress.
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url()); reached.push(`${route.request().method()} ${url.pathname}`);
        if (url.pathname === "/register") {
          if (variant === "redirect") return route.fulfill({ status: 302, headers: { location: "https://site.test/redirect-target" } });
          return route.fulfill({ contentType: "text/html", body: variant === "post"
            ? "<script>fetch('/unsafe',{method:'POST',body:'fixture-only'}).catch(()=>{});</script>"
            : '<script src="https://static.site.test/plugins/captcha/captcha.js"></script>' });
        }
        if (url.pathname === "/plugins/captcha/captcha.js") return route.fulfill({ contentType: "application/javascript", body: script });
        return route.fulfill({ contentType: "text/plain", body: "unexpected fixture request" });
      });
      const page = await context.newPage();
      const scope: CaptchaResourceDiagnosticScope = { path: "/plugins/captcha/captcha.js", canonicalOrigin: "https://site.test", entryUrl: "https://site.test/register", workHash: "a".repeat(64), authorityHash: "b".repeat(64), generation: 1, release: "c".repeat(40), artifactsDir: directory, deadlineAt: Date.now() + 10_000 };
      const result = await captureCaptchaResourceDiagnostic(page, scope, (deadlineAt) => page.goto(scope.entryUrl, { waitUntil: "domcontentloaded", timeout: Math.max(1, deadlineAt - Date.now()) }), new AbortController().signal);
      if (variant === "capture") {
        expect(result).toMatch(/^captcha-resource:[a-f0-9]{64}$/);
        const [folder] = await readdir(directory);
        expect(await readFile(join(directory, folder!, "resource.js"), "utf8")).toBe(script);
        expect(reached).toEqual(["GET /register", "GET /plugins/captcha/captcha.js"]);
      } else {
        expect(result).toBe(variant === "redirect" ? "captcha-resource:redirect-blocked" : "captcha-resource:request-blocked");
        expect(reached).toEqual(["GET /register"]);
        expect(await readdir(directory)).toEqual([]);
      }
      expect(page.isClosed()).toBe(true);
    } finally { await context.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it("aborts a real redirect before a reachable loopback destination receives any request", async () => {
    let destinationRequests = 0;
    const server = createServer((_request, response) => { destinationRequests++; response.end("local redirect target"); });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("LOCAL_FIXTURE_INVALID");
    const destination = `http://127.0.0.1:${address.port}/redirect-target`;
    const root = await mkdtemp(join(tmpdir(), "veriflow-redirect-browser-"));
    const contexts = [];
    try {
      // Control: the destination is reachable and would receive the redirect.
      const control = await browser.newContext({ serviceWorkers: "block" }); contexts.push(control);
      await control.route("**/*", (route) => route.request().url() === "https://site.test/register"
        ? route.fulfill({ status: 302, headers: { location: destination } }) : route.abort());
      const controlPage = await control.newPage();
      await controlPage.goto("https://site.test/register", { waitUntil: "domcontentloaded" });
      expect(destinationRequests).toBe(1); await control.close(); destinationRequests = 0;

      const context = await browser.newContext({ serviceWorkers: "block" }); contexts.push(context);
      await context.route("**/*", (route) => route.request().url() === "https://site.test/register"
        ? route.fulfill({ status: 302, headers: { location: destination } }) : route.abort());
      const page = await context.newPage(); const requested: string[] = [];
      page.on("request", (request) => requested.push(request.url()));
      const scope: CaptchaResourceDiagnosticScope = { path: "/plugins/captcha/captcha.js", canonicalOrigin: "https://site.test", entryUrl: "https://site.test/register", workHash: "a".repeat(64), authorityHash: "b".repeat(64), generation: 1, release: "c".repeat(40), artifactsDir: root, deadlineAt: Date.now() + 10_000 };
      const result = await captureCaptchaResourceDiagnostic(page, scope, (deadlineAt) => page.goto(scope.entryUrl, { waitUntil: "domcontentloaded", timeout: Math.max(1, deadlineAt - Date.now()) }), new AbortController().signal);
      expect(result).toBe("captcha-resource:redirect-blocked");
      expect(destinationRequests).toBe(0); expect(requested).toEqual([scope.entryUrl]);
      expect(await readdir(root)).toEqual([]);
    } finally {
      for (const context of contexts) await context.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
