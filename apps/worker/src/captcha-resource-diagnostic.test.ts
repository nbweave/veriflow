import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_BYTES, captchaResourceDiagnosticScope, captureCaptchaResourceDiagnostic, type CaptchaResourceDiagnosticScope } from "./captcha-resource-diagnostic";

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "veriflow-resource-test-")); directories.push(root);
  let route: (route: any) => Promise<void>;
  let ws: (socket: any) => void;
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => undefined) });
  const context = Object.assign(new EventEmitter(), {
    route: vi.fn(async (_pattern: string, handler: typeof route) => { route = handler; }),
    routeWebSocket: vi.fn(async (_pattern: string, handler: typeof ws) => { ws = handler; }),
    unroute: vi.fn(async () => undefined),
    newCDPSession: vi.fn(async () => cdp),
  });
  const frame: any = { page: () => page };
  const page = Object.assign(new EventEmitter(), { context: () => context, mainFrame: () => frame, close: vi.fn(async () => undefined) });
  const scope: CaptchaResourceDiagnosticScope = { path: "/plugins/captcha/captcha.js", canonicalOrigin: "https://site.test", entryUrl: "https://site.test/register",
    workHash: "a".repeat(64), authorityHash: "b".repeat(64), generation: 1, release: "c".repeat(40), artifactsDir: root, deadlineAt: Date.now() + 10_000 };
  const request = (url = "https://cloud.site.test/plugins/captcha/captcha.js", overrides = {}) => ({ url: () => url, method: () => "GET", resourceType: () => "script", frame: () => frame, redirectedFrom: () => null, isNavigationRequest: () => false, ...overrides });
  const response = (options: { url?: string; request?: any; headers?: Record<string, string>; body?: () => Promise<Buffer>; status?: number } = {}) => ({
    request: () => options.request ?? request(options.url), url: () => options.url ?? "https://cloud.site.test/plugins/captcha/captcha.js", status: () => options.status ?? 200,
    headers: () => options.headers ?? { "content-type": "application/javascript", "set-cookie": "never-store-this" }, body: options.body ?? vi.fn(async () => Buffer.from("function verifyCaptcha() { return true; }")),
  });
  const dispatch = async (req: any) => {
    const value = { request: () => req, abort: vi.fn(async () => undefined), fallback: vi.fn(async () => undefined) };
    await route!(value); return value;
  };
  return { root, scope, page, context, cdp, request, response, dispatch, socket: () => ws!, signal: new AbortController() };
}

describe("solver-free VNext resource diagnostics", () => {
  it("binds production-format work/candidate/release and rejects stale or mismatched scope", () => {
    const config = { captchaResourceDiagnosticPath: "/plugins/captcha/captcha.js", artifactsDir: "/app/artifacts", buildCommit: "77b6adf2" + "a".repeat(32) };
    const loaded = { claim: { workRef: `fulfillment_work_${"d".repeat(64)}`, generation: 1, kind: "OBSERVE_CURRENT_STATE", allowedEffects: "LIVE", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() },
      execution: { advancedCaptchaAuthority: { authorityRef: `candidate-draft:candidate_123:sha256:${"b".repeat(64)}` }, entryPath: "/register", executorKind: "BROWSER" }, intent: { canonicalOrigin: "https://blog-fixture-a.example" } };
    const scoped = captchaResourceDiagnosticScope(config, loaded, Date.now() + 30_000);
    expect(scoped.entryUrl).toBe("https://blog-fixture-a.example/register");
    expect(scoped.deadlineAt).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(JSON.stringify(scoped)).not.toContain(loaded.claim.workRef);
    expect(() => captchaResourceDiagnosticScope(config, loaded, null)).toThrow();
    expect(() => captchaResourceDiagnosticScope(config, loaded, Date.now() - 1)).toThrow();
    expect(() => captchaResourceDiagnosticScope({ ...config, buildCommit: "77b6adf2" }, loaded, Date.now() + 10_000)).toThrow();
    expect(() => captchaResourceDiagnosticScope(config, { ...loaded, execution: { ...loaded.execution, advancedCaptchaAuthority: { authorityRef: `adapter-version:adapter_123` } } }, Date.now() + 10_000)).toThrow();
    expect(() => captchaResourceDiagnosticScope(config, { ...loaded, claim: { ...loaded.claim, kind: "REGISTER" } }, Date.now() + 10_000)).toThrow();
  });

  it("captures one already-loaded same-site script with protected files and no secret metadata", async () => {
    const f = await fixture(); const first = f.response(); const second = f.response();
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => {
      const navigation = await f.dispatch(f.request(f.scope.entryUrl, { isNavigationRequest: () => true, resourceType: () => "document" }));
      expect(navigation.fallback).toHaveBeenCalledOnce();
      f.page.emit("response", first); f.page.emit("response", second);
    }, f.signal.signal);
    expect(result).toMatch(/^captcha-resource:[a-f0-9]{64}$/);
    expect(second.body).not.toHaveBeenCalled();
    const [folder] = await readdir(f.root); expect(folder).toBe(result.replace(":", "-"));
    const directory = join(f.root, folder!);
    const manifest = await readFile(join(directory, "manifest.json"), "utf8");
    expect(manifest).not.toContain("never-store-this");
    expect(JSON.parse(manifest)).toMatchObject({ generation: 1, host: "cloud.site.test", path: f.scope.path, bytes: 41, resourceFile: "resource.js", capturedAt: expect.any(String), scopeExpiresAt: expect.any(String) });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "resource.js"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(directory, "manifest.json"))).mode & 0o777).toBe(0o600);
    expect(f.page.listenerCount("response")).toBe(0);
    expect(f.context.unroute).not.toHaveBeenCalled();
    f.context.emit("close"); expect(f.context.listenerCount("page")).toBe(0);
  });

  it.each(["POST", "PUT", "DELETE", "OPTIONS"])("blocks %s without logging or capturing body", async (method) => {
    const f = await fixture();
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => {
      const rejected = await f.dispatch(f.request("https://site.test/private?key=secret", { method: () => method }));
      expect(rejected.abort).toHaveBeenCalledOnce(); expect(rejected.fallback).not.toHaveBeenCalled();
    }, f.signal.signal);
    expect(result).toBe("captcha-resource:request-blocked"); expect(await readdir(f.root)).toEqual([]);
  });

  it.each(["redirect", "subframe", "second-navigation"])("rejects %s navigation", async (kind) => {
    const f = await fixture();
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => {
      const req = f.request(f.scope.entryUrl, { isNavigationRequest: () => true, ...(kind === "redirect" ? { redirectedFrom: () => ({}) } : {}), ...(kind === "subframe" ? { frame: () => ({ page: () => f.page }) } : {}) });
      if (kind === "second-navigation") await f.dispatch(req);
      expect((await f.dispatch(req)).abort).toHaveBeenCalledOnce();
    }, f.signal.signal);
    expect(result).toBe("captcha-resource:request-blocked");
  });

  it.each(["popup", "websocket"])("blocks %s before any remote interaction", async (kind) => {
    const f = await fixture(); const close = vi.fn(async () => undefined);
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => {
      if (kind === "popup") f.context.emit("page", { close }); else f.socket()({ close });
    }, f.signal.signal);
    expect(close).toHaveBeenCalledOnce(); expect(result).toBe(`captcha-resource:${kind}-blocked`);
  });

  it("absorbs a websocket close rejection during concurrent context shutdown", async () => {
    const f = await fixture(); const close = vi.fn(async () => { throw new Error("context-already-closed"); });
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => { f.socket()({ close }); }, f.signal.signal);
    expect(result).toBe("captcha-resource:websocket-blocked"); expect(close).toHaveBeenCalledOnce();
    expect(await readdir(f.root)).toEqual([]);
  });

  it("rejects redirect response status before following and never retains its headers", async () => {
    const f = await fixture();
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => {
      f.cdp.emit("Fetch.requestPaused", { requestId: "request-1", responseStatusCode: 302, responseHeaders: [{ name: "Location", value: "https://private.test/secret" }] });
    }, f.signal.signal);
    expect(result).toBe("captcha-resource:redirect-blocked");
    expect(f.cdp.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId: "request-1", errorReason: "Aborted" });
    expect(await readdir(f.root)).toEqual([]);
  });

  it.each(["https://site.test.evil.test/plugins/captcha/captcha.js", "https://external.test/plugins/captcha/captcha.js", "https://site.test/plugins/captcha/captcha.js?token=secret"])("never reads non-scoped response %s", async (url) => {
    const f = await fixture(); const excluded = f.response({ url });
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => { f.page.emit("response", excluded); f.page.emit("response", f.response()); }, f.signal.signal);
    expect(result).toMatch(/^captcha-resource:[a-f0-9]{64}$/); expect(excluded.body).not.toHaveBeenCalled();
  });

  it.each(["size", "mime", "body-error"])("terminalizes rejected %s capture without writes", async (kind) => {
    const f = await fixture(); const response = f.response(kind === "size" ? { body: async () => Buffer.alloc(CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_BYTES + 1) } : kind === "mime" ? { headers: { "content-type": "text/html" } } : { body: async () => { throw new Error("secret-network-detail"); } });
    const result = await captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => { f.page.emit("response", response); }, f.signal.signal);
    expect(result).toBe(`captcha-resource:${kind === "size" ? "too-large" : kind === "mime" ? "mime-rejected" : "body-unavailable"}`);
    expect(await readdir(f.root)).toEqual([]);
  });

  it("times out pending bodies and cannot write after terminal return", async () => {
    const f = await fixture(); vi.useFakeTimers();
    let finishBody!: (value: Buffer) => void;
    const response = f.response({ body: () => new Promise((resolveBody) => { finishBody = resolveBody; }) });
    const result = captureCaptchaResourceDiagnostic(f.page as never, f.scope, async () => { f.page.emit("response", response); }, f.signal.signal);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe("captcha-resource:timeout");
    finishBody(Buffer.from("late script")); await Promise.resolve();
    expect(await readdir(f.root)).toEqual([]); expect(f.page.listenerCount("response")).toBe(0);
  });

  it("rejects a symlink artifact root instead of writing through it", async () => {
    const f = await fixture(); const rootLink = join(f.root, "linked"); await symlink(f.root, rootLink);
    const result = await captureCaptchaResourceDiagnostic(f.page as never, { ...f.scope, artifactsDir: rootLink }, async () => { f.page.emit("response", f.response()); }, f.signal.signal);
    expect(result).toBe("captcha-resource:artifact-failed"); expect(await readdir(f.root)).toEqual(["linked"]);
  });
});
