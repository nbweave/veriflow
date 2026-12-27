import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCandidateOtpWindow, otpValuePresent } from "./email-verification-otp-window";

// Completely synthetic pages fulfilled in memory. Chromium resolves no hostname; no socket/server/provider is used.
const CODE = "4829";
const ORIGIN = "https://otp.test";
const form = `<form method="post" action="/verify"><label for="code">Verification code</label><input id="code" name="code" autocomplete="one-time-code" required><button type="submit">Verify email</button></form>`;
describe("bounded OTP request window in real Chromium", () => {
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  beforeAll(async () => { browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] }); });
  afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });
  afterAll(async () => { await browser?.close(); });
  async function fixture(script = "", markup = form, cookies: Parameters<BrowserContext["addCookies"]>[0] = [], boundCode = CODE) {
    const context = await browser.newContext({ serviceWorkers: "block" }); contexts.push(context);
    await context.addCookies(cookies);
    let posts = 0; let unexpected = 0;
    await context.route("**/*", async route => {
      const req = route.request(); const path = new URL(req.url()).pathname;
      if (path === "/" && req.method() === "GET") return route.fulfill({ contentType: "text/html", body: `${markup}<script>${script}</script>` });
      if (path === "/verify" && req.method() === "POST") { posts += 1; return route.fulfill({ contentType: "text/html", body: "<p>Done</p>" }); }
      if (path === "/done") return route.fulfill({ contentType: "text/html", body: "<p>Done</p>" });
      unexpected += 1; return route.abort();
    });
    const page = await context.newPage();
    const window = await createCandidateOtpWindow(page, context, ORIGIN, Date.now() + 10_000, boundCode);
    await page.goto(`${ORIGIN}/`);
    const code = page.locator("#code"); const submit = page.locator('button[type="submit"]');
    return { context, page, window, code, submit, counts: () => ({ posts, unexpected }) };
  }
  it.each([
    ["plain", ""],
    ["inline oninput", "code.setAttribute('oninput', 'this.form.requestSubmit()')"],
    ["delegated input", "document.addEventListener('input', e => e.target.form.requestSubmit())"],
    ["async input", "code.addEventListener('input', () => setTimeout(() => code.form.requestSubmit(), 20))"],
    ["keyup listener", "code.addEventListener('keyup', () => code.form.requestSubmit()); code.addEventListener('input', () => code.dispatchEvent(new KeyboardEvent('keyup')))"],
    ["paste listener", "code.addEventListener('paste', () => code.form.requestSubmit()); code.addEventListener('input', () => code.dispatchEvent(new Event('paste')))"],
  ])("permits exactly one bound primary submission for %s", async (_name, script) => {
    const h = await fixture(script);
    expect(await h.window.prepare(h.code, h.submit, CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(true);
    await h.window.dispatch();
    await h.page.waitForURL(`${ORIGIN}/verify`);
    await h.page.waitForLoadState("load");
    expect(await h.window.clean()).toBe(true);
    expect(h.counts()).toEqual({ posts: 1, unexpected: 0 });
    h.window.dispose();
  });
  it("preparation exposes no code to author instrumentation and fires no formdata event", async () => {
    const h = await fixture(`window.preparation = {codeExposures:0, formdata:0};
      const append=URLSearchParams.prototype.append; URLSearchParams.prototype.append=function(name,value){if(/^\\d{4}$/.test(String(value))) preparation.codeExposures++; return append.call(this,name,value)};
      document.addEventListener('formdata',()=>preparation.formdata++);`);
    expect(await h.window.prepare(h.code, h.submit, CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(true);
    expect(await h.page.evaluate(() => (globalThis as any).preparation)).toEqual({codeExposures:0, formdata:0});
    expect((await h.code.inputValue()).length).toBe(0);
    expect(h.counts().posts).toBe(0);
  });
  it.each(["url", "cookie"] as const)("pre-grant READ blocks bound code in %s before any outbound request", async source => {
    const script = source === "url" ? `fetch('/unexpected?otp=${CODE}').catch(()=>{})`
      : `document.cookie='otp=${CODE}; Path=/';fetch('/unexpected-cookie').catch(()=>{})`;
    const h = await fixture(script);
    await h.page.waitForTimeout(100);
    expect(h.counts()).toEqual({ posts: 0, unexpected: 0 });
    expect((await h.code.inputValue()).length).toBe(0);
  });

  it("READ refuses an encoded sensitive cookie despite unrelated malformed percent", async () => {
    const h = await fixture("", form, [], "9357");
    const prepare = vi.spyOn(h.window, "prepare"), dispatch = vi.spyOn(h.window, "dispatch");
    try {
      const emptyBefore = (await h.code.inputValue()).length === 0;
      expect(emptyBefore).toBe(true);
      await h.context.addCookies([
        { name: "encoded_otp", value: "%39%33%35%37", domain: "otp.test", path: "/", secure: true },
        { name: "noise", value: "100%", domain: "otp.test", path: "/", secure: true },
      ]);
      const actual = await h.context.cookies(ORIGIN);
      const nativeValuesPreserved = actual.find(cookie => cookie.name === "encoded_otp")?.value === "%39%33%35%37"
        && actual.find(cookie => cookie.name === "noise")?.value === "100%";
      expect(nativeValuesPreserved).toBe(true);
      await h.page.evaluate(async () => { await fetch("/unexpected-cookie").catch(() => undefined); });
      const clean = await h.window.clean();
      // The owned in-memory backend handler is the observer, not a public socket.
      // No API admission participant exists here: prepare/dispatch stay uncalled.
      console.info(`[otp-encoding-read-witness] ${JSON.stringify({ browserVersion: browser.version(),
        emptyBefore, nativeValuesPreserved, backendHandlerRequests: h.counts().unexpected,
        prepareCalls: prepare.mock.calls.length, dispatchCalls: dispatch.mock.calls.length, guardClean: clean })}`);
      expect.soft(h.counts()).toEqual({ posts: 0, unexpected: 0 });
      expect.soft(clean).toBe(false);
      expect(prepare).not.toHaveBeenCalled(); expect(dispatch).not.toHaveBeenCalled();
      expect((await h.code.inputValue()).length).toBe(0);
    } finally { prepare.mockRestore(); dispatch.mockRestore(); h.window.dispose(); }
  });

  // P0 OTP RED (docs/cloud/CURRENT-OTP-RED.md): Chromium computes a cookie's expiry itself, as epoch SECONDS, and its
  // digits can hold a short code (1793570000..1793579999 all hold 9357). The expiry below is CONSTRUCTED, not sampled:
  // one day ahead, with its last four digits set to the fixed CODE, so every run exercises the same decision.
  function expiryHoldingCode() {
    const base = Math.floor(Date.now() / 1000) + 86_400;
    return base + (((Number(CODE) - base) % 10_000) + 10_000) % 10_000;
  }
  const visitCookie = (expires: number) => ({ name: "fixture_visit", value: "visit_synthetic", domain: "otp.test", path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" as const });

  it("Chromium reports a Max-Age cookie expiry as a finite epoch-seconds number (creation time + Max-Age)", async () => {
    const context = await browser.newContext({ serviceWorkers: "block" }); contexts.push(context);
    // The fixture server's exact header shape (apps/fixture/src/server.ts appendCookie), with its csrf Max-Age.
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<p>ok</p>", headers: { "set-cookie": "fixture_csrf=synthetic; Max-Age=3600; Path=/; SameSite=Lax; HttpOnly; Secure" } }));
    const page = await context.newPage();
    const before = Date.now() / 1000;
    await page.goto(`${ORIGIN}/`);
    const after = Date.now() / 1000;
    const [stored] = (await context.storageState()).cookies;
    expect(typeof stored?.expires).toBe("number");
    expect(Number.isFinite(stored!.expires)).toBe(true);
    expect(stored!.expires).toBeGreaterThanOrEqual(Math.floor(before) + 3600);
    expect(stored!.expires).toBeLessThanOrEqual(Math.ceil(after) + 3600);
  });

  it("READ admits a request whose only code-bearing cookie leaf is Chromium's numeric expiry", async () => {
    const expires = expiryHoldingCode();
    expect(String(expires)).toContain(CODE);
    const h = await fixture("", form, [visitCookie(expires)]);
    const [stored] = await h.context.cookies();
    expect(stored?.expires).toBe(expires);
    // The whole-object scan the READ phase used to apply matches this list.
    expect(otpValuePresent(await h.context.cookies(`${ORIGIN}/`), CODE)).toBe(true);
    expect(await h.window.prepare(h.code, h.submit, CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(true);
    await h.window.dispatch();
    await h.page.waitForURL(`${ORIGIN}/verify`);
    await h.page.waitForLoadState("load");
    expect(await h.window.clean()).toBe(true);
    expect(h.counts()).toEqual({ posts: 1, unexpected: 0 });
    h.window.dispose();
  });

  it.each([
    ["no code cookie: the probe reaches the site", "", 1],
    ["a code-bearing cookie value: refused before any outbound request", `document.cookie='otp=${CODE}; Path=/'`, 0],
  ] as const)("READ with a code-bearing numeric expiry present, %s", async (_label, setCookie, reached) => {
    const h = await fixture(`${setCookie};fetch('/unexpected-cookie').catch(()=>{})`, form, [visitCookie(expiryHoldingCode())]);
    await h.page.waitForTimeout(100);
    expect(h.counts()).toEqual({ posts: 0, unexpected: reached });
    expect((await h.code.inputValue()).length).toBe(0);
  });

  it("keeps all mutation requests closed before dispatch", async () => {
    const h = await fixture("fetch('/verify', {method:'POST',body:'early=1'}).catch(()=>{})");
    await h.page.waitForTimeout(100);
    expect(h.counts()).toEqual({ posts: 0, unexpected: 0 });
    expect(await h.window.prepare(h.code, h.submit, CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(false);
  });
  it.each([
    ["split", form.replace('<button', '<input name="code2" required><button')],
    ["extra requirement", form.replace('<button', '<input name="name" required><button')],
    ["two submits", form.replace('</form>', '<button type="submit">Other</button></form>')],
    ["GET code", form.replace('method="post"', 'method="get"')],
    ["unrepresented query", form.replace('action="/verify"', 'action="/verify?purpose=otp"')],
    ["other endpoint", form.replace('action="/verify"', 'action="/settings/profile"')],
    ["readonly", form.replace('id="code"', 'id="code" readonly')],
  ])("refuses %s before code exposure", async (_name, markup) => {
    const h = await fixture("", markup); expect(await h.window.prepare(h.code, h.submit.first(), CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(false);
    expect((await h.code.inputValue()).length).toBe(0); expect(h.counts().posts).toBe(0);
  });
  it.each([
    ["fetch", "code.addEventListener('input', () => fetch('/verify', {method:'POST',body:'code='+code.value}).catch(()=>{}))"],
    ["code URL", "code.addEventListener('input', () => location.href='/done?code='+code.value)"],
    ["duplicate", "code.addEventListener('input', () => { const f=code.form; f.requestSubmit(); f.requestSubmit(); })"],
    ["beacon", "code.addEventListener('input', () => navigator.sendBeacon('/unexpected', code.value))"],
    ["WebSocket", "code.addEventListener('input', () => new WebSocket('wss://otp.test/unexpected'))"],
  ])("blocks and refuses unexpected %s effects", async (_name, script) => {
    const h = await fixture(script); expect(await h.window.prepare(h.code, h.submit, CODE, { url: `${ORIGIN}/verify`, method: "POST" })).toBe(true);
    await h.window.dispatch().catch(() => undefined);
    await h.page.waitForTimeout(150);
    if (_name !== "duplicate") expect(await h.window.clean()).toBe(false);
    // Chromium may coalesce two immediate requestSubmit calls before either request is dispatched.
    expect(h.counts().posts).toBeLessThanOrEqual(1); expect(h.counts().unexpected).toBe(0);
  });
});

describe("OTP persistence oracle (exact synthetic 4–8 digits)", () => {
  it.each(["4829", "59371", "604182", "7152936", "82630417"])("detects the synthetic code and its supported encodings, length %#", value => {
    for (const encoded of [value, [...value].map(c => `%${c.charCodeAt(0).toString(16)}`).join(""), Buffer.from(value).toString("base64"), Buffer.from(value).toString("hex")]) {
      expect(otpValuePresent({ storage: encoded }, value)).toBe(true);
    }
    expect(otpValuePresent({ status: "confirmed" }, value)).toBe(false);
  });
});
