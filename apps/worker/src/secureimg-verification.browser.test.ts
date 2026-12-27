import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type ElementHandle } from "playwright";
import { hasSecureImgVerificationProfile, prepareSecureImgVerification, secureImgProofAccess, trackSecureImgVerificationProfile } from "./secureimg-verification";
import { inspectFulfillmentCaptchaContractSnapshot, ProductionCaptchaChallengeExecutor, trackFulfillmentCaptchaResources } from "./captcha-challenge-executor";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { captchaAttemptEvidenceDirectory } from "./captcha-attempt-evidence";

// Independently authored protocol fixture, never the captured third-party JS.
const script = `
function jq(selector){const value=Object.create(jq.fn);value[0]=typeof selector==='string'?document.querySelector(selector):selector;value.length=1;return value;}
jq.fn={fadeOut:function(speed){setTimeout(()=>{this[0].style.display='none'},200);return this;}};window.jQuery=window.$=jq;
for(const td of document.querySelectorAll('#captcha_table td'))td.addEventListener('click',()=>td.querySelector('div').classList.toggle('td_selected'));
document.querySelector('#captcha_verify_button').addEventListener('click',()=>{
  let selected='';for(const td of document.querySelectorAll('#captcha_table td')){const div=td.querySelector('div');if(div.classList.contains('td_selected'))selected+=div.id.slice(7);}
  const mode=window.fixtureMode;const xhr=new XMLHttpRequest();xhr.open('POST','/plugins/captcha/ajax.php',false);xhr.setRequestHeader('Content-Type','application/x-www-form-urlencoded; charset=UTF-8');
  let body='valid_captchas='+selected+'&btn_verify=abc';if(mode==='duplicate')body+='&btn_verify=abc';if(mode==='mismatch')body='valid_captchas=2&btn_verify=abc';
  try{xhr.send(body);}catch{return;}
  if(xhr.status!==200)return;const response=JSON.parse(xhr.responseText);
  if(response.successfully){
    const checkbox=document.querySelector('.captcha_checkbox');if(mode!=='missing-marker')checkbox.setAttribute('succesfuly','true');
    jq('#imgs-window').fadeOut('fast');checkbox.style.visibility='hidden';
    for(let i=0;i<21;i++)setTimeout("  $('#captcha_checkbox_successfully').css('background-position', '0 -'+("+(i*30)+")+'px')  ",i*30);
    if(mode==='other-animation')setTimeout(()=>{document.body.dataset.escaped='true'},10);
    if(mode==='form-drift')document.querySelector('form').action='/other-register';
  }else{window.fixtureRetry=true;const retry=new XMLHttpRequest();retry.open('POST','/plugins/captcha/ajax.php',false);try{retry.send('new_captcha_session=abc')}catch{}}
});`;
const scriptHash = `sha256:${createHash("sha256").update(script).digest("hex")}`;
const html = (mode: string) => `<form action="/register" method="post"><input name="email"><section id="captcha_window" data-captcha-widget style="position:relative;width:430px;height:625px;margin-top:40px"><div class="captcha_checkbox" style="width:24px;height:24px"></div><div id="captcha_checkbox_successfully"></div><div id="imgs-window" style="position:relative;width:430px;height:587px;background:white"><div id="captcha_title" style="height:88px;background:navy;color:white">Select all images with <b id="captcha_category">waterfalls</b>.</div><table id="captcha_table" style="position:absolute;left:6px;top:94px;width:418px;height:418px"><tbody>${Array.from({ length: 3 }, (_, row) => `<tr>${Array.from({ length: 3 }, (_, col) => `<td style="position:absolute;left:${col * 141}px;top:${row * 141}px;width:136px;height:136px;padding:0"><div id="captcha${row * 3 + col + 1}" style="width:136px;height:136px;cursor:pointer;background-image:url('data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22136%22 height=%22136%22%3E%3Crect width=%22136%22 height=%22136%22 fill=%22purple%22/%3E%3C/svg%3E');background-size:100% 100%"></div></td>`).join("")}</tr>`).join("")}</tbody></table><div id="captcha_verify_button" tabindex="0" style="position:absolute;left:320px;top:530px;width:100px;height:40px;background:blue;color:white;cursor:pointer">VERIFY</div><div id="incorrect_response"></div></div></section><button type="submit">Register</button></form><style>#captcha_table td div{transform:scale(1);transition:.1s ease}.td_selected{box-shadow:inset 0 0 0 4px blue;transform:scale(.8)!important}</style><script>window.fixtureMode=${JSON.stringify(mode)};</script><script src="/plugins/captcha/captcha.js"></script>`;

describe("SecureImg native synchronous XHR and cosmetic normalization", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser?.close(); });
  // The VERIFY-deadline test below fakes Date. Its `finally` restores real timers on every
  // throwing path, but a vitest test-level timeout abandons the body without running `finally`;
  // hooks still run, so this keeps a faked Date from leaking into the remaining tests.
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(mode: string, response: unknown = { successfully: true }, wrapped = false, nativePanel = false, emptyPlaceholders = false) {
    let posts = 0;
    const server = createServer((request, res) => { posts++; request.resume(); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(response)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("FIXTURE_SERVER_INVALID");
    const context = await browser.newContext({ serviceWorkers: "block" }); const page = await context.newPage();
    await trackSecureImgVerificationProfile(page, scriptHash);
    await context.route("**/*", async (route) => {
      if (route.request().method() !== "GET") return route.abort();
      const path = new URL(route.request().url()).pathname;
      let markup = wrapped ? html(mode).replace("<section", '<div class="captcha-container"><section').replace("</section>", "</section></div>") : html(mode);
      if (nativePanel) markup = markup.replace('<div class="captcha_checkbox" style="width:24px;height:24px"></div><div id="captcha_checkbox_successfully"></div>',
        '<div class="captcha_panel"><div class="captcha_div_right"><div class="captcha_logo"></div><div class="captcha_logo_text">SecureImg</div><div class="captcha_logo_text">reCAPTCHA</div></div><label class="captcha_label"><div id="captcha_checkbox_successfully" style="width:38px;height:30px"></div><div class="captcha_checkbox" style="width:24px;height:24px"></div><span class="im_not_a_robot">I am not a robot</span></label></div>');
      if (emptyPlaceholders) markup = markup.replace("</form><style>", '</form><form action="/other"><div id="captcha_div"><div id="captcha_window"></div></div></form><style>');
      return route.fulfill({ contentType: path.endsWith(".js") ? "application/javascript" : "text/html", body: path.endsWith(".js") ? script : markup });
    });
    const fetch = vi.fn(async (route: any, options: any) => {
      expect(options).toMatchObject({ maxRedirects: 0, maxRetries: 0 });
      return context.request.post(`http://127.0.0.1:${address.port}/verify`, { data: route.request().postDataBuffer(), headers: { "content-type": "application/x-www-form-urlencoded" }, maxRedirects: 0, maxRetries: 0, timeout: options.timeout });
    });
    const originalRoute = page.route.bind(page);
    page.route = ((pattern: any, handler: any, options: any) => originalRoute(pattern, (route) => {
      route.fetch = ((opts: any) => fetch(route, opts)) as typeof route.fetch;
      return handler(route);
    }, options)) as typeof page.route;
    const authority = { workRef: "work-1", workerId: "worker-1", authorizationRef: "authorization-1", artifactRef: "artifact-1",
      authorize: vi.fn(async () => ({ authorized: true as const, verificationRef: "verification-1", dispatch: "CREATED" as const, expiresAt: new Date(Date.now() + 20_000).toISOString() })),
      settle: vi.fn(async () => undefined) };
    return { page, context, authority, fetch, posts: () => posts, async close() { await context.close(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
  }

  it.each(["success", "false", "unknown", "duplicate", "mismatch", "missing-marker", "other-animation", "form-drift", "uncommitted", "replay", "revoked", "revoked-before"])("keeps native verification bounded for %s", async (mode) => {
    const f = await fixture(mode, mode === "false" ? { successfully: false, message: "must not inject this" } : mode === "unknown" ? { message: "unknown" } : { successfully: true });
    let verification: Awaited<ReturnType<typeof prepareSecureImgVerification>> = null;
    try {
      await f.page.goto("https://site.test/register");
      await expect.poll(() => hasSecureImgVerificationProfile(f.page)).toBe(true);
      await f.page.evaluate(() => { (window as any).beforeTimer = window.setTimeout; (window as any).beforeFade = (window as any).jQuery.fn.fadeOut; });
      await f.page.locator("#captcha1").click(); await f.page.locator("#captcha7").click();
      if (mode === "replay") f.authority.authorize.mockResolvedValue({ authorized: false, verificationRef: "verification-1", dispatch: "RECONCILIATION_REQUIRED" } as never);
      let canDispatch = mode !== "revoked-before";
      if (mode === "revoked") f.authority.authorize.mockImplementation(async () => { canDispatch = false; return { authorized: true, verificationRef: "verification-1", dispatch: "CREATED", expiresAt: new Date(Date.now() + 20_000).toISOString() }; });
      verification = await prepareSecureImgVerification(f.page, { deadlineAt: Date.now() + 12_000, key: "fixture-key-123456", authority: f.authority, provider: "rucaptcha", taskId: "task-1", bindingHash: `sha256:${"a".repeat(64)}`, challengeHash: `sha256:${"b".repeat(64)}`, freshSession: true, canDispatch: () => canDispatch,
        surface: (await f.page.locator("#imgs-window").elementHandle())!, verify: (await f.page.locator("#captcha_verify_button").elementHandle())!, targets: await f.page.locator("#captcha_table td div").elementHandles() as ElementHandle<Element>[], indexes: [0, 6] });
      expect(verification).not.toBeNull();
      await f.page.route("**/*", async (route) => { if (!await verification!.route(route)) await route.abort(); });
      await f.page.locator("#captcha_verify_button").click({ timeout: 10_000 });
      expect(await verification!.proven()).toBe(mode === "success" || mode === "uncommitted");
      if (mode === "success") expect(await verification!.accept()).toBe(true);
      await verification!.close();
      expect(f.posts()).toBe(["duplicate", "mismatch", "replay", "revoked", "revoked-before"].includes(mode) ? 0 : 1);
      if (mode === "revoked-before") expect(f.authority.authorize).not.toHaveBeenCalled();
      expect(await f.page.evaluate(() => (window as any).fixtureRetry ?? false)).toBe(false);
      expect(await f.page.evaluate(() => document.body.dataset.escaped)).toBeUndefined();
      expect(await f.page.evaluate(() => window.setTimeout === (window as any).beforeTimer && (window as any).jQuery.fn.fadeOut === (window as any).beforeFade)).toBe(true);
      if (mode === "false") expect(f.authority.settle).toHaveBeenCalledWith("verification-1", "REJECTED", expect.any(Number));
      if (mode === "false") expect(verification!.failureReason()).toBe("CAPTCHA_VERIFY_RESPONSE_REJECTED");
      if (mode === "unknown") expect(verification!.failureReason()).toBe("CAPTCHA_VERIFY_RESPONSE_INVALID");
      if (["unknown", "missing-marker", "other-animation", "form-drift", "uncommitted", "revoked"].includes(mode)) expect(f.authority.settle).toHaveBeenCalledWith("verification-1", "DISPATCH_AMBIGUOUS", expect.any(Number));
      if (mode === "success") {
        expect(f.authority.settle).toHaveBeenCalledWith("verification-1", "ACCEPTED", expect.any(Number));
        const access = secureImgProofAccess(f.page)!;
        expect(await f.page.evaluate((access) => (window as any)[access.ref](access.token, "accepted"), access)).toBe(true);
        await f.page.locator("#imgs-window").evaluate((node) => { const child = document.createElement("div"); child.className = "g-recaptcha"; child.dataset.sitekey = "new"; node.append(child); });
        expect(await f.page.evaluate((access) => (window as any)[access.ref](access.token, "accepted"), access)).toBe(false);
      }
    } finally { await verification?.close().catch(() => undefined); await f.close(); }
  });

  it("does not dispatch after delayed authorization outlives the shared VERIFY deadline", async () => {
    const f = await fixture("success"); let verification: Awaited<ReturnType<typeof prepareSecureImgVerification>> = null;
    let finishAuthorization!: (value: any) => void;
    try {
      await f.page.goto("https://site.test/register"); await expect.poll(() => hasSecureImgVerificationProfile(f.page)).toBe(true);
      await f.page.locator("#captcha1").click();
      f.authority.authorize.mockImplementation(() => new Promise((resolve) => { finishAuthorization = resolve; }));
      // The verification window is derived from Date.now() at prepare time and is only 600 ms wide
      // (deadlineAt - 500). Freezing the Node-side wall clock for the setup makes the ordering this
      // test depends on deterministic: the page work below (element handles, route install, click,
      // request interception) can no longer consume the window, and a wall-clock step by the host's
      // time sync cannot expire it early (observed on the WSL2 runner: systemd-resolved "Clock change
      // detected" every 32 s, offset +0.9 s; a step inside the window left authorize never called and
      // `finishAuthorization` unassigned). The window still elapses for real: the verification arms a
      // real setTimeout(600 ms) when it intercepts the request, so the authorization is provably
      // pending when the deadline passes. Only Date is faked; timers and the browser are untouched.
      vi.useFakeTimers({ toFake: ["Date"] });
      const deadlineAt = Date.now() + 1_100;
      verification = await prepareSecureImgVerification(f.page, { deadlineAt, key: "fixture-key-123456", authority: f.authority, provider: "rucaptcha", taskId: "task-1", bindingHash: `sha256:${"a".repeat(64)}`, challengeHash: `sha256:${"b".repeat(64)}`, freshSession: true, canDispatch: () => true,
        surface: (await f.page.locator("#imgs-window").elementHandle())!, verify: (await f.page.locator("#captcha_verify_button").elementHandle())!, targets: await f.page.locator("#captcha_table td div").elementHandles() as ElementHandle<Element>[], indexes: [0] });
      await f.page.route("**/*", async (route) => { if (!await verification!.route(route)) await route.abort(); });
      await f.page.locator("#captcha_verify_button").click({ timeout: 2_000 });
      // Readiness is asserted, not assumed: the request was intercepted inside the window and the
      // authorization is pending. A regression that misses the window fails here, readably.
      expect(f.authority.authorize).toHaveBeenCalledOnce();
      expect(await verification!.proven()).toBe(false);
      expect(verification!.failureReason()).toBe("CAPTCHA_VERIFY_DEADLINE_ELAPSED");
      await verification!.close();
      // The authorization completes only after the shared deadline has passed on the wall clock too.
      vi.setSystemTime(deadlineAt + 100);
      finishAuthorization({ authorized: true, verificationRef: "verification-1", dispatch: "CREATED", expiresAt: new Date(Date.now() + 30_000).toISOString() });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(f.fetch).not.toHaveBeenCalled(); expect(f.posts()).toBe(0);
    } finally { vi.useRealTimers(); await verification?.close().catch(() => undefined); await f.close(); }
  });

  it.each(["success", "false", "missing-session", "redirect"])("verifies with the real HTTPS transport and hydration session: %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "secureimg-session-"));
    // Ephemeral loopback-only certificate, not an application credential.
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem")], { stdio: "ignore" });
    let verifies = 0, hydrated = 0, images = 0, redirects = 0, registrationPosts = 0;
    const cookies: string[] = [];
    const server = createHttpsServer({ key: await readFile(join(directory, "key.pem")), cert: await readFile(join(directory, "cert.pem")) }, (request, response) => {
      const path = request.url;
      if (request.method === "POST" && path === "/hydrate") {
        hydrated++; request.resume(); response.setHeader("Set-Cookie", "fixture_session=current; Path=/; Secure; HttpOnly; SameSite=Lax"); response.end("ok"); return;
      }
      if (request.method === "POST" && path === "/plugins/captcha/ajax.php") {
        verifies++; cookies.push(request.headers.cookie ?? ""); let body = "";
        request.on("data", (part) => { body += part; });
        request.on("end", () => {
          if (mode === "redirect") { response.writeHead(302, { location: "/redirect-target" }); response.end(); return; }
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ successfully: mode !== "false" && request.headers.cookie === "fixture_session=current" && body === "valid_captchas=17&btn_verify=abc", reason: mode }));
        }); return;
      }
      if (request.method === "POST") { registrationPosts++; request.resume(); response.writeHead(403); response.end(); return; }
      if (path === "/redirect-target") { redirects++; response.end("unexpected"); return; }
      if (path === "/plugins/captcha/captcha.js") { response.setHeader("content-type", "application/javascript"); response.end(script); return; }
      if (path === "/captcha-tile.svg") {
        if (request.headers.cookie !== "fixture_session=current") { response.writeHead(403); response.end(); return; }
        images++; response.setHeader("content-type", "image/svg+xml"); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="136" height="136"><rect width="136" height="136" fill="purple"/></svg>'); return;
      }
      response.setHeader("content-type", "text/html");
      response.end(`<script>const hydrate=new XMLHttpRequest();hydrate.open('POST','/hydrate',false);hydrate.send('new_captcha_session=abc');</script>${html("success").replace(/background-image:url\('[^']+'\)/g, "background-image:url('/captcha-tile.svg')")}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("FIXTURE_SERVER_INVALID");
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: "block" });
    const page = await context.newPage();
    let verification: Awaited<ReturnType<typeof prepareSecureImgVerification>> = null;
    const authority = { workRef: "work-session", workerId: "worker-session", authorizationRef: "authorization-session", artifactRef: "artifact-session",
      authorize: vi.fn(async () => ({ authorized: true as const, verificationRef: "verification-session", dispatch: "CREATED" as const, expiresAt: new Date(Date.now() + 20_000).toISOString() })),
      settle: vi.fn(async () => undefined) };
    try {
      await trackSecureImgVerificationProfile(page, scriptHash);
      await page.goto(`https://127.0.0.1:${address.port}/register`);
      await expect.poll(() => hasSecureImgVerificationProfile(page)).toBe(true);
      expect(hydrated).toBe(1); expect(images).toBeGreaterThan(0);
      expect(await page.evaluate(() => document.cookie)).toBe("");
      expect(await context.cookies()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "fixture_session", secure: true, httpOnly: true })]));
      if (mode === "missing-session") await context.clearCookies();
      await page.locator("#captcha1").click(); await page.locator("#captcha7").click();
      verification = await prepareSecureImgVerification(page, { deadlineAt: Date.now() + 12_000, key: "fixture-key-123456", authority,
        provider: "rucaptcha", taskId: "task-session", bindingHash: `sha256:${"a".repeat(64)}`, challengeHash: `sha256:${"b".repeat(64)}`,
        freshSession: true, canDispatch: () => true, artifactsDir: directory,
        surface: (await page.locator("#imgs-window").elementHandle())!, verify: (await page.locator("#captcha_verify_button").elementHandle())!,
        targets: await page.locator("#captcha_table td div").elementHandles() as ElementHandle<Element>[], indexes: [0, 6] });
      expect(verification).not.toBeNull();
      // Real route.fetch: no monkeypatch or alternate endpoint/client.
      await page.route("**/*", async (route) => { if (!await verification!.route(route)) await route.abort(); });
      await page.locator("#captcha_verify_button").click({ timeout: 10_000 });
      expect(await verification!.proven()).toBe(mode === "success");
      if (mode === "success") expect(await verification!.accept()).toBe(true);
      await verification!.close();
      expect(verifies).toBe(1); expect(redirects).toBe(0); expect(registrationPosts).toBe(0);
      expect(cookies).toEqual([mode === "missing-session" ? "" : "fixture_session=current"]);
      expect(authority.authorize).toHaveBeenCalledOnce();
      expect(authority.settle).toHaveBeenCalledWith("verification-session", mode === "success" ? "ACCEPTED" : mode === "redirect" ? "DISPATCH_AMBIGUOUS" : "REJECTED", expect.any(Number));
      expect(await page.evaluate(() => (window as any).fixtureRetry ?? false)).toBe(false);
    } finally {
      await verification?.close().catch(() => undefined); await context.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["success", "success-native-panel", "success-empty-placeholders", "success-placeholder-visible", "success-placeholder-text", "success-placeholder-replaced", "success-placeholder-new", "success-placeholder-provider", "postsolve-new-marker", "success-wrapper", "success-wrapper-sibling", "success-wrapper-identity", "success-wrapper-replaced", "success-provider", "success-response", "checkpoint-ack-lost", "checkpoint-missing", "checkpoint-unacknowledged", "settlement-ack-lost"])("runs full broker acceptance and fresh observation: %s", async (variant) => {
    const f = await fixture("success", undefined, variant.startsWith("success-wrapper") || variant === "success-native-panel", variant === "success-native-panel", variant === "success-empty-placeholders" || variant.startsWith("success-placeholder-")); let artifact: any;
    const artifactsDir = variant === "postsolve-new-marker" ? await mkdtemp(join(tmpdir(), "secureimg-postsolve-test-")) : undefined;
    try {
      await trackFulfillmentCaptchaResources(f.page);
      await f.page.goto("https://site.test/register"); await expect.poll(() => hasSecureImgVerificationProfile(f.page)).toBe(true);
      let checkpointWrites = 0;
      const repository = {
        authorizeCaptchaReveal: vi.fn(async () => ({ authorized: true, revealRef: "reveal-1", dispatch: "CREATED", hydrationBindingNonce: `nonce:${"a".repeat(64)}` })),
        bindCaptchaHydration: vi.fn(), authorizeCaptchaHydration: vi.fn(), settleCaptchaHydration: vi.fn(),
        settleCaptchaReveal: vi.fn(async (_work: string, input: any) => { artifact = input.artifact; return { settled: true, replay: false, artifactRef: "artifact-1" }; }),
        authorizeCaptcha: vi.fn(async () => ({ authorized: true, authorizationRef: "solve-1", dispatch: "CREATED", provider: "rucaptcha", captchaBindingHash: artifact.bindingHash })),
        recordCaptchaProgress: vi.fn(async (_work: string, input: any) => {
          if (input.phase === "ATTEMPT_FINISHED") { checkpointWrites++; if (variant === "checkpoint-unacknowledged" || variant === "checkpoint-ack-lost" && checkpointWrites === 1) throw new Error("lost-ack"); }
          return { recorded: true, replay: checkpointWrites > 1 };
        }),
        authorizeCaptchaVerification: vi.fn(async (_work: string, input: any) => { expect(input).toMatchObject({ contractId: "secureimg-verify/v1", answerDigest: expect.stringMatching(/^hmac-sha256:/), requestDigest: expect.stringMatching(/^hmac-sha256:/) }); return { authorized: true, verificationRef: "verification-1", dispatch: "CREATED", expiresAt: new Date(Date.now() + 20_000).toISOString() }; }),
        settleCaptchaVerification: vi.fn(async (_work: string, input: any) => { if (variant === "settlement-ack-lost") throw new Error("lost-settlement-ack"); return { settled: true, replay: false, verificationRef: input.verificationRef, outcome: input.outcome }; }),
        settleCaptcha: vi.fn(async () => {
          if (variant === "postsolve-new-marker") await f.page.locator("form").evaluate((form) => {
            const node = document.createElement("div"); node.className = "another-captcha"; node.textContent = "New challenge"; form.append(node);
          });
          return { settled: true, replay: false };
        }),
      };
      const solve = vi.fn(async (input: any) => {
        if (variant !== "checkpoint-missing") await input.onProviderCheckpoint({ provider: "rucaptcha", phase: "ATTEMPT_FINISHED", classification: "solved", dispatchState: "CONFIRMED", retryable: false, taskId: "task-1" }).catch(() => undefined);
        return { provider: "rucaptcha", kind: "image_grid_click", taskId: "task-1", solution: { answer: [true, false, false, false, false, false, true, false, false] } };
      });
      const executor = new ProductionCaptchaChallengeExecutor({ callbackToken: "fixture-key-123456", artifactsDir }, { solve: solve as never });
      const result = await executor.executeCurrent(f.page, { workRef: "work-1", workerId: "worker-1", pageState: {} as never, deadlineAt: Date.now() + 45_000,
        advancedCaptchaEnabled: true, advancedCaptchaAuthorityExpiresAt: Date.now() + 45_000, repository: repository as never, sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true } });
      expect(solve).toHaveBeenCalledOnce();
      if (variant === "postsolve-new-marker") {
        expect(result).toMatchObject({ kind: "UNCERTAIN", receipt: { applied: true } });
        const before = JSON.parse(await readFile(join(artifactsDir!, captchaAttemptEvidenceDirectory({ provider: "rucaptcha", taskId: "task-1" }), "markers_before_verify.json"), "utf8"));
        const after = JSON.parse(await readFile(join(artifactsDir!, captchaAttemptEvidenceDirectory({ provider: "rucaptcha", taskId: "task-1" }), "markers_after_solve.json"), "utf8"));
        expect(before.markers).toEqual([]);
        expect(after.markers).toEqual([{ tag: "DIV", classes: ["another-captcha"], relation: "elsewhere", sameForm: true,
          visible: true, hasArea: true, textPresent: true, children: 0, interactive: false }]);
        const stored = JSON.parse(await readFile(join(artifactsDir!, captchaAttemptEvidenceDirectory({ provider: "rucaptcha", taskId: "task-1" }), "reinspection.json"), "utf8"));
        expect(stored).toMatchObject({ blocking: true, signals: { profilePresent: true, proofApiPresent: true, proofAccepted: true,
          acceptedProofPresent: true, nativeSuccess: true, surfaceHidden: true, checkboxHidden: true, formActionIntact: true,
          widgetIdentityIntact: true, widgetNodesIntact: true, widgetIdentitiesIntact: true,
          uncoveredVisibleMarkers: 1, uncoveredInsideWidget: 0, uncoveredAncestors: 0, uncoveredElsewhere: 1 } });
        return;
      }
      if (["checkpoint-missing", "checkpoint-unacknowledged"].includes(variant)) {
        expect(result).toMatchObject({ kind: "UNCERTAIN", reason: "CAPTCHA_VERIFY_AUTHORITY_UNPROVEN", receipt: { applied: false } });
        expect(f.posts()).toBe(0); expect(repository.authorizeCaptchaVerification).not.toHaveBeenCalled(); return;
      }
      if (variant === "settlement-ack-lost") {
        expect(result).toMatchObject({ kind: "UNCERTAIN", reason: "CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS", receipt: { applied: false } });
        expect(repository.settleCaptchaVerification).toHaveBeenCalledOnce(); return;
      }
      expect(result, JSON.stringify({ result, reveal: repository.settleCaptchaReveal.mock.calls, settle: repository.settleCaptcha.mock.calls })).toMatchObject({ kind: "CLEARED", receipt: { applied: true } });
      expect(f.posts()).toBe(1);
      expect(repository.settleCaptchaVerification).toHaveBeenCalledWith("work-1", expect.objectContaining({ outcome: "ACCEPTED" }), expect.any(Number));
      expect((await inspectFulfillmentCaptchaContractSnapshot(f.page, undefined, true)).blocking).toBe(false);
      await f.page.locator("input[name='email']").fill("fixture@example.test");
      expect((await inspectFulfillmentCaptchaContractSnapshot(f.page, undefined, true)).blocking).toBe(false);
      const observed = await extractWorkerStructuredPageState(f.page as never, {
        schemaVersion: "browser-execution-command/v1", executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN",
        siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1", requestedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + 10_000).toISOString(), contextGeneration: 2,
        capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
        target: { canonicalOrigin: "https://site.test", path: "/register" },
      }, new Date().toISOString());
      expect(observed.blockers.some((blocker) => blocker.code === "CAPTCHA")).toBe(false);
      if (variant === "checkpoint-ack-lost") {
        const writes = repository.recordCaptchaProgress.mock.calls.filter(([, value]) => value.phase === "ATTEMPT_FINISHED");
        expect(writes).toHaveLength(2); expect(writes[0]![0]).toEqual(writes[1]![0]); expect(writes[0]![1]).toEqual(writes[1]![1]);
      }
      if (variant.startsWith("success-placeholder-")) {
        await f.page.locator("form").nth(1).evaluate((form, variant) => {
          const placeholder = form.querySelector<HTMLElement>("#captcha_window")!;
          if (variant === "success-placeholder-visible") placeholder.style.cssText = "width:24px;height:24px";
          else if (variant === "success-placeholder-text") placeholder.textContent = "New challenge";
          else if (variant === "success-placeholder-replaced") placeholder.replaceWith(placeholder.cloneNode(true));
          else if (variant === "success-placeholder-provider") { placeholder.className = "g-recaptcha"; placeholder.dataset.sitekey = "new"; }
          else { const node = document.createElement("div"); node.id = "captcha_window"; form.append(node); }
        }, variant);
        expect((await inspectFulfillmentCaptchaContractSnapshot(f.page, undefined, true)).blocking).toBe(true);
        return;
      }
      await f.page.locator("#captcha_checkbox_successfully").evaluate((node, variant) => {
        const wrapper = node.closest(".captcha-container");
        if (variant === "success-wrapper-sibling") { const sibling = document.createElement("div"); sibling.className = "custom-captcha"; sibling.textContent = "New challenge"; wrapper!.append(sibling); }
        else if (variant === "success-wrapper-identity") wrapper!.setAttribute("id", "different-captcha");
        else if (variant === "success-wrapper-replaced") wrapper!.replaceWith(wrapper!.cloneNode(true));
        else if (variant === "success-provider") { const iframe = document.createElement("iframe"); iframe.srcdoc = ""; iframe.src = "https://www.google.com/recaptcha/fixture"; node.append(iframe); }
        else if (variant === "success-response") { const field = document.createElement("textarea"); field.name = "g-recaptcha-response"; node.append(field); }
        else { node.setAttribute("class", "g-recaptcha"); (node as HTMLElement).dataset.sitekey = "new-challenge"; }
      }, variant);
      expect((await inspectFulfillmentCaptchaContractSnapshot(f.page, undefined, true)).blocking).toBe(true);
    } finally { await f.close(); if (artifactsDir) await rm(artifactsDir, { recursive: true, force: true }); }
    // Same explicit budget as the other two full-flow browser tests in this file.
    // Each variant drives a real Chromium page through the complete broker
    // acceptance and measures 2.0-2.4 s on an idle machine; the implicit 5 s
    // vitest default left only ~2x headroom and timed out under full-suite load
    // (observed: "Test timed out in 5000ms" on checkpoint-ack-lost, which is not
    // slower than its siblings). This is a runner budget, not a product bound:
    // the executor's own deadlines are asserted by the dedicated deadline test above.
  }, 30_000);

  it("classifies an explicit site rejection, reports it, and restores the same challenge for one bounded retry", async () => {
    const f = await fixture("false", { successfully: false, message: "Please try again." }); let artifact: any;
    const report = vi.fn(async () => "reported" as const);
    const repository = {
      authorizeCaptchaReveal: vi.fn(async () => ({ authorized: true, revealRef: "reveal-1", dispatch: "CREATED", hydrationBindingNonce: `nonce:${"a".repeat(64)}` })),
      bindCaptchaHydration: vi.fn(), authorizeCaptchaHydration: vi.fn(), settleCaptchaHydration: vi.fn(),
      settleCaptchaReveal: vi.fn(async (_work: string, value: any) => { artifact = value.artifact; return { settled: true, replay: false, artifactRef: "artifact-1" }; }),
      authorizeCaptcha: vi.fn(async () => ({ authorized: true, authorizationRef: "solve-1", dispatch: "CREATED", provider: "rucaptcha", captchaBindingHash: artifact.bindingHash })),
      recordCaptchaProgress: vi.fn(async () => ({ recorded: true, replay: false })),
      authorizeCaptchaVerification: vi.fn(async () => ({ authorized: true, verificationRef: "verification-1", dispatch: "CREATED", expiresAt: new Date(Date.now() + 20_000).toISOString() })),
      settleCaptchaVerification: vi.fn(async (_work: string, value: any) => ({ settled: true, replay: false, verificationRef: value.verificationRef, outcome: value.outcome })),
      settleCaptcha: vi.fn(async () => ({ settled: true, replay: false })),
    };
    const solve = vi.fn(async (value: any) => {
      await value.onProviderCheckpoint({ provider: "rucaptcha", phase: "ATTEMPT_FINISHED", classification: "solved", dispatchState: "CONFIRMED", retryable: false, taskId: "task-rejected" });
      return { provider: "rucaptcha", kind: "image_grid_click", taskId: "task-rejected", solution: { answer: [true, false, false, false, false, false, true, false, false] } };
    });
    try {
      await trackFulfillmentCaptchaResources(f.page);
      await f.page.goto("https://site.test/register"); await expect.poll(() => hasSecureImgVerificationProfile(f.page)).toBe(true);
      const executor = new ProductionCaptchaChallengeExecutor({ callbackToken: "fixture-key-123456" }, { solve: solve as never, report });
      await expect(executor.executeCurrent(f.page, { workRef: "work-1", workerId: "worker-1", pageState: {} as never, deadlineAt: Date.now() + 45_000,
        advancedCaptchaEnabled: true, advancedCaptchaAuthorityExpiresAt: Date.now() + 45_000, repository: repository as never,
        sessionCookiePolicy: { kind: "fresh-registration", emptyContextProven: true } })).resolves.toMatchObject({
          kind: "BLOCKED", reason: "CAPTCHA_VERIFY_RESPONSE_REJECTED",
      });
      expect(report).toHaveBeenCalledWith("rucaptcha", "task-rejected", "incorrect", expect.anything(), expect.any(Number));
      expect(repository.settleCaptcha).toHaveBeenCalledWith("work-1", expect.objectContaining({ outcome: "REJECTED", applied: false }));
      expect(await f.page.locator("#captcha_table .td_selected").count()).toBe(0);
      expect(f.posts()).toBe(1);
    } finally { await f.close(); }
  }, 30_000);
});
