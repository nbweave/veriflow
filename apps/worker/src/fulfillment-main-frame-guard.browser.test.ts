import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type CDPSession, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BrowserExecutionCommand } from "@veriflow/shared";
import type { BrowserPool } from "./browser-pool";
import { WorkerBrowserExecutionAdapter } from "./browser-execution-adapter";
import { BrowserExecutionPreflightDeadlineError, BrowserExecutionPreflightError, isPermanentBrowserExecutionPreflightError } from "./browser-execution-preflight";
import { installMainFrameGuard, MAIN_FRAME_GUARD_FAILED, MAIN_FRAME_GUARD_MAX_REDIRECTS, mainFrameGuardFor, type MainFrameGuard } from "./fulfillment-main-frame-guard";

/**
 * installMainFrameGuard, called directly, in a real Chromium against real server-side redirects. Every origin is a
 * task-owned HTTPS server on 127.0.0.1 (another origin is another port, never another address), and every server
 * counts the HTTP requests that reach it: the claim under test is that a forbidden destination receives NONE.
 *
 * TLS: the browser trusts exactly one ephemeral certificate, by its SPKI hash (--ignore-certificate-errors-spki-list
 * at launch); no context sets ignoreHTTPSErrors. A server presenting a second, untrusted certificate is refused by
 * Chromium itself, which shows that the guard leaves TLS validation to the browser.
 *
 * Runtime-integrated guard cases (withPage, gotoDirect, the magic-link navigation) belong to the runtime's own tests.
 */
const SENTINEL = "fixture-sentinel-main-frame";
const REDIRECT_INVALID = "FULFILLMENT_NAVIGATION_REDIRECT_INVALID";
const HOP_UNRESOLVED = "FULFILLMENT_NAVIGATION_HOP_UNRESOLVED";

type Hit = { method: string; path: string; cookie: string };

describe("main-frame guard against real redirects, popups and page navigations", () => {
  let browser: Browser;
  let directory: string;
  const servers: Server[] = [];
  const cross: Hit[] = [];
  const downgrade: Hit[] = [];
  const untrusted: Hit[] = [];
  const site: Hit[] = [];
  let canonical = "";
  let crossOrigin = "";
  let untrustedOrigin = "";
  let downgradePort = 0;

  const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    resolve(typeof address === "object" && address ? address.port : 0);
  }));
  const body = (request: IncomingMessage) => new Promise<string>((resolve) => {
    let text = ""; request.on("data", (chunk) => { text += chunk; }); request.on("end", () => resolve(text));
  });
  const record = async (hits: Hit[], request: IncomingMessage) => {
    const text = await body(request);
    hits.push({ method: request.method ?? "", path: new URL(request.url ?? "/", "https://127.0.0.1").pathname, cookie: request.headers.cookie ?? "" });
    return text;
  };
  const siteHits = (path: string) => site.filter((hit) => hit.path === path).length;
  const certificate = (name: string) => {
    // Ephemeral loopback-only certificates, not application credentials.
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(directory, `${name}-key.pem`), "-out", join(directory, `${name}-cert.pem`)], { stdio: "ignore" });
  };
  const spkiHash = (name: string) => execFileSync("sh", ["-c",
    `openssl x509 -in "$1" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`, "spki", join(directory, `${name}-cert.pem`)]).toString().trim();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "main-frame-guard-"));
    certificate("trusted");
    certificate("untrusted");
    const tls = { key: await readFile(join(directory, "trusted-key.pem")), cert: await readFile(join(directory, "trusted-cert.pem")) };
    const untrustedTls = { key: await readFile(join(directory, "untrusted-key.pem")), cert: await readFile(join(directory, "untrusted-cert.pem")) };
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${spkiHash("trusted")}`] });

    const crossServer = createHttpsServer(tls, async (request, response) => { await record(cross, request); response.setHeader("content-type", "text/html"); response.end("<p>forbidden</p>"); });
    crossOrigin = `https://127.0.0.1:${await listen(crossServer)}`;
    const downgradeServer = createServer(async (request, response) => { await record(downgrade, request); response.end("forbidden"); });
    downgradePort = await listen(downgradeServer);
    const untrustedServer = createHttpsServer(untrustedTls, async (request, response) => { await record(untrusted, request); response.setHeader("content-type", "text/html"); response.end("<p>untrusted</p>"); });
    untrustedOrigin = `https://127.0.0.1:${await listen(untrustedServer)}`;

    const siteServer = createHttpsServer(tls, async (request, response) => {
      const text = await record(site, request);
      const url = new URL(request.url ?? "/", "https://127.0.0.1");
      const redirect = (location: string, status = 302, headers: Record<string, string> = {}) => { response.writeHead(status, { location, ...headers }); response.end(); };
      const html = (markup: string) => { response.setHeader("content-type", "text/html"); response.end(`<html><body>${markup}</body></html>`); };
      const chain = /^\/(chain|formchain)\/(\d+)$/u.exec(url.pathname);
      if (chain) {
        const left = Number(chain[2]);
        if (left > 0) return redirect(`/${chain[1]}/${left - 1}`);
        // A form whose action redirects 5 times: a POST is a new navigation, so its hops count from zero.
        return html(chain[1] === "formchain" ? `<form id="f" method="post" action="/chain/5"><input name="a" value="b"></form>` : "<p>chain end</p>");
      }
      switch (url.pathname) {
        case "/r-cross": return redirect(`${crossOrigin}/landed?token=${SENTINEL}`);
        case "/r-down": return redirect(`http://127.0.0.1:${downgradePort}/landed?token=${SENTINEL}`);
        case "/r-cred": return redirect(`${canonical.replace("https://", `https://user:${SENTINEL}@`)}/landing`);
        case "/r-2hop": return redirect("/r-cross");
        case "/r-untrusted": return redirect(`${untrustedOrigin}/landed?token=${SENTINEL}`);
        case "/r-same": return redirect("/landing", 302, { "set-cookie": "guard_session=verified; Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax" });
        case "/loop": return redirect("/loop");
        case "/malformed": return redirect("https://[::1");
        case "/scheme-relative": return redirect(`//127.0.0.1:${new URL(crossOrigin).port}/scheme-relative`);
        case "/post-307-cross": return redirect(`${crossOrigin}/posted`, 307);
        case "/post-303-same": return redirect("/landing", 303);
        case "/post-307-same": return redirect("/echo", 307);
        case "/slow": return redirect("/slow-target");
        case "/policy-hop": return redirect("/policy-target");
        case "/echo": response.setHeader("content-type", "text/plain"); response.end(`${request.method} ${text}`); return;
        case "/landing": return html(`<p>landing cookie=${(request.headers.cookie ?? "").split(/;\s*/u).includes("guard_session=verified") ? "session" : "none"}</p>`);
        case "/form": return html(`<form id="f" method="post" action="${url.searchParams.get("to")}"><input name="secret" value="${SENTINEL}"></form>`);
        case "/meta": return html(`<meta http-equiv="refresh" content="0;url=${crossOrigin}/meta-landed?token=${SENTINEL}">`);
        case "/js": return html(`<script>location.href = ${JSON.stringify(`${crossOrigin}/js-landed?token=${SENTINEL}`)};</script>`);
        case "/popups": return html(`<form id="pf" method="post" target="_blank" action="${crossOrigin}/posted-popup"><input name="secret" value="${SENTINEL}"></form>
          <a id="noopener" target="_blank" rel="noopener" href="${crossOrigin}/noopener">n</a><iframe id="fr" src="/frame"></iframe>`);
        case "/xframe": return html(`<iframe src="${crossOrigin}/framed"></iframe>`);
        default: return html("<p>ok</p>");
      }
    });
    canonical = `https://127.0.0.1:${await listen(siteServer)}`;
    servers.push(crossServer, downgradeServer, untrustedServer, siteServer);
  });

  afterAll(async () => {
    await browser?.close();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  // The pool's context options that matter here (BrowserPool.createLease): no downloads, service workers blocked.
  const newContext = () => browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });

  type Guarded = { context: BrowserContext; page: Page; guard: MainFrameGuard; blocked: Error[]; policyHops: string[]; preflightHops: string[] };
  async function guarded<T>(work: (guarded: Guarded) => Promise<T>, options: {
    canonicalOrigin?: string;
    requestPolicy?: (url: string) => Promise<string | null>;
    assertAllowed?: (url: string) => Promise<unknown>;
    before?: (context: BrowserContext, page: Page) => Promise<void>;
  } = {}) {
    const context = await newContext();
    try {
      const page = await context.newPage();
      await options.before?.(context, page);
      const blocked: Error[] = []; const policyHops: string[] = []; const preflightHops: string[] = [];
      const guard = await installMainFrameGuard(context, page, {
        canonicalOrigin: options.canonicalOrigin ?? canonical,
        requestPolicy: async (url) => { policyHops.push(new URL(url).pathname); return options.requestPolicy ? options.requestPolicy(url) : null; },
        assertAllowed: async (url) => { preflightHops.push(new URL(url).pathname); return options.assertAllowed?.(url); },
        onBlocked: (error) => { blocked.push(error); },
      });
      const result = await work({ context, page, guard, blocked, policyHops, preflightHops });
      // Every refusal is a fixed code: no URL, token or credential reaches the caller.
      for (const error of blocked) expect(error.message).not.toContain(SENTINEL);
      return result;
    } finally {
      await context.close();
    }
  }
  const settle = (page: Page, ms = 700) => page.waitForTimeout(ms).catch(() => undefined);
  const goto = (page: Page, url: string) => page.goto(url, { waitUntil: "domcontentloaded", timeout: 10_000 }).then((response) => response?.status() ?? null, () => null);
  const submit = async (page: Page, to: string) => {
    await page.goto(`${canonical}/form?to=${encodeURIComponent(to)}`);
    await Promise.all([page.waitForNavigation({ timeout: 10_000 }).catch(() => undefined), page.evaluate(() => (document.getElementById("f") as HTMLFormElement).submit())]);
    await settle(page, 300);
  };
  const capturingSession = (context: BrowserContext) => {
    const captured: { session: CDPSession | null } = { session: null };
    const wrapped = {
      route: context.route.bind(context),
      newCDPSession: async (target: Page) => { captured.session = await context.newCDPSession(target); return captured.session; },
    } as unknown as BrowserContext;
    return { wrapped, captured };
  };

  describe("forbidden destinations receive no request", () => {
    it.each([
      ["a cross-origin redirect (another port)", "/r-cross", () => cross],
      ["an HTTPS-to-HTTP downgrade", "/r-down", () => downgrade],
      ["a same-origin hop that then leaves the origin (two-hop escape)", "/r-2hop", () => cross],
    ] as const)("refuses %s at the hop", async (_label, path, hits) => {
      const before = hits().length;
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${canonical}${path}?token=${SENTINEL}`)).toBeNull();
        expect(guard.refusals).toBe(1);
        expect(blocked.map((error) => error.message)).toEqual([REDIRECT_INVALID]);
        expect(isPermanentBrowserExecutionPreflightError(blocked[0] as BrowserExecutionPreflightError)).toBe(true);
        expect(guard.failed).toBe(false);
      });
      expect(hits().length - before).toBe(0);
    });

    it("refuses a redirect carrying credentials before the canonical origin is asked again", async () => {
      const before = siteHits("/landing");
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${canonical}/r-cred`)).toBeNull();
        expect(guard.refusals).toBe(1);
        expect(blocked.map((error) => error.message)).toEqual([REDIRECT_INVALID]);
      });
      expect(siteHits("/landing") - before).toBe(0);
    });

    it.each([
      ["another origin", () => `${crossOrigin}/direct?token=${SENTINEL}`, () => cross],
      ["plain http", () => `http://127.0.0.1:${downgradePort}/direct?token=${SENTINEL}`, () => downgrade],
      ["credentials", () => `${canonical.replace("https://", `https://user:${SENTINEL}@`)}/direct-cred`, () => site],
    ] as const)("refuses the first request of a navigation to %s", async (_label, target, hits) => {
      const before = hits().length;
      await guarded(async ({ page, guard, policyHops, preflightHops }) => {
        expect(await goto(page, target())).toBeNull();
        expect(guard.refusals).toBe(1);
        // The first request's policy and preflight belong to the caller's page route; the guard asks neither.
        expect(policyHops).toEqual([]);
        expect(preflightHops).toEqual([]);
      });
      expect(hits().length - before).toBe(0);
    });

    it("refuses a POST whose 307 would re-send its body to another origin", async () => {
      const before = cross.length;
      await guarded(async ({ page, guard }) => {
        await submit(page, "/post-307-cross");
        expect(guard.refusals).toBe(1);
      });
      expect(cross.length - before).toBe(0);
    });

    it.each([["a meta refresh", "/meta"], ["a JavaScript location change", "/js"]] as const)("refuses %s to another origin", async (_label, path) => {
      const before = cross.length;
      await guarded(async ({ page, guard }) => {
        await goto(page, `${canonical}${path}`);
        await settle(page, 1_000);
        expect(guard.refusals).toBeGreaterThanOrEqual(1);
      });
      expect(cross.length - before).toBe(0);
    });

    it.each([
      ["window.open to a same-origin URL that redirects away", (page: Page) => page.evaluate((url) => { window.open(url); }, `${canonical}/r-cross`)],
      ["window.open straight to another origin", (page: Page) => page.evaluate((url) => { window.open(url); }, `${crossOrigin}/direct`)],
      ["a POST form with target=_blank", (page: Page) => page.evaluate(() => (document.getElementById("pf") as HTMLFormElement).submit())],
      ["a rel=noopener target=_blank link", (page: Page) => page.click("#noopener")],
      ["window.open with noopener", (page: Page) => page.evaluate((url) => { window.open(url, "_blank", "noopener"); }, `${crossOrigin}/noopener-open`)],
      ["window.open from a subframe", (page: Page) => page.frameLocator("#fr").locator("body").evaluate((_body, url) => { window.open(url); }, `${crossOrigin}/from-frame`)],
      ["about:blank, then a location change", (page: Page) => page.evaluate((url) => { const opened = window.open("about:blank"); if (opened) opened.location.href = url; }, `${crossOrigin}/assigned`)],
    ] as const)("aborts and counts the first request of a popup: %s", async (_label, trigger) => {
      const crossBefore = cross.length;
      const siteBefore = siteHits("/r-cross");
      await guarded(async ({ context, page, guard }) => {
        await goto(page, `${canonical}/popups`);
        const opened = context.waitForEvent("page", { timeout: 5_000 }).catch(() => null);
        await trigger(page);
        expect(await opened).not.toBeNull();
        await settle(page, 800);
        expect(guard.popupsBlocked).toBeGreaterThanOrEqual(1);
        expect(guard.refusals).toBe(0);
        expect(guard.failed).toBe(false);
      });
      expect(cross.length - crossBefore).toBe(0);
      expect(siteHits("/r-cross") - siteBefore).toBe(0);
    });
  });

  describe("TLS stays the browser's own", () => {
    it("lets Chromium refuse an untrusted certificate on the canonical origin: the server sees no request", async () => {
      const before = untrusted.length;
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${untrustedOrigin}/landing?token=${SENTINEL}`)).toBeNull();
        // The guard allowed the request (right origin); the browser's certificate check refused it.
        expect(guard.refusals).toBe(0);
        expect(blocked).toEqual([]);
        expect(guard.failed).toBe(false);
      }, { canonicalOrigin: untrustedOrigin });
      expect(untrusted.length - before).toBe(0);
    });

    it("refuses a redirect to an untrusted-certificate origin before any TLS is attempted for it", async () => {
      const before = untrusted.length;
      await guarded(async ({ page, guard }) => {
        expect(await goto(page, `${canonical}/r-untrusted`)).toBeNull();
        expect(guard.refusals).toBe(1);
      });
      expect(untrusted.length - before).toBe(0);
    });

    it("control: the trusted certificate is accepted without ignoreHTTPSErrors", async () => {
      await guarded(async ({ page }) => {
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
      });
    });
  });

  describe("redirect hop accounting", () => {
    it("follows exactly the hop limit, checking each hop, and refuses one hop more before it is sent", async () => {
      expect(MAIN_FRAME_GUARD_MAX_REDIRECTS).toBe(5);
      await guarded(async ({ page, guard, policyHops, preflightHops }) => {
        expect(await goto(page, `${canonical}/chain/5`)).toBe(200);
        expect(policyHops).toEqual(["/chain/4", "/chain/3", "/chain/2", "/chain/1", "/chain/0"]);
        expect(preflightHops).toEqual(policyHops);
        expect(guard.refusals).toBe(0);
      });
      const endBefore = siteHits("/chain/0");
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${canonical}/chain/6`)).toBeNull();
        expect(guard.refusals).toBe(1);
        expect(blocked.map((error) => error.message)).toEqual([REDIRECT_INVALID]);
      });
      // The sixth hop would have been /chain/0: it was never requested.
      expect(siteHits("/chain/0") - endBefore).toBe(0);
    });

    it("refuses an endless same-origin redirect after the limit", async () => {
      const before = siteHits("/loop");
      await guarded(async ({ page, guard, preflightHops }) => {
        expect(await goto(page, `${canonical}/loop`)).toBeNull();
        expect(guard.refusals).toBe(1);
        expect(preflightHops).toHaveLength(5);
      });
      // The first request and five hops, never a sixth.
      expect(siteHits("/loop") - before).toBe(6);
    });

    it("starts every navigation at depth zero, a form POST after a redirected load included", async () => {
      await guarded(async ({ page, guard }) => {
        expect(await goto(page, `${canonical}/chain/5`)).toBe(200);
        expect(await goto(page, `${canonical}/chain/5`)).toBe(200);
        // Three hops to reach the form, then a POST whose action redirects five more times.
        expect(await goto(page, `${canonical}/formchain/3`)).toBe(200);
        await Promise.all([page.waitForNavigation({ timeout: 10_000 }), page.evaluate(() => (document.getElementById("f") as HTMLFormElement).submit())]);
        expect(new URL(page.url()).pathname).toBe("/chain/0");
        expect(guard.refusals).toBe(0);
      });
    });

    it.each([["a malformed Location", "/malformed"], ["a scheme-relative Location to another origin", "/scheme-relative"]] as const)("sends nothing for %s", async (_label, path) => {
      const before = cross.length;
      await guarded(async ({ page, preflightHops, policyHops }) => {
        expect(await goto(page, `${canonical}${path}`)).toBeNull();
        expect(preflightHops).toEqual([]);
        expect(policyHops).toEqual([]);
      });
      expect(cross.length - before).toBe(0);
    });
  });

  describe("browser semantics are preserved on allowed navigations", () => {
    it("follows a same-origin redirect with Set-Cookie and sends the cookie it set", async () => {
      const before = site.length;
      await guarded(async ({ page, guard, context }) => {
        expect(await goto(page, `${canonical}/r-same`)).toBe(200);
        expect(await page.locator("body").innerText()).toContain("landing cookie=session");
        expect((await context.cookies(canonical)).map((cookie) => cookie.name)).toContain("guard_session");
        expect(guard.refusals).toBe(0);
      });
      const landed = site.slice(before).filter((hit) => hit.path === "/landing");
      expect(landed).toHaveLength(1);
      expect(landed[0]!.cookie).toContain("guard_session=verified");
    });

    it("turns a POST answered by 303 into a GET", async () => {
      const before = site.length;
      await guarded(async ({ page }) => { await submit(page, "/post-303-same"); });
      const after = site.slice(before).filter((hit) => hit.path === "/post-303-same" || hit.path === "/landing");
      expect(after.map((hit) => `${hit.method} ${hit.path}`)).toEqual(["POST /post-303-same", "GET /landing"]);
    });

    it("keeps the method and body of a POST answered by a same-origin 307", async () => {
      await guarded(async ({ page }) => {
        await submit(page, "/post-307-same");
        expect(await page.locator("body").innerText()).toBe(`POST secret=${SENTINEL}`);
      });
    });
  });

  describe("the request policy and preflight run on each hop", () => {
    it("sends nothing to a hop the request policy refuses", async () => {
      const before = siteHits("/policy-target");
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${canonical}/policy-hop`)).toBeNull();
        expect(guard.refusals).toBe(1);
        expect(blocked.map((error) => error.message)).toEqual([REDIRECT_INVALID]);
      }, { requestPolicy: async (url) => new URL(url).pathname === "/policy-target" ? "browser_request_ip_not_public" : null });
      expect(siteHits("/policy-target") - before).toBe(0);
    });

    it("sends nothing to a hop preflight refuses, and reports the preflight error itself", async () => {
      const before = siteHits("/policy-target");
      const robots = new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
      await guarded(async ({ page, blocked }) => {
        expect(await goto(page, `${canonical}/policy-hop`)).toBeNull();
        expect(blocked).toEqual([robots]);
      }, { assertAllowed: async (url) => { if (new URL(url).pathname === "/policy-target") throw robots; } });
      expect(siteHits("/policy-target") - before).toBe(0);
    });

    it("refuses a hop whose host does not resolve with a transient code, not a permanent policy stop", async () => {
      const before = siteHits("/policy-target");
      await guarded(async ({ page, blocked, guard }) => {
        expect(await goto(page, `${canonical}/policy-hop`)).toBeNull();
        expect(blocked.map((error) => error.message)).toEqual([HOP_UNRESOLVED]);
        expect(blocked[0]).toBeInstanceOf(BrowserExecutionPreflightError);
        expect(isPermanentBrowserExecutionPreflightError(blocked[0] as BrowserExecutionPreflightError)).toBe(false);
        expect(guard.failed).toBe(false);
      }, { requestPolicy: async (url) => new URL(url).pathname === "/policy-target" ? "browser_request_dns_unresolved" : null });
      expect(siteHits("/policy-target") - before).toBe(0);
      // Every other refusal of a hop stays a permanent one.
      expect(isPermanentBrowserExecutionPreflightError(new BrowserExecutionPreflightError("POLICY_REJECTED", REDIRECT_INVALID))).toBe(true);
    });

    it("passes a preflight deadline through unchanged, without failing the guard", async () => {
      const deadline = new BrowserExecutionPreflightDeadlineError();
      await guarded(async ({ page, guard, blocked }) => {
        expect(await goto(page, `${canonical}/policy-hop`)).toBeNull();
        expect(blocked).toEqual([deadline]);
        expect(guard.failed).toBe(false);
      }, { assertAllowed: async (url) => { if (new URL(url).pathname === "/policy-target") throw deadline; } });
    });
  });

  describe("coexistence with Playwright routes", () => {
    it.each([
      ["installed before page and context routes", "after"],
      ["installed after page and context routes", "before"],
      ["with routes added and then all removed", "removed"],
    ] as const)("still refuses the hop when %s", async (_label, order) => {
      const before = cross.length;
      const addRoutes = async (context: BrowserContext, page: Page) => {
        await context.route("**/*", (route) => route.continue());
        await page.route("**/*", (route) => route.continue());
      };
      await guarded(async ({ context, page, guard }) => {
        if (order === "after") await addRoutes(context, page);
        if (order === "removed") { await addRoutes(context, page); await page.unrouteAll(); await context.unrouteAll(); }
        expect(await goto(page, `${canonical}/r-cross`)).toBeNull();
        expect(guard.refusals).toBe(1);
      }, order === "before" ? { before: addRoutes } : {});
      expect(cross.length - before).toBe(0);
    });

    it("leaves a context route installed before it running", async () => {
      let policyCalls = 0;
      await guarded(async ({ page }) => {
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
      }, { before: async (context) => { await context.route("**/*", async (route) => { policyCalls += 1; await route.continue(); }); } });
      expect(policyCalls).toBeGreaterThanOrEqual(1);
    });
  });

  describe("fail closed", () => {
    it("registers itself for its page, and only for it", async () => {
      await guarded(async ({ context, page, guard }) => {
        expect(mainFrameGuardFor(page)).toBe(guard);
        expect(mainFrameGuardFor(await context.newPage())).toBeUndefined();
      });
    });

    it("refuses to install without a request policy, and closes the page", async () => {
      const context = await newContext();
      try {
        const page = await context.newPage();
        const error = await installMainFrameGuard(context, page, { canonicalOrigin: canonical, requestPolicy: undefined, assertAllowed: async () => undefined, onBlocked: () => undefined })
          .then(() => null, (caught: unknown) => caught as Error);
        expect(error).toBeInstanceOf(BrowserExecutionPreflightError);
        expect(error?.message).toBe(MAIN_FRAME_GUARD_FAILED);
        expect(page.isClosed()).toBe(true);
        expect(mainFrameGuardFor(page)).toBeUndefined();
      } finally { await context.close(); }
    });

    it("refuses to install when the CDP session cannot be attached", async () => {
      const context = await newContext();
      try {
        const page = await context.newPage();
        const attachFails = { route: context.route.bind(context), newCDPSession: async () => { throw new Error("attach failed"); } } as unknown as BrowserContext;
        const error = await installMainFrameGuard(attachFails, page, { canonicalOrigin: canonical, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: () => undefined })
          .then(() => null, (caught: unknown) => caught as Error);
        expect(error?.message).toBe(MAIN_FRAME_GUARD_FAILED);
        expect(page.isClosed()).toBe(true);
      } finally { await context.close(); }
    });

    it("refuses a second guarded page in the same context", async () => {
      await guarded(async ({ context }) => {
        const second = await context.newPage();
        const error = await installMainFrameGuard(context, second, { canonicalOrigin: canonical, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: () => undefined })
          .then(() => null, (caught: unknown) => caught as Error);
        expect(error?.message).toBe(MAIN_FRAME_GUARD_FAILED);
        expect(second.isClosed()).toBe(true);
      });
    });

    it("fails and closes the page at once when its session closes while the page is open", async () => {
      const context = await newContext();
      try {
        const page = await context.newPage();
        const { wrapped, captured } = capturingSession(context);
        const blocked: string[] = [];
        const guard = await installMainFrameGuard(wrapped, page, { canonicalOrigin: canonical, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: (error) => { blocked.push(error.message); } });
        await captured.session!.detach();
        expect(guard.failed).toBe(true);
        expect(blocked).toEqual([MAIN_FRAME_GUARD_FAILED]);
        await expect.poll(() => page.isClosed()).toBe(true);
        const before = siteHits("/landing");
        expect(await goto(page, `${canonical}/landing`)).toBeNull();
        expect(siteHits("/landing") - before).toBe(0);
      } finally { await context.close(); }
    });

    it("leaves no unguarded moment after its session closes: a redirect started right after reaches nothing", async () => {
      const context = await newContext();
      try {
        const page = await context.newPage();
        const { wrapped, captured } = capturingSession(context);
        await installMainFrameGuard(wrapped, page, { canonicalOrigin: canonical, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: () => undefined });
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
        const before = cross.length;
        await captured.session!.detach();
        // The page's own navigation, not the caller's: nothing checks guard.failed on this path.
        await page.evaluate(() => { location.href = "/r-cross"; }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(cross.length - before).toBe(0);
      } finally { await context.close(); }
    });

    it("ends without a failure when the task closes its own page", async () => {
      const context = await newContext();
      try {
        const page = await context.newPage();
        const blocked: string[] = [];
        const guard = await installMainFrameGuard(context, page, { canonicalOrigin: canonical, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: (error) => { blocked.push(error.message); } });
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
        await page.close({ runBeforeUnload: false });
        await expect.poll(() => guard.failed).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(blocked).toEqual([]);
      } finally { await context.close(); }
    });
  });

  describe("a paused request Chromium cancels is not a guard failure", () => {
    it("survives a hop held by a slow preflight while the page navigates elsewhere, and sends nothing to that hop", async () => {
      const before = siteHits("/slow-target");
      let release!: () => void; let entered!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      await guarded(async ({ page, guard }) => {
        const first = page.goto(`${canonical}/slow`, { timeout: 10_000 }).then(() => "resolved", () => "rejected");
        await waiting;
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
        release();
        expect(await first).toBe("rejected");
        await settle(page, 300);
        expect(guard.failed).toBe(false);
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
      }, { assertAllowed: async (url) => { if (new URL(url).pathname === "/slow-target") { entered(); await held; } } });
      expect(siteHits("/slow-target") - before).toBe(0);
    });

    it("survives a navigation that times out while its hop waits on preflight, and sends that hop only once allowed", async () => {
      const before = siteHits("/slow-target");
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await guarded(async ({ page, guard }) => {
        expect(await page.goto(`${canonical}/slow`, { timeout: 800 }).then(() => "resolved", () => "rejected")).toBe("rejected");
        // Playwright's timeout does not stop Chromium's navigation: the hop is still paused, and nothing was sent.
        expect(siteHits("/slow-target") - before).toBe(0);
        release();
        // Once preflight allows it, the (same-origin) hop proceeds as the browser's own request.
        await expect.poll(() => siteHits("/slow-target") - before).toBe(1);
        expect(guard.failed).toBe(false);
        expect(await goto(page, `${canonical}/landing`)).toBe(200);
      }, { assertAllowed: async (url) => { if (new URL(url).pathname === "/slow-target") await held; } });
    });
  });

  describe("isolation between contexts", () => {
    it("guards only its own page: concurrent contexts, one closed, and a fresh one afterwards", async () => {
      const other = await newContext();
      try {
        const otherPage = await other.newPage();
        const otherBlocked: string[] = [];
        // A second task on the same browser, whose canonical origin is the other one.
        const otherGuard = await installMainFrameGuard(other, otherPage, {
          canonicalOrigin: crossOrigin, requestPolicy: async () => null, assertAllowed: async () => undefined, onBlocked: (error) => { otherBlocked.push(error.message); },
        });
        const crossBefore = cross.length;
        await guarded(async ({ page, guard }) => {
          const [mine, theirs] = await Promise.all([goto(page, `${canonical}/r-cross`), goto(otherPage, `${crossOrigin}/their-page`)]);
          expect(mine).toBeNull();
          expect(theirs).toBe(200);
          expect(guard.refusals).toBe(1);
        });
        // This context is closed now; the other one is unaffected in both directions.
        expect(await goto(otherPage, `${crossOrigin}/still-theirs`)).toBe(200);
        expect(await goto(otherPage, `${canonical}/landing`)).toBeNull();
        expect(otherGuard.refusals).toBe(1);
        expect(otherBlocked).toEqual([REDIRECT_INVALID]);
        expect(cross.slice(crossBefore).map((hit) => hit.path)).toEqual(["/their-page", "/still-theirs"]);
      } finally { await other.close(); }

      // A fresh, unguarded context afterwards carries no rule from either: the redirect is followed (control).
      const fresh = await newContext();
      try {
        const before = cross.length;
        expect(await goto(await fresh.newPage(), `${canonical}/r-cross`)).toBe(200);
        expect(cross.length - before).toBe(1);
      } finally { await fresh.close(); }
    });
  });

  describe("documented limit", () => {
    it("does not govern subframe documents: a cross-origin iframe is loaded (left to the egress proxy)", async () => {
      const before = cross.length;
      await guarded(async ({ page, guard }) => {
        expect(await goto(page, `${canonical}/xframe`)).toBe(200);
        await settle(page, 800);
        expect(guard.refusals).toBe(0);
      });
      expect(cross.slice(before).map((hit) => hit.path)).toEqual(["/framed"]);
    });
  });

  describe("WorkerBrowserExecutionAdapter READONLY observation guard in real Chromium", () => {
    let adapterSite: Server;
    let adapterOther: Server;
    let adapterProxy: Server;
    let proxyUrl = "";
    const sockets = new Set<Socket>();
    const adapterSiteHits: string[] = [];
    const adapterOtherHits: string[] = [];
    const plainProxyRequests: string[] = [];
    const connects: string[] = [];

    beforeAll(async () => {
      const tls = { key: await readFile(join(directory, "trusted-key.pem")), cert: await readFile(join(directory, "trusted-cert.pem")) };
      const registerHtml = `<!doctype html><html><body><main><h1>Create account</h1><form method="post" action="/register"><label>Email<input type="email" name="email" autocomplete="email" required></label><label>Password<input type="password" name="password" autocomplete="new-password" required></label><button type="submit">Create account</button></form></main></body></html>`;
      adapterSite = createHttpsServer(tls, (request, response) => {
        const url = new URL(request.url ?? "/", "https://site.test");
        adapterSiteHits.push(url.pathname);
        if (url.pathname === "/register") {
          response.writeHead(200, { "content-type": "text/html" });
          response.end(registerHtml);
          return;
        }
        if (url.pathname === "/go-register") {
          response.writeHead(302, { location: "/register" });
          response.end();
          return;
        }
        if (url.pathname === "/go-cross") {
          response.writeHead(302, { location: `https://other.test/landed?token=${SENTINEL}` });
          response.end();
          return;
        }
        if (url.pathname === "/go-http") {
          response.writeHead(302, { location: `http://site.test/landed?token=${SENTINEL}` });
          response.end();
          return;
        }
        if (url.pathname === "/go-unresolved") {
          response.writeHead(302, { location: "/unresolved-target" });
          response.end();
          return;
        }
        if (url.pathname === "/unresolved-target") {
          response.writeHead(200, { "content-type": "text/html" });
          response.end(registerHtml);
          return;
        }
        response.writeHead(404);
        response.end();
      });
      adapterOther = createHttpsServer(tls, (request, response) => {
        adapterOtherHits.push(new URL(request.url ?? "/", "https://other.test").pathname);
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<p>forbidden</p>");
      });
      const sitePort = await listen(adapterSite);
      const otherPort = await listen(adapterOther);
      const ports: Record<string, number> = { "site.test:443": sitePort, "other.test:443": otherPort };
      adapterProxy = createServer((request, response) => {
        plainProxyRequests.push(String(request.url));
        response.writeHead(403);
        response.end();
      });
      adapterProxy.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
        const authority = String(request.url);
        connects.push(authority);
        const port = ports[authority];
        if (!port) {
          client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
        const upstream = connect(port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        for (const socket of [client, upstream]) {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
          socket.on("error", () => socket.destroy());
        }
      });
      proxyUrl = `http://127.0.0.1:${await listen(adapterProxy)}`;
    });

    afterAll(async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([adapterSite, adapterOther, adapterProxy].filter(Boolean).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    });

    function observeCommand(path: string, executionRef: string): BrowserExecutionCommand {
      const requestedAt = new Date(Date.now() - 1_000);
      const deadlineAt = new Date(requestedAt.getTime() + 30_000);
      return {
        schemaVersion: "browser-execution-command/v1",
        executionRef,
        operation: "OBSERVE_SAME_ORIGIN",
        siteId: "site-1",
        runId: "run-1",
        intentId: "intent-1",
        policyVersion: "policy-v1",
        requestedAt: requestedAt.toISOString(),
        deadlineAt: deadlineAt.toISOString(),
        contextGeneration: 1,
        capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "coordinator-1", leaseGeneration: 1 },
        target: { canonicalOrigin: "https://site.test", path },
      };
    }

    function adapterPool(policyOverride?: (url: string) => Promise<string | null>): BrowserPool {
      return {
        acquireContext: async (options?: BrowserContextOptions) => {
          const context = await browser.newContext({
            ...options,
            acceptDownloads: false,
            serviceWorkers: "block",
            proxy: { server: proxyUrl, bypass: "" },
            ignoreHTTPSErrors: true,
          });
          return {
            context,
            browserId: 1,
            requestPolicy: async (url: string) => {
              if (policyOverride) return policyOverride(url);
              const parsed = new URL(url);
              return parsed.protocol === "https:" && parsed.host === "site.test" && !parsed.username && !parsed.password
                ? null
                : "browser_request_not_allowed";
            },
            markBrowserError: () => undefined,
            release: async () => { await context.close(); },
          };
        },
      } as unknown as BrowserPool;
    }

    it("leaves allowed direct and 302 same-origin OBSERVE_SAME_ORIGIN navigations unchanged", async () => {
      const adapter = new WorkerBrowserExecutionAdapter(adapterPool(), { assertAllowed: async () => undefined });

      const direct = await adapter.execute(observeCommand("/register", "exec-direct"));
      expect(direct).toMatchObject({
        status: "SUCCEEDED",
        httpStatus: 200,
        pageState: {
          site: { canonicalHost: "site.test", location: { origin: "https://site.test", path: "/register", pathClass: "REGISTER" } },
          page: { kind: "REGISTRATION" },
        },
      });

      const hitsBeforeRedirect = adapterSiteHits.length;
      const redirected = await adapter.execute(observeCommand("/go-register", "exec-same-hop"));
      expect(redirected).toMatchObject({
        status: "SUCCEEDED",
        httpStatus: 200,
        pageState: {
          site: { canonicalHost: "site.test", location: { origin: "https://site.test", path: "/register", pathClass: "REGISTER" } },
          page: { kind: "REGISTRATION" },
        },
      });
      expect(adapterSiteHits.slice(hitsBeforeRedirect)).toEqual(["/go-register", "/register"]);
    });

    it("blocks disallowed cross-origin and HTTP-downgrade 302 redirect hops cleanly before Chromium sends them", async () => {
      const adapter = new WorkerBrowserExecutionAdapter(adapterPool(), { assertAllowed: async () => undefined });
      const otherBefore = adapterOtherHits.length;
      const plainBefore = plainProxyRequests.length;
      const otherConnectsBefore = connects.filter((item) => item === "other.test:443").length;

      const crossReceipt = await adapter.execute(observeCommand("/go-cross", "exec-cross-hop"));
      expect(crossReceipt).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
      expect(adapterOtherHits.length - otherBefore).toBe(0);
      expect(connects.filter((item) => item === "other.test:443").length - otherConnectsBefore).toBe(0);
      expect(JSON.stringify(crossReceipt)).not.toContain(SENTINEL);

      const downgradeReceipt = await adapter.execute(observeCommand("/go-http", "exec-http-hop"));
      expect(downgradeReceipt).toMatchObject({ status: "FAILED", failureCode: "POLICY_REJECTED" });
      expect(plainProxyRequests.length - plainBefore).toBe(0);
      expect(JSON.stringify(downgradeReceipt)).not.toContain(SENTINEL);
    });

    it("blocks a redirect hop with transient DNS failure before sending and maps it to BROWSER_UNAVAILABLE", async () => {
      const adapter = new WorkerBrowserExecutionAdapter(
        adapterPool(async (url) => new URL(url).pathname === "/unresolved-target" ? "browser_request_dns_unresolved" : null),
        { assertAllowed: async () => undefined },
      );
      const targetBefore = adapterSiteHits.filter((item) => item === "/unresolved-target").length;

      const receipt = await adapter.execute(observeCommand("/go-unresolved", "exec-unresolved-hop"));
      expect(receipt).toMatchObject({ status: "FAILED", failureCode: "BROWSER_UNAVAILABLE" });
      expect(adapterSiteHits.filter((item) => item === "/unresolved-target").length - targetBefore).toBe(0);
    });
  });
});
