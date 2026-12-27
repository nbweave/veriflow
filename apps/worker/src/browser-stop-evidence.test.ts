import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachBrowserResourceObserver, readPageReadiness, type BrowserResourceObserver } from "./browser-resource-observation";
import {
  BROWSER_STOP_EVIDENCE_MAX_MS,
  browserStopBundleName,
  browserStopEvidenceScope,
  browserStopRecorder,
  browserStopTrigger,
  browserStopTriggerForError,
  captureBrowserStopEvidence,
  redactVisibleText,
  sanitizeBrowserAddress,
  stopDecisionInputs,
  VERIFICATION_EVIDENCE_PATH_PATTERN,
  VERIFICATION_EVIDENCE_SELECTORS,
  withBrowserStopEvidence,
} from "./browser-stop-evidence";

// Root2616 focused checks: trigger selection, redaction, closed page, deadline, failure isolation and the private bundle.
// Synthetic values only. No browser here (see browser-stop-evidence.browser.test.ts for real Chromium).
const SECRET = "synthetic-only-password";
const IDENTIFIER = "member@example.test";
const roots: string[] = [];
const root = () => { const dir = mkdtempSync(join(tmpdir(), "root2616-unit-")); roots.push(dir); return dir; };
afterEach(() => { vi.restoreAllMocks(); for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const loaded = (claimExpiresAt = new Date(Date.now() + 60_000).toISOString()) => ({
  claim: { runId: "run-1", workRef: "work_1", kind: "CLEAN_LOGIN", generation: 1, claimExpiresAt },
  intent: { canonicalOrigin: "https://site.test" },
  execution: { conveyorAttemptId: "attempt-1" },
});
const scopeFor = (artifactsDir: string, claimExpiresAt?: string) => browserStopEvidenceScope({ artifactsDir, buildCommit: "a".repeat(40) }, loaded(claimExpiresAt), 2, [SECRET, IDENTIFIER, null])!;
const stop = browserStopTrigger({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [], mutationIntentRef: "login-mutation-1" })!;
const quiet = () => undefined;

describe("Root2616 browser stop evidence (unit)", () => {
  it("keeps the exact verificationEvidencePresent terms (source-text equality with the runtime predicate)", () => {
    const runtime = readFileSync(join(__dirname, "fulfillment-live-browser-runtime.ts"), "utf8");
    const body = runtime.slice(runtime.indexOf("async function verificationEvidencePresent(page: Page)"));
    const predicate = body.slice(0, body.indexOf("\n}\n"));
    expect(predicate).toContain(`document.querySelector('${VERIFICATION_EVIDENCE_SELECTORS.join(", ")}')`);
    expect(predicate).toContain(`/${VERIFICATION_EVIDENCE_PATH_PATTERN.source}/${VERIFICATION_EVIDENCE_PATH_PATTERN.flags}.test(location.pathname)`);
  });

  it("selects stops and (Root3470) discovery NONE: stopped, uncertain, not-started and discovery CHALLENGE_STOP/LANDING_UNSUPPORTED/NONE", () => {
    const kinds = [
      [{ kind: "WORK_STOPPED", diagnosticRef: "login_blocked:captcha" }, "WORK_STOPPED"],
      [{ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "login_submit:no_watch:stage:observe:error:unknown:state:unobserved" }, "MUTATION_DISPATCH_UNCERTAIN"],
      [{ kind: "MUTATION_DISPATCH_NOT_STARTED", diagnosticRef: "x" }, "MUTATION_DISPATCH_NOT_STARTED"],
      [{ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] }, "IDENTITY_DISCOVERY_STOP"],
      [{ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "LANDING_UNSUPPORTED", pages: [] }, "IDENTITY_DISCOVERY_STOP"],
      [{ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES", pages: [] }, null],
      [{ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE", pages: [] }, "IDENTITY_DISCOVERY_STOP"],
      [{ kind: "CLEAN_LOGIN_COMPLETED" }, null],
      [null, null],
    ] as const;
    for (const [result, expected] of kinds) expect(browserStopTrigger(result)?.trigger ?? null).toBe(expected);
    expect(browserStopTrigger({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE", pages: [] })?.outcome).toBe("NONE");
    expect(browserStopTrigger({ kind: "WORK_STOPPED", diagnosticRef: "has spaces and https://x.test/?a=b" })?.diagnosticRef).toBe("unrecognized");
    expect(browserStopTriggerForError(Object.assign(new Error("Timeout 1500ms exceeded"), { name: "TimeoutError" }))).toMatchObject({ trigger: "EXCEPTION", exceptionCategory: "timeout" });
  });

  it("records the decision inputs exactly, keeping the blocker short-circuit as NOT_EVALUATED", () => {
    expect(stopDecisionInputs("POST_SUBMIT", [{ code: "CAPTCHA", scope: "PAGE" }, { code: "MFA", scope: "SURFACE" }, { code: "CAPTCHA", scope: "PAGE" }], null))
      .toEqual({ point: "POST_SUBMIT", blockerCount: 3, blockerCodes: ["CAPTCHA", "MFA"], blockerScopes: ["PAGE", "SURFACE"], verificationEvidencePresent: "NOT_EVALUATED" });
    expect(stopDecisionInputs("POST_SUBMIT", [], true)).toMatchObject({ blockerCount: 0, verificationEvidencePresent: true });
    expect(stopDecisionInputs("DISCOVERY_GET", [{ code: "<script>", scope: 1 }], null, { verificationTerm: undefined })).toMatchObject({ blockerCodes: ["OTHER"], blockerScopes: ["OTHER"] });
    expect(stopDecisionInputs("DISCOVERY_GET", [], true, { verificationTerm: "VERIFICATION_PATH" })).toMatchObject({ verificationTerm: "VERIFICATION_PATH" });
    expect(stopDecisionInputs("POST_SUBMIT", [], null, { authenticated: false })).toMatchObject({ authenticated: false, verificationEvidencePresent: "NOT_EVALUATED" });
  });

  it("redacts credential values, e-mails, URLs, tokens and digit runs, and bounds the text", () => {
    const text = `Wrong password ${SECRET} for ${IDENTIFIER}; code 123 456 sent; see https://site.test/reset?token=abc; ref A1b2C3d4E5f6G7h8I9j0K; year ok`;
    const redacted = redactVisibleText(text, [SECRET, IDENTIFIER], 200);
    expect(redacted).toBe("Wrong password [redacted] for [redacted]; code [digits] sent; see [url] ref [token]; year ok");
    // R2: one unbroken 500-character run is now an opaque token, so the length bound is shown on ordinary words.
    expect(redactVisibleText("word ".repeat(100), [], 160)).toHaveLength(160);
    expect(redactVisibleText("x".repeat(500), [], 160)).toBe("[token]");
    expect(redactVisibleText("Contact OTHER.Person@Mail.Example.org now", [], 100)).toBe("Contact [email] now");
  });

  it("keeps only a same-origin path with identifier segments replaced and query key names", () => {
    expect(sanitizeBrowserAddress("https://elsewhere.test/account?token=secretvalue#frag", "https://site.test", [SECRET]))
      .toEqual({ originClass: "OTHER", origin: null, path: null, queryKeys: ["token"], fragmentPresent: true, credentialsPresent: false });
    expect(sanitizeBrowserAddress("https://user:pw@site.test/a", "https://site.test", [])).toMatchObject({ originClass: "CANONICAL", path: "/a", credentialsPresent: true });
    expect(sanitizeBrowserAddress("about:blank", "https://site.test", [])).toMatchObject({ originClass: "OPAQUE", origin: null, path: null });
    const same = sanitizeBrowserAddress(`https://site.test/account/verify/123456/${encodeURIComponent(IDENTIFIER)}/a1B2c3D4e5F6g7H8i9J0k1L2?token=secretvalue&next=%2Fhome#frag`, "https://site.test", [SECRET, IDENTIFIER]);
    expect(same).toEqual({ originClass: "CANONICAL", origin: "https://site.test", path: "/account/verify/:id/:redacted/:token", queryKeys: ["next", "token"], fragmentPresent: true, credentialsPresent: false });
    expect(JSON.stringify(same)).not.toContain("secretvalue");
  });

  it("is off without an artifacts root, and returns the callback itself", () => {
    expect(browserStopEvidenceScope({}, loaded(), 2, [])).toBeNull();
    expect(browserStopEvidenceScope({ artifactsDir: "/x" }, { ...loaded(), claim: { ...loaded().claim, runId: "bad id" } }, 2, [])).toBeNull();
    const run = async () => "result";
    expect(withBrowserStopEvidence(null, browserStopRecorder(), run)).toBe(run);
    expect(scopeFor("/x").secrets).toEqual([SECRET, IDENTIFIER]);
  });

  it("closed page: finite PAGE_CLOSED, no page call, manifest only, private modes", async () => {
    const dir = root();
    const page = { isClosed: vi.fn(() => true), evaluate: vi.fn(), screenshot: vi.fn(), locator: vi.fn(), getByText: vi.fn() };
    const recorder = browserStopRecorder();
    recorder.decision = stopDecisionInputs("POST_SUBMIT", [], true);
    const outcome = await captureBrowserStopEvidence(page as never, scopeFor(dir), recorder, stop, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "PAGE_CLOSED", screenshot: "PAGE_CLOSED", ref: "browser-stop-attempt-1/manifest.json" });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.screenshot).not.toHaveBeenCalled();
    const bundle = join(dir, browserStopBundleName("attempt-1"));
    expect(readdirSync(bundle)).toEqual(["manifest.json"]);
    expect(lstatSync(bundle).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(bundle, "manifest.json")).mode & 0o777).toBe(0o600);
    const manifest = JSON.parse(readFileSync(join(bundle, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ schemaVersion: "browser-stop-evidence/v1", subject: { runId: "run-1", conveyorAttemptId: "attempt-1", workRef: "work_1", mutationIntentRef: "login-mutation-1" },
      stop: { trigger: "IDENTITY_DISCOVERY_STOP", outcome: "CHALLENGE_STOP", stage: "pre_submit" }, decision: { verificationEvidencePresent: true },
      atCapture: { page: "PAGE_CLOSED", address: null, verificationTerms: null }, screenshot: { status: "PAGE_CLOSED", file: null } });
    expect(readdirSync(dir).filter((name) => name.startsWith(".browser-stop-"))).toEqual([]);   // no temporary left behind
  });

  it("no capture inside the reserve before the deadline (finite DEADLINE, no page call)", async () => {
    const dir = root();
    const page = { isClosed: vi.fn(() => false), evaluate: vi.fn(), screenshot: vi.fn(), locator: vi.fn(), getByText: vi.fn() };
    const outcome = await captureBrowserStopEvidence(page as never, scopeFor(dir, new Date(Date.now() + 3_000).toISOString()), browserStopRecorder(), stop, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "DEADLINE", screenshot: "DEADLINE" });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.screenshot).not.toHaveBeenCalled();
  });

  it("read and screenshot failures stay finite; an error text that carries a credential never reaches the bundle", async () => {
    const dir = root();
    const page = { isClosed: vi.fn(() => false), locator: vi.fn(() => ({})), getByText: vi.fn(() => ({})),
      evaluate: vi.fn(async () => { throw new Error(`evaluate failed near ${SECRET}`); }),
      screenshot: vi.fn(async () => { throw new Error(`locator getByText('${IDENTIFIER}') timed out`); }) };
    const outcome = await captureBrowserStopEvidence(page as never, scopeFor(dir), browserStopRecorder(), stop, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "READ_FAILED", screenshot: "FAILED" });
    const bytes = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    expect(bytes).not.toContain(SECRET);
    expect(bytes).not.toContain(IDENTIFIER);
  });

  it("a screenshot that never settles is cut at the bound", async () => {
    const dir = root();
    const page = { isClosed: vi.fn(() => false), locator: vi.fn(() => ({})), getByText: vi.fn(() => ({})),
      evaluate: vi.fn(async () => ({ href: "https://site.test/x", title: "t", messages: [], terms: [0, 1, 2, 3].map(() => ({ matched: false, visible: false })), pathTerm: false })),
      screenshot: vi.fn(() => new Promise(() => undefined)) };
    const startedAt = Date.now();
    const outcome = await captureBrowserStopEvidence(page as never, scopeFor(dir), browserStopRecorder(), stop, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "READ", screenshot: "DEADLINE" });
    expect(Date.now() - startedAt).toBeLessThan(BROWSER_STOP_EVIDENCE_MAX_MS + 500);
  });

  it("one bundle per attempt: a later stop keeps the first bundle", async () => {
    const dir = root();
    const closed = { isClosed: () => true };
    await captureBrowserStopEvidence(closed as never, scopeFor(dir), browserStopRecorder(), stop, quiet);
    const first = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    const second = await captureBrowserStopEvidence(closed as never, scopeFor(dir), browserStopRecorder(), browserStopTriggerForError(new Error("x")), quiet);
    expect(second.status).toBe("ALREADY_PRESENT");
    expect(readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8")).toBe(first);
  });

  it("the wrapper returns the same result object and rethrows the same error, also when the bundle cannot be written", async () => {
    const missingRoot = join(tmpdir(), "root2616-missing-root-does-not-exist");
    const page = { isClosed: () => true };
    const result = { kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] };
    const wrapped = withBrowserStopEvidence(scopeFor(missingRoot), browserStopRecorder(), async () => result);
    expect(await wrapped(page as never, {}, {})).toBe(result);
    const error = new Error("original");
    const failing = withBrowserStopEvidence(scopeFor(root()), browserStopRecorder(), async () => { throw error; });
    await expect(failing(page as never, {}, {})).rejects.toBe(error);
    const completed = { kind: "CLEAN_LOGIN_COMPLETED" };
    const dir = root();
    expect(await withBrowserStopEvidence(scopeFor(dir), browserStopRecorder(), async () => completed)(page as never, {}, {})).toBe(completed);
    expect(readdirSync(dir)).toEqual([]);   // not a stop: no bundle
  });
});

// Root3470: a typed discovery NONE is captured (same masked bundle, same bounds) with the validated value-free admission facts.
describe("Root3470 discovery NONE capture with admission diagnostics", () => {
  const none = browserStopTrigger({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE", pages: [], mutationIntentRef: "login-mutation-1" })!;
  // Root3498 M5/M7: schema v2 (utf8Valid with its scope even after an earlier failed check, and the anchors-only flag).
  const facts = () => ({ schema: "identity-discovery-admission-diagnostics/v6", remainingMsAtStart: 50000, landing: { route: "BARE_ROOT_FALLBACK", queryPresent: true, hashPresent: false }, linksSelected: 0,
    pages: [{ role: "LANDING", result: "BODY_OVER_CAP", contentTypeAccepted: true, contentTypeClass: "TEXT_HTML", charsetAccepted: true, charsetClass: "UTF8",
      bodyBytes: 1048577, bodyWithinCap: false, beforeDeadlineAtBody: true, utf8Valid: false, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: true, getFailureClass: null,
      timeoutMs: 15000, elapsedMs: 120, responseCommitted: true, proofFieldDiagnostics: null }], outcome: "NONE" }) as never;
  const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8"));

  it("keeps validated diagnostics in the private manifest (stop outcome NONE)", async () => {
    const dir = root(); const recorder = browserStopRecorder(); recorder.discovery = facts();
    const outcome = await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(dir), recorder, none, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "PAGE_CLOSED" });
    const manifest = manifestOf(dir);
    expect(manifest.stop).toMatchObject({ trigger: "IDENTITY_DISCOVERY_STOP", outcome: "NONE" });
    expect(manifest.discoveryAdmissionStatus).toBe("RECORDED");
    expect(manifest.discoveryAdmission).toEqual(JSON.parse(JSON.stringify(facts())));
  });
  it("drops diagnostics the closed validator refuses, and says so; none recorded is NOT_RECORDED", async () => {
    const dir = root(); const recorder = browserStopRecorder();
    recorder.discovery = { ...(facts() as object), landing: { route: "DIRECT", queryPresent: false, hashPresent: false, url: "https://site.test/?cache=x" } } as never;
    await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(dir), recorder, none, quiet);
    const raw = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    expect(JSON.parse(raw)).toMatchObject({ discoveryAdmission: null, discoveryAdmissionStatus: "INVALID_DROPPED" });
    expect(raw).not.toContain("cache=x");
    const other = root();
    await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(other), browserStopRecorder(), none, quiet);
    expect(manifestOf(other)).toMatchObject({ discoveryAdmission: null, discoveryAdmissionStatus: "NOT_RECORDED" });
  });
  it("Root3498 M7: the manifest keeps the v2 UTF-8 and anchors-only facts, and drops a v1-shaped or extended row", async () => {
    const dir = root(); const recorder = browserStopRecorder(); recorder.discovery = facts();
    await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(dir), recorder, none, quiet);
    expect(manifestOf(dir).discoveryAdmission.pages[0]).toMatchObject({ utf8Valid: false, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: true });
    const v1 = { ...(facts() as any), schema: "identity-discovery-admission-diagnostics/v1" };
    const v3 = { ...(facts() as any), schema: "identity-discovery-admission-diagnostics/v3" };
    const v4 = { ...(facts() as any), schema: "identity-discovery-admission-diagnostics/v4" };
    const v5 = { ...(facts() as any), schema: "identity-discovery-admission-diagnostics/v5" };
    const underCapBodyOver = { ...(facts() as any), pages: [{ ...(facts() as any).pages[0], bodyBytes: 1048576 }] };
    const { utf8Scope: _scope, anchorsOnlyHarvest: _flag, ...v1Row } = (facts() as any).pages[0];
    const extended = { ...(facts() as any), pages: [{ ...(facts() as any).pages[0], harvestedLinks: 3 }] };
    for (const value of [v1, v3, v4, v5, underCapBodyOver, { ...(facts() as any), pages: [{ ...v1Row, utf8Valid: null }] }, extended]) {
      const other = root(); const r = browserStopRecorder(); r.discovery = value as never;
      await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(other), r, none, quiet);
      expect(manifestOf(other)).toMatchObject({ discoveryAdmission: null, discoveryAdmissionStatus: "INVALID_DROPPED" });
    }
  });
  it("the wrapper now captures a NONE result before teardown and still returns the same result object; CANDIDATES stays uncaptured", async () => {
    const dir = root(); const recorder = browserStopRecorder(); recorder.discovery = facts();
    const result = { kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE", pages: [] };
    expect(await withBrowserStopEvidence(scopeFor(dir), recorder, async () => result)({ isClosed: () => true } as never, {}, {})).toBe(result);
    expect(readdirSync(dir)).toEqual([browserStopBundleName("attempt-1")]);
    const candidates = root();
    const found = { kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES", pages: [] };
    expect(await withBrowserStopEvidence(scopeFor(candidates), browserStopRecorder(), async () => found)({ isClosed: () => true } as never, {}, {})).toBe(found);
    expect(readdirSync(candidates)).toEqual([]);
  });
});

// Root2616 R2 (privacy repair, coordinator 2637/2636): written before the fix and run RED against v1 first.
describe("Root2616 R2 privacy: text, frames, short credentials, passive screenshot options", () => {
  const readyPage = (extra: Record<string, unknown> = {}) => ({
    isClosed: vi.fn(() => false),
    locator: vi.fn((selector: string) => ({ kind: "locator", selector })),
    getByText: vi.fn((text: string | RegExp) => ({ kind: "text", text })),
    evaluate: vi.fn(async () => ({ href: "https://site.test/account/confirm", title: "Welcome q7z", messages: ["Hello q7z, your code is A1B2"],
      terms: [0, 1, 2, 3].map(() => ({ matched: false, visible: false })), pathTerm: true })),
    screenshot: vi.fn(async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])),
    ...extra,
  });

  it("redacts labelled values and long opaque tokens regardless of letter/digit mix", () => {
    expect(redactVisibleText("Your code is A1B2. Token: QWERTYUIOPASDFGHJKLZXCVBNMqwerty. Password is incorrect.", [], 200))
      .toBe("Your code is [redacted]. Token: [redacted]. Password is incorrect.");
    expect(redactVisibleText("Reference QWERTYUIOPASDFGHJKLZXCVBNMqwerty ok", [], 200)).toBe("Reference [token] ok");
    expect(redactVisibleText("Short id ab12cd34ef56gh78 here", [], 200)).toBe("Short id [token] here");
    expect(redactVisibleText("Confirmation code expires soon", [], 200)).toBe("Confirmation code expires soon");
  });

  it("treats a long letter-only path segment as a token in the address", () => {
    expect(sanitizeBrowserAddress("https://site.test/reset/QWERTYUIOPASDFGHJKLZXCVBNMqwerty", "https://site.test", []).path).toBe("/reset/:token");
  });

  it("keeps every non-empty known credential; a short one withholds the image and the visible text", async () => {
    const dir = root();
    const scope = browserStopEvidenceScope({ artifactsDir: dir }, loaded(), 2, [SECRET, "q7z", ""])!;
    expect(scope.secrets).toEqual([SECRET, "q7z"]);
    const page = readyPage();
    const outcome = await captureBrowserStopEvidence(page as never, scope, browserStopRecorder(), stop, quiet);
    expect(outcome).toMatchObject({ status: "WRITTEN", page: "READ", screenshot: "PRIVACY_UNASSURED" });
    expect(page.screenshot).not.toHaveBeenCalled();
    const raw = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    expect(raw).not.toContain("q7z");
    const manifest = JSON.parse(raw);
    expect(manifest.atCapture).toMatchObject({ title: null, visibleMessages: [], textWithheld: "SHORT_KNOWN_CREDENTIAL", address: { path: "/account/confirm" } });
    expect(manifest.screenshot).toEqual({ status: "PRIVACY_UNASSURED", file: null });
  });

  it("masks whole embedded frames and every redaction-worthy text pattern, with animations left as the page runs them", async () => {
    const dir = root();
    const page = readyPage({ evaluate: vi.fn(async () => ({ href: "https://site.test/x", title: "t", messages: [], terms: [0, 1, 2, 3].map(() => ({ matched: false, visible: false })), pathTerm: false })) });
    await captureBrowserStopEvidence(page as never, scopeFor(dir), browserStopRecorder(), stop, quiet);
    const options = (page.screenshot.mock.calls[0] as unknown[])[0] as { animations?: string; caret?: string; mask: Array<{ kind: string; selector?: string; text?: unknown }> };
    expect(options.animations === undefined || options.animations === "allow").toBe(true);
    expect(options.caret).toBe("initial");
    expect(options.mask.some((mask) => mask.kind === "locator" && /iframe/u.test(String(mask.selector)) && /embed/u.test(String(mask.selector)))).toBe(true);
    const patterns = options.mask.filter((mask) => mask.text instanceof RegExp).map((mask) => mask.text as RegExp);
    for (const sample of ["482913", "482 913", "other.person@mail.example.org", "https://x.test/a?b=c", "QWERTYUIOPASDFGHJKLZXCVBNMqwerty", "ab12cd34ef56gh78", "Your code is A1B2"]) {
      expect(patterns.some((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(sample)), sample).toBe(true);
    }
    expect(patterns.some((pattern) => pattern.test("Password is incorrect"))).toBe(false);
  });
});

// Root3498 M2: the wrapper attaches the passive resource observer; its closed, value-free block goes into the same manifest.
describe("Root3498 M2 resource observation in the stop bundle", () => {
  const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8"));
  const EVENTS = ["request", "response", "requestfinished", "requestfailed", "pageerror", "console"];
  const PAGE_READ = { href: "https://site.test/feed", title: "t", messages: [], terms: [0, 1, 2, 3].map(() => ({ matched: false, visible: false })), pathTerm: false };
  const RAW_READINESS = { readyState: "interactive", styleSheets: 0, stylesheetLinks: 2, stylesheetLinksSettled: 0, fontsStatus: "loading", titlePresent: false, dclEnd: 900, now: 1000 };
  const livePage = (readiness: unknown = RAW_READINESS) => {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      mainFrame: () => "main",
      isClosed: vi.fn(() => false), locator: vi.fn(() => ({})), getByText: vi.fn(() => ({})),
      evaluate: vi.fn(async (fn: unknown) => (fn === readPageReadiness ? readiness : PAGE_READ)),
      screenshot: vi.fn(async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])),
    });
  };
  const req = (url: string, resourceType: string, navigation = false) => ({ url: () => url, resourceType: () => resourceType, isNavigationRequest: () => navigation, frame: () => "main", failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }) });
  const traffic = (page: EventEmitter) => {
    const doc = req("https://site.test/feed?cache=SENTINELQ", "document", true); page.emit("request", doc); page.emit("response", { request: () => doc, status: () => 200 }); page.emit("requestfinished", doc);
    const css = req("https://cdn.secret-host.example/app.css", "stylesheet"); page.emit("request", css); page.emit("requestfailed", css);
    page.emit("request", req("https://site.test/late.css", "stylesheet"));
    page.emit("pageerror", new Error("SENTINELERR")); page.emit("console", { type: () => "error", text: () => "SENTINELCONSOLE" });
  };

  it("a stop records counts and readiness at capture, returns the same result, and detaches every listener", async () => {
    const dir = root(); const page = livePage();
    const result = { kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE", pages: [] };
    const returned = await withBrowserStopEvidence(scopeFor(dir), browserStopRecorder(), async (p: any) => {
      for (const event of EVENTS) expect(p.listenerCount(event)).toBe(1);
      traffic(p); return result;
    })(page as never, {}, {});
    expect(returned).toBe(result);
    for (const event of EVENTS) expect(page.listenerCount(event)).toBe(0);
    const raw = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    const manifest = JSON.parse(raw);
    expect(manifest.resourceObservationStatus).toBe("RECORDED");
    expect(manifest.resourceObservation.requests.currentDocument.rows).toEqual([
      { resourceType: "document", origin: "SAME_ORIGIN", outcome: "2XX", failureClass: null, count: 1 },
      { resourceType: "stylesheet", origin: "SAME_ORIGIN", outcome: "PENDING", failureClass: null, count: 1 },
      { resourceType: "stylesheet", origin: "CROSS_ORIGIN", outcome: "FAILED", failureClass: "BLOCKED_BY_CLIENT", count: 1 },
    ]);
    expect(manifest.resourceObservation).toMatchObject({ mainFrameNavigations: 1, pageErrors: 1, consoleErrors: 1, listenerErrors: 0,
      readiness: { status: "READ", readyState: "INTERACTIVE", styleSheets: 0, stylesheetLinks: 2, stylesheetLinksSettled: 0, fontsStatus: "LOADING", titlePresent: false, sinceDomContentLoaded: "LT_500MS" } });
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    expect(page.evaluate.mock.calls[1]![0]).toBe(readPageReadiness);
    for (const sentinel of ["SENTINELQ", "secret-host", "SENTINELERR", "SENTINELCONSOLE", "late.css"]) expect(raw).not.toContain(sentinel);
  });

  it("an exception stop records the block too, rethrows the same error and detaches", async () => {
    const dir = root(); const page = livePage(); const error = new Error("original");
    await expect(withBrowserStopEvidence(scopeFor(dir), browserStopRecorder(), async (p: any) => { traffic(p); throw error; })(page as never, {}, {})).rejects.toBe(error);
    for (const event of EVENTS) expect(page.listenerCount(event)).toBe(0);
    expect(manifestOf(dir)).toMatchObject({ stop: { trigger: "EXCEPTION" }, resourceObservationStatus: "RECORDED", resourceObservation: { pageErrors: 1 } });
  });

  it("a non-stop result writes nothing and still detaches; a closed page keeps counts with readiness NOT_ATTEMPTED", async () => {
    const none = root(); const page = livePage();
    const found = { kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES", pages: [] };
    expect(await withBrowserStopEvidence(scopeFor(none), browserStopRecorder(), async (p: any) => { traffic(p); return found; })(page as never, {}, {})).toBe(found);
    expect(readdirSync(none)).toEqual([]);
    for (const event of EVENTS) expect(page.listenerCount(event)).toBe(0);
    const dir = root(); const closed = Object.assign(livePage(), { isClosed: vi.fn(() => true) });
    await withBrowserStopEvidence(scopeFor(dir), browserStopRecorder(), async (p: any) => { traffic(p); return { kind: "WORK_STOPPED", diagnosticRef: "x" }; })(closed as never, {}, {});
    expect(closed.evaluate).not.toHaveBeenCalled();
    expect(manifestOf(dir)).toMatchObject({ resourceObservationStatus: "RECORDED", resourceObservation: { pageErrors: 1, readiness: { status: "NOT_ATTEMPTED", readyState: null } } });
  });

  it("a failing or hostile readiness read stays finite; an invalid or throwing observer block is dropped, never the bundle", async () => {
    const failing = root(); const page = livePage();
    page.evaluate.mockImplementation((async (fn: unknown) => { if (fn === readPageReadiness) throw new Error("https://secret-host.example SENTINELERR"); return PAGE_READ; }) as never);
    await captureBrowserStopEvidence(page as never, scopeFor(failing), browserStopRecorder(), stop, quiet, attachBrowserResourceObserver(page as never, "https://site.test"));
    const failed = readFileSync(join(failing, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    expect(JSON.parse(failed)).toMatchObject({ resourceObservationStatus: "RECORDED", resourceObservation: { readiness: { status: "READ_FAILED" } }, screenshot: { status: "CAPTURED" } });
    expect(failed).not.toMatch(/secret-host|SENTINELERR/u);
    const hostile = root(); const page2 = livePage({ readyState: "https://secret-host.example/SENTINEL", titlePresent: "SENTINELTITLE", styleSheets: "x" });
    await captureBrowserStopEvidence(page2 as never, scopeFor(hostile), browserStopRecorder(), stop, quiet, attachBrowserResourceObserver(page2 as never, "https://site.test"));
    const hostileRaw = readFileSync(join(hostile, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
    expect(JSON.parse(hostileRaw).resourceObservation.readiness).toMatchObject({ status: "READ", readyState: "OTHER", titlePresent: null, styleSheets: null });
    expect(hostileRaw).not.toMatch(/secret-host|SENTINEL/u);
    const forged: BrowserResourceObserver = { observation: () => ({ schema: "browser-resource-observation/v1", url: "https://secret-host.example/SENTINEL" }) as never, detach: () => undefined };
    const throwing: BrowserResourceObserver = { observation: () => { throw new Error("SENTINEL"); }, detach: () => undefined };
    for (const observer of [forged, throwing]) {
      const dir = root();
      const outcome = await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(dir), browserStopRecorder(), stop, quiet, observer);
      expect(outcome.status).toBe("WRITTEN");
      const raw = readFileSync(join(dir, browserStopBundleName("attempt-1"), "manifest.json"), "utf8");
      expect(JSON.parse(raw)).toMatchObject({ resourceObservation: null, resourceObservationStatus: "INVALID_DROPPED" });
      expect(raw).not.toMatch(/secret-host|SENTINEL/u);
    }
    const plain = root();
    await captureBrowserStopEvidence({ isClosed: () => true } as never, scopeFor(plain), browserStopRecorder(), stop, quiet);
    expect(manifestOf(plain)).toMatchObject({ resourceObservation: null, resourceObservationStatus: "NOT_ATTACHED" });
  });

  it("listener errors inside the observer never reach the run: hostile page events are swallowed and the result is unchanged", async () => {
    const dir = root(); const page = livePage();
    const result = { kind: "WORK_STOPPED", diagnosticRef: "login_blocked:captcha" };
    const returned = await withBrowserStopEvidence(scopeFor(dir), browserStopRecorder(), async (p: any) => {
      p.emit("request", { isNavigationRequest: () => { throw new Error("boom"); } });
      p.emit("response", null); p.emit("console", null); p.emit("requestfailed", undefined);
      return result;
    })(page as never, {}, {});
    expect(returned).toBe(result);
    expect(manifestOf(dir).resourceObservation.listenerErrors).toBe(3);
    // A page that cannot take listeners at all still gives the same result and a bundle.
    const bare = root(); const noListeners = { isClosed: () => true };
    expect(await withBrowserStopEvidence(scopeFor(bare), browserStopRecorder(), async () => result)(noListeners as never, {}, {})).toBe(result);
    expect(manifestOf(bare)).toMatchObject({ resourceObservationStatus: "RECORDED", resourceObservation: { listenerErrors: 6, pageErrors: 0 } });
  });
});
