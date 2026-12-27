import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, ACCOUNT_IDENTITY_DISCOVERY_SCHEMA } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * Root2616: the stop evidence on a real discovery login in real Chromium, with the production runtime unmodified except
 * for the usual doubles (withPage hands this page over; entry navigation, plan and repository). The site is a
 * task-owned fixture served by the test context's own route at https://site.test (the structured-state contract needs
 * https without a port); every request is answered inside the browser, so nothing reaches any network. Synthetic
 * identifiers and passwords only. Each scenario runs twice, without and with capture, to show the business result,
 * the one submit and the request sequence are unchanged. Set ROOT2616_EXAMPLE_DIR to keep the bundles.
 */
const SITE = "https://site.test";
const IDENTIFIER = "member@example.test";
const PASSWORD = "synthetic-only-password";
const MASK = { r: 255, g: 0, b: 255 };

type Scenario = "verify" | "rejected" | "closed" | "exposed" | "short";
const LOGIN = (action: string, echoed = "", error = "") => `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title>
<style>body{font:16px sans-serif;margin:24px;background:#fff} label{display:block;margin-top:8px} input{display:block;width:280px;height:28px;font-size:16px}
.error{color:#b00020;margin:8px 0;padding:8px;border:1px solid #b00020;width:420px}</style></head><body>
<main><h1>Sign in</h1>${error ? `<div class="error" role="alert">${error}</div>` : ""}
<form method="post" action="${action}">
  <input type="hidden" name="__RequestVerificationToken" value="CfDJ8SyntheticAntiForgeryValue0123456789">
  <label for="login">Email</label><input id="login" name="login" type="email" autocomplete="username" value="${echoed}" required>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form></main></body></html>`;
const VERIFY = `<!doctype html><html><head><meta charset="utf-8"><title>Verify your account</title>
<style>body{font:16px sans-serif;margin:24px;background:#fff} input{display:block;width:200px;height:28px;font-size:16px;margin:8px 0}
.notice{background:#eef;padding:8px;width:520px}</style></head><body>
<main><h1>Protect your account</h1>
<p class="notice" role="status">We sent a confirmation code to ${IDENTIFIER}. Code 482 913 expires in 10 minutes.</p>
<p id="echo">Signed in as ${IDENTIFIER}</p>
<form method="post" action="/account/verify/confirm">
  <input type="hidden" name="__RequestVerificationToken" value="CfDJ8SyntheticAntiForgeryValue0123456789">
  <label for="code">Confirmation code</label><input id="code" name="code" type="text" autocomplete="one-time-code" inputmode="numeric" value="482913">
  <button type="submit">Confirm</button>
</form></main></body></html>`;

// R2 (privacy repair): standalone code/token text, an embedded frame echoing credentials, and finite CSS animation and
// transition listeners that a fast-forwarding screenshot would fire.
const EXPOSED = `<!doctype html><html><head><meta charset="utf-8"><title>Confirm sign-in</title>
<style>body{font:16px sans-serif;margin:24px;background:#fff} h2,p{margin:8px 0} iframe{display:block;width:420px;height:90px;border:1px solid #888}
@keyframes pulse{from{opacity:1}to{opacity:.95}} #anim{animation:pulse 60s 1;width:40px;height:10px;background:#0a0} #trans{transition:width 60s;width:10px;height:10px;background:#00a} #trans.go{width:300px}</style></head><body>
<main><h1>Confirm sign-in</h1>
<h2 id="otp">482913</h2>
<p id="tok">Session reference QWERTYUIOPASDFGHJKLZXCVBNMqwerty</p>
<p id="lab">Your code is A1B2</p>
<p id="plain">Nothing else is needed on this page.</p>
<iframe id="frame" srcdoc="<p>${IDENTIFIER}</p><input value='${PASSWORD}'>"></iframe>
<div id="anim"></div><div id="trans"></div>
<script>window.__ended = 0; const bump = () => { window.__ended += 1; };
document.getElementById("anim").addEventListener("animationend", bump); const t = document.getElementById("trans"); t.addEventListener("transitionend", bump);
requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add("go")));</script>
</main></body></html>`;
const SHORT_PASSWORD = "q7z";
const SHORT_ECHO = `<!doctype html><html><head><meta charset="utf-8"><title>Welcome back ${SHORT_PASSWORD}</title></head><body>
<main><h1>Welcome back</h1><p class="notice" role="status">Last password used: ${SHORT_PASSWORD}</p></main></body></html>`;

let browser: Browser;
let context: BrowserContext | null = null;
const seen: string[] = [];
const keep = process.env.ROOT2616_EXAMPLE_DIR;
const temporary: string[] = [];

beforeAll(async () => {
  // Optional local override for an already-cached browser build (no download); Playwright's own default otherwise.
  const executablePath = process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE || undefined;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
});
afterAll(async () => { await browser?.close(); for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });
afterEach(async () => { vi.restoreAllMocks(); await context?.close().catch(() => undefined); context = null; seen.length = 0; });

async function fixture(target: BrowserContext, scenario: Scenario, page: () => Page) {
  await target.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    seen.push(`${request.method()} ${url.origin === SITE ? url.pathname : "OTHER"}`);
    const html = (body: string) => route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, body });
    if (url.origin !== SITE) { await route.abort("blockedbyclient"); return; }
    if (request.method() === "GET" && url.pathname === "/login") {
      await html(LOGIN(scenario === "verify" ? "/account/verify" : scenario === "exposed" || scenario === "short" ? "/account/confirm" : "/session")); return;
    }
    if (request.method() === "POST" && url.pathname === "/account/verify") { await html(VERIFY); return; }
    if (request.method() === "POST" && url.pathname === "/account/confirm") { await html(scenario === "short" ? SHORT_ECHO : EXPOSED); return; }
    if (request.method() === "POST" && url.pathname === "/session") {
      if (scenario === "closed") { await page().close({ runBeforeUnload: false }).catch(() => undefined); return; }
      await html(LOGIN("/session", IDENTIFIER, `The password for ${IDENTIFIER} is not correct. Ref A1b2C3d4E5f6G7h8I9j0K.`)); return;
    }
    await route.fulfill({ status: 404, headers: { "content-type": "text/html" }, body: "<!doctype html><title>Not found</title>" });
  });
}

async function run(scenario: Scenario, artifactsDir: string | null, password = PASSWORD) {
  context = await browser.newContext({ viewport: { width: 900, height: 640 } });
  let page: Page | null = null;
  await fixture(context, scenario, () => page!);
  context.setDefaultTimeout(4_000);
  context.setDefaultNavigationTimeout(4_000);
  page = await context.newPage();
  const repository = { preparePlan: vi.fn(), plan: vi.fn(), admit: vi.fn(async () => ({ mutationIntentRef: "login-mutation-2616", operation: "LOGIN_SUBMIT" as const })) };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_unused"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
    vi.fn(async () => ({ loginIdentifier: IDENTIFIER, password, email: IDENTIFIER })) as never, authStates as never,
    undefined, undefined, artifactsDir ? { artifactsDir, buildCommit: "2616".padEnd(40, "0") } : undefined);
  const leased = context; const handed = page;
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](handed, leased, { blockedNavigation: () => null })) as never);
  vi.spyOn(runtime as any, "goto").mockImplementation((async (target: Page, url: string) => target.goto(url, { waitUntil: "domcontentloaded" })) as never);
  let plans = 0;
  vi.spyOn(runtime as any, "plannedActions").mockImplementation((async (_loaded: unknown, _worker: unknown, state: any) => {
    plans += 1;
    const fills = state.actions.filter((action: any) => action.tool === "FILL");
    return plans === 1 ? fills : [...fills, ...state.actions.filter((action: any) => action.derivedIntent === "LOGIN_SUBMIT")];
  }) as never);
  const loaded = {
    claim: { workRef: "work_2616", fulfillmentRef: "fulfillment:2616", runId: "run-2616", kind: "CLEAN_LOGIN", generation: 1, claimAttempt: 1,
      claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
    intent: { siteId: "site-1", ref: "attempt-2616", policyVersion: "policy-v1", canonicalOrigin: SITE, domain: "site.test" },
    execution: {
      conveyorAttemptId: `attempt-2616-${scenario}`, leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/login", accountRouteKind: null, existingCredentialRef: "credential-1",
      targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
      credential: { kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: IDENTIFIER, credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref" },
      accountProof: { origin: SITE, subject: IDENTIFIER, loginIdentifier: IDENTIFIER, binding: "synthetic-api-bound-discovery", expiresAt: new Date(Date.now() + 60_000).toISOString(),
        schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, entrypointPath: "/welcome" },
    },
    current: {},
  };
  const result = await runtime.execute(loaded as never, "worker-1") as Record<string, any>;
  return { result, page, repository, authStates, requests: [...seen], attemptId: loaded.execution.conveyorAttemptId };
}

const business = (result: Record<string, any>) => ({ kind: result.kind, outcome: result.outcome, pages: result.pages, operation: result.operation, diagnosticRef: result.diagnosticRef,
  mutationIntentRef: result.mutationIntentRef, authStateRef: result.authStateRef, blockers: result.pageState?.blockers?.map((b: any) => b.code),
  hasChallengeDiagnostic: Object.prototype.hasOwnProperty.call(result, "challengeDiagnostic") });

function artifactsRoot(scenario: Scenario) {
  if (keep) { const dir = join(keep, scenario); mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
  const dir = mkdtempSync(join(tmpdir(), `root2616-${scenario}-`)); temporary.push(dir); return dir;
}

/** Pixel colour at CSS (x, y) of a PNG, decoded in a separate blank test page (data: URL, no request). */
async function pixel(png: Buffer, x: number, y: number) {
  const probe = await browser.newPage();
  try {
    return await probe.evaluate(async ({ b64, x, y }) => {
      const image = new Image(); image.src = `data:image/png;base64,${b64}`; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d")!; ctx.drawImage(image, 0, 0);
      const [r, g, b] = ctx.getImageData(x, y, 1, 1).data; return { r, g, b };
    }, { b64: png.toString("base64"), x: Math.round(x), y: Math.round(y) });
  } finally { await probe.close(); }
}
const center = async (page: Page, selector: string) => { const box = (await page.locator(selector).boundingBox())!; return [box.x + box.width / 2, box.y + box.height / 2] as const; };

describe("Root2616 stop evidence in real Chromium (task-owned fixture)", () => {
  it("verification page: CHALLENGE_STOP unchanged, masked screenshot, redacted text and the exact decision inputs", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const plain = await run("verify", null);
    await context!.close(); context = null; seen.length = 0;
    const dir = artifactsRoot("verify");
    const captured = await run("verify", dir);
    expect(business(captured.result)).toEqual(business(plain.result));
    expect(captured.result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(captured.requests).toEqual(plain.requests);                 // no request added by the capture
    expect(captured.requests.filter((line) => line.startsWith("POST"))).toEqual(["POST /account/verify"]);   // one submit
    expect(captured.authStates.save).not.toHaveBeenCalled();
    const bundle = join(dir, `browser-stop-${captured.attemptId}`);
    expect(readdirSync(bundle).sort()).toEqual(["manifest.json", "screenshot.png"]);
    const raw = readFileSync(join(bundle, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw);
    for (const secret of [PASSWORD, IDENTIFIER, "482913", "482 913", "CfDJ8SyntheticAntiForgeryValue0123456789"]) expect(raw).not.toContain(secret);
    expect(manifest.stop).toMatchObject({ trigger: "IDENTITY_DISCOVERY_STOP", outcome: "CHALLENGE_STOP", stage: "observe" });
    // Since Root2692 (d6a35b5) this page (one VERIFICATION form, one one-time-code field, one submit) is a recognised e-mail-code
    // page: without a capability the login stops in the code-page branch, which decides before verificationEvidencePresent is
    // ever evaluated, so the exact decision inputs say NOT_EVALUATED (no re-read is recorded).
    expect(captured.result.loginEmailConfirmation).toEqual({ state: "REQUIRED_NO_CAPABILITY" });
    expect(manifest.decision).toEqual({ point: "POST_SUBMIT", blockerCount: 0, blockerCodes: [], blockerScopes: [], verificationEvidencePresent: "NOT_EVALUATED" });
    expect(manifest.atCapture).toMatchObject({ page: "READ", title: "Verify your account",
      address: { originClass: "CANONICAL", origin: SITE, path: "/account/verify", queryKeys: [], fragmentPresent: false },
      verificationTerms: { oneTimeCodeAutocomplete: { matched: true, visibleMatch: true }, nameContainsVerification: { matched: true, visibleMatch: false },
        nameContainsOtp: { matched: false, visibleMatch: false }, dataVerificationRequired: { matched: false, visibleMatch: false }, pathMatches: true } });
    expect(manifest.atCapture.visibleMessages).toEqual(["Protect your account", "We sent a confirmation code to [redacted]. Code [digits] expires in 10 minutes."]);
    expect(manifest.resultPageState).toMatchObject({ blockerCodes: [], verificationLikeControl: true });
    // A native form POST is a main-frame navigation: the passive watch counts it as a navigation, not a login request.
    expect(manifest.requests.loginReply).toMatchObject({ login: { requests: 0 }, navigations: 1 });
    const png = readFileSync(join(bundle, "screenshot.png"));
    expect(manifest.screenshot).toMatchObject({ status: "CAPTURED", file: "screenshot.png", bytes: png.length });
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
    expect(await pixel(png, ...(await center(captured.page!, "#code")))).toEqual(MASK);   // the code value is masked
    expect(await pixel(png, ...(await center(captured.page!, "#echo")))).toEqual(MASK);   // echoed identity text is masked
    expect(await pixel(png, 4, 4)).toEqual({ r: 255, g: 255, b: 255 });                   // the page itself is visible
  });

  it("rejected login: a hidden anti-forgery name alone made verificationEvidencePresent true, and the bundle shows it", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const plain = await run("rejected", null);
    await context!.close(); context = null; seen.length = 0;
    const dir = artifactsRoot("rejected");
    const captured = await run("rejected", dir);
    expect(business(captured.result)).toEqual(business(plain.result));
    expect(captured.result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(captured.requests).toEqual(plain.requests);
    expect(captured.requests.filter((line) => line.startsWith("POST"))).toEqual(["POST /session"]);
    const raw = readFileSync(join(dir, `browser-stop-${captured.attemptId}`, "manifest.json"), "utf8");
    for (const secret of [PASSWORD, IDENTIFIER, "A1b2C3d4E5f6G7h8I9j0K"]) expect(raw).not.toContain(secret);
    const manifest = JSON.parse(raw);
    expect(manifest.decision).toMatchObject({ blockerCount: 0, verificationEvidencePresent: true });
    expect(manifest.atCapture.verificationTerms).toEqual({ oneTimeCodeAutocomplete: { matched: false, visibleMatch: false }, nameContainsVerification: { matched: true, visibleMatch: false },
      nameContainsOtp: { matched: false, visibleMatch: false }, dataVerificationRequired: { matched: false, visibleMatch: false }, pathMatches: false });
    expect(manifest.atCapture.visibleMessages).toEqual(["Sign in", "The password for [redacted] is not correct. Ref [token]."]);
    expect(manifest.resultPageState).toMatchObject({ surfaceRoles: ["LOGIN"], verificationLikeControl: false });
    const png = readFileSync(join(dir, `browser-stop-${captured.attemptId}`, "screenshot.png"));
    expect(await pixel(png, ...(await center(captured.page!, "#login")))).toEqual(MASK);  // the echoed identifier value is masked
  });

  it("page closed by the submit: the uncertain result is unchanged and the bundle says PAGE_CLOSED without an image", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const plain = await run("closed", null);
    await context!.close(); context = null; seen.length = 0;
    const dir = artifactsRoot("closed");
    const captured = await run("closed", dir);
    expect(business(captured.result)).toEqual(business(plain.result));
    expect(captured.result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "login-mutation-2616" });
    const bundle = join(dir, `browser-stop-${captured.attemptId}`);
    expect(readdirSync(bundle)).toEqual(["manifest.json"]);
    const manifest = JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8"));
    expect(manifest.stop).toMatchObject({ trigger: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: captured.result.diagnosticRef });
    expect(manifest.atCapture).toMatchObject({ page: "PAGE_CLOSED", address: null, verificationTerms: null });
    expect(manifest.screenshot).toEqual({ status: "PAGE_CLOSED", file: null });
  });
});

describe("Root2616 R2 privacy repair in real Chromium (task-owned fixture)", () => {
  it("standalone code/token text and an embedded frame are masked; finite animations are not fast-forwarded", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const plain = await run("exposed", null);
    const plainEnded = await plain.page!.evaluate(() => (window as any).__ended);
    await context!.close(); context = null; seen.length = 0;
    const dir = artifactsRoot("exposed");
    const captured = await run("exposed", dir);
    expect(business(captured.result)).toEqual(business(plain.result));
    expect(captured.result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(captured.requests).toEqual(plain.requests);
    expect(captured.requests.filter((line) => line.startsWith("POST"))).toEqual(["POST /account/confirm"]);
    expect(captured.page!.isClosed()).toBe(false);
    // The page's own animationend/transitionend handlers ran no more often than without the capture (60 s finite effects).
    expect(await captured.page!.evaluate(() => (window as any).__ended)).toBe(plainEnded);
    expect(plainEnded).toBe(0);
    const bundle = join(dir, `browser-stop-${captured.attemptId}`);
    expect(readdirSync(dir)).toEqual([`browser-stop-${captured.attemptId}`]);   // no temporary left behind
    const raw = readFileSync(join(bundle, "manifest.json"), "utf8");
    for (const secret of [PASSWORD, IDENTIFIER, "482913", "QWERTYUIOPASDFGHJKLZXCVBNMqwerty", "A1B2"]) expect(raw).not.toContain(secret);
    const manifest = JSON.parse(raw);
    expect(manifest.atCapture.visibleMessages).toEqual(["Confirm sign-in", "[digits]"]);
    expect(manifest.screenshot).toMatchObject({ status: "CAPTURED", file: "screenshot.png" });
    const png = readFileSync(join(bundle, "screenshot.png"));
    for (const selector of ["#otp", "#tok", "#lab", "#frame"]) expect(await pixel(png, ...(await center(captured.page!, selector))), selector).toEqual(MASK);
    expect(await pixel(png, ...(await center(captured.page!, "#plain")))).not.toEqual(MASK);   // ordinary text stays readable
  });

  it("a short known credential echoed on the page: no image, no visible text, result unchanged", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const plain = await run("short", null, SHORT_PASSWORD);
    await context!.close(); context = null; seen.length = 0;
    const dir = artifactsRoot("short");
    const captured = await run("short", dir, SHORT_PASSWORD);
    expect(business(captured.result)).toEqual(business(plain.result));
    expect(captured.result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(captured.requests).toEqual(plain.requests);
    expect(captured.requests.filter((line) => line.startsWith("POST"))).toEqual(["POST /account/confirm"]);
    const bundle = join(dir, `browser-stop-${captured.attemptId}`);
    expect(readdirSync(bundle)).toEqual(["manifest.json"]);
    const raw = readFileSync(join(bundle, "manifest.json"), "utf8");
    expect(raw).not.toContain(SHORT_PASSWORD);
    const manifest = JSON.parse(raw);
    expect(manifest.screenshot).toEqual({ status: "PRIVACY_UNASSURED", file: null });
    expect(manifest.atCapture).toMatchObject({ page: "READ", title: null, visibleMessages: [], textWithheld: "SHORT_KNOWN_CREDENTIAL" });
    expect(manifest.decision).toMatchObject({ verificationEvidencePresent: true });
  });
});
