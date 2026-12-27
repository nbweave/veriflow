import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page, Request, Response, Route } from "playwright";

export const CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_BYTES = 256 * 1024;
export const CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_MS = 10_000;

export type CaptchaResourceDiagnosticConfig = Readonly<{
  captchaResourceDiagnosticPath?: string;
  artifactsDir: string;
  buildCommit?: string;
}>;

export type CaptchaResourceDiagnosticScope = Readonly<{
  path: string;
  canonicalOrigin: string;
  entryUrl: string;
  workHash: string;
  authorityHash: string;
  generation: number;
  release: string;
  artifactsDir: string;
  deadlineAt: number;
}>;

export function parseCaptchaResourceDiagnosticPath(input: string | undefined) {
  if (!input?.trim()) return undefined;
  const path = input.trim();
  if (path.length > 256 || !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.js$/u.test(path)) {
    throw new Error("VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH_INVALID");
  }
  return path;
}

export function captchaResourceDiagnosticScope(config: CaptchaResourceDiagnosticConfig, loaded: any, authorityDeadlineAt: number | null, now = Date.now()): CaptchaResourceDiagnosticScope {
  const path = parseCaptchaResourceDiagnosticPath(config.captchaResourceDiagnosticPath);
  const claim = loaded?.claim;
  if (!path
    || typeof loaded?.execution?.advancedCaptchaAuthority?.authorityRef !== "string"
    || !loaded.execution.advancedCaptchaAuthority.authorityRef.startsWith("candidate-draft:")
    || claim?.kind !== "OBSERVE_CURRENT_STATE" || claim.allowedEffects !== "LIVE"
    || loaded?.execution?.executorKind === "TYPED_API"
    || !/^[A-Za-z0-9_-]{1,160}$/u.test(claim?.workRef ?? "")
    || !Number.isSafeInteger(claim?.generation) || claim.generation < 1
    || !/^[a-f0-9]{40}$/u.test(config.buildCommit ?? "")
    || authorityDeadlineAt === null || authorityDeadlineAt <= now
    || !Number.isFinite(Date.parse(claim?.claimExpiresAt))) throw new Error("SCOPE_INVALID");
  const origin = new URL(loaded.intent.canonicalOrigin);
  const entry = new URL(loaded.execution.entryPath, origin);
  if (origin.protocol !== "https:" || origin.origin !== loaded.intent.canonicalOrigin || origin.username || origin.password
    || entry.origin !== origin.origin || entry.username || entry.password || entry.search || entry.hash) throw new Error("SCOPE_INVALID");
  const deadlineAt = Math.min(now + CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_MS, authorityDeadlineAt, Date.parse(claim.claimExpiresAt));
  if (deadlineAt <= now) throw new Error("SCOPE_INVALID");
  return { path, canonicalOrigin: origin.origin, entryUrl: entry.href, workHash: sha256(claim.workRef), authorityHash: sha256(loaded.execution.advancedCaptchaAuthority.authorityRef), generation: claim.generation, release: config.buildCommit!, artifactsDir: config.artifactsDir, deadlineAt };
}

type Capture = { body: Buffer; host: string; mime: string; status: number; capturedAt: string };

/** Passive response inspection only. Async listeners never perform filesystem writes. */
export async function captureCaptchaResourceDiagnostic(
  page: Page,
  scope: CaptchaResourceDiagnosticScope,
  navigate: (deadlineAt: number) => Promise<unknown>,
  signal: AbortSignal,
): Promise<string> {
  const context = page.context();
  const captureDeadline = scope.deadlineAt - 500;
  let active = true;
  let claimed = false;
  let navigationSeen = false;
  let failure: string | undefined;
  let captured: Capture | undefined;
  let settle!: () => void;
  const finished = new Promise<void>((resolveFinished) => { settle = resolveFinished; });
  const fail = (code: string) => { failure ??= code; settle(); };
  const routeHandler = async (route: Route) => {
    const request = route.request();
    let allowed = active && !signal.aborted;
    try {
      const target = new URL(request.url());
      allowed &&= ["GET", "HEAD"].includes(request.method()) && ["https:", "http:"].includes(target.protocol)
        && !target.username && !target.password && !request.redirectedFrom() && request.frame().page() === page;
      if (request.isNavigationRequest()) {
        allowed &&= request.frame() === page.mainFrame() && !navigationSeen && request.method() === "GET" && target.href === scope.entryUrl;
        if (allowed) navigationSeen = true;
      }
    } catch { allowed = false; }
    if (!allowed) {
      fail("request-blocked");
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.fallback().catch(() => fail("route-failed"));
  };
  const popup = (opened: Page) => {
    if (opened === page) return;
    fail("popup-blocked");
    void opened.close({ runBeforeUnload: false }).catch(() => undefined);
  };
  const onResponse = (response: Response) => {
    if (!active || claimed || signal.aborted) return;
    let request: Request;
    let target: URL;
    try {
      request = response.request(); target = new URL(response.url());
      const canonicalHost = new URL(scope.canonicalOrigin).hostname;
      if (request.method() !== "GET" || request.resourceType() !== "script" || request.frame().page() !== page
        || request.redirectedFrom() || target.protocol !== "https:" || target.username || target.password || target.search || target.hash
        || target.pathname !== scope.path || !(target.hostname === canonicalHost || target.hostname.endsWith(`.${canonicalHost}`))
        || response.status() < 200 || response.status() >= 300) return;
    } catch { return; }
    claimed = true;
    // Do not retain or log headers: only MIME and a declared size are inspected.
    const headers = response.headers();
    const mime = (headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    const declaredBytes = Number(headers["content-length"]);
    if (!["application/javascript", "text/javascript", "application/x-javascript", "text/ecmascript", "application/ecmascript"].includes(mime)) { fail("mime-rejected"); return; }
    if (Number.isFinite(declaredBytes) && declaredBytes > CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_BYTES) { fail("too-large"); return; }
    void response.body().then((body) => {
      if (!active || signal.aborted || Date.now() >= captureDeadline) return;
      if (!body.length || body.length > CAPTCHA_RESOURCE_DIAGNOSTIC_MAX_BYTES) { fail("too-large"); return; }
      captured = { body, host: target.hostname, mime, status: response.status(), capturedAt: new Date().toISOString() };
      settle();
    }).catch(() => { if (active) fail("body-unavailable"); });
  };
  const abort = () => fail("timeout");
  signal.addEventListener("abort", abort, { once: true });
  context.on("page", popup);
  context.once("close", () => context.off("page", popup));
  page.on("response", onResponse);
  try {
    if (typeof context.routeWebSocket !== "function") throw new Error("WEBSOCKET_GUARD_UNAVAILABLE");
    await bounded(context.routeWebSocket("**/*", (socket) => { fail("websocket-blocked"); void socket.close().catch(() => undefined); }), captureDeadline);
    await bounded(context.route("**/*", routeHandler), captureDeadline);
    // Playwright request routes intentionally skip HTTP redirect hops. Inspect
    // only response status in a separate CDP session to reject 3xx before the
    // browser follows them; normal request routing/public egress policy stays on.
    const session = await bounded(context.newCDPSession(page), captureDeadline);
    session.on("Fetch.requestPaused", (event) => {
      const redirect = event.responseStatusCode !== undefined && event.responseStatusCode >= 300 && event.responseStatusCode < 400;
      if (redirect) fail("redirect-blocked");
      const action = !active || signal.aborted || redirect || event.responseErrorReason || event.responseStatusCode === undefined
        ? session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" })
        : session.send("Fetch.continueResponse", { requestId: event.requestId });
      void action.catch(() => { if (active) fail("redirect-guard-failed"); });
    });
    await bounded(session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] }), captureDeadline);
    await bounded(Promise.race([navigate(captureDeadline), finished.then(() => { if (failure) throw new Error("DIAGNOSTIC_STOPPED"); })]), captureDeadline);
    if (!failure && !captured) await bounded(finished, captureDeadline);
  } catch { failure ??= Date.now() >= captureDeadline || signal.aborted ? "timeout" : "navigation-failed"; }
  finally {
    active = false;
    page.off("response", onResponse);
    signal.removeEventListener("abort", abort);
    // Keep HTTP/WebSocket/popup guards until the owned context is destroyed,
    // including when closing this page times out. Never restore live network IO.
    await bounded(page.close({ runBeforeUnload: false }), scope.deadlineAt).catch(() => undefined);
  }
  if (signal.aborted || Date.now() >= scope.deadlineAt) return "captcha-resource:timeout";
  if (failure || !captured) return `captcha-resource:${failure ?? "not-observed"}`;
  try { return persistCapture(scope, captured); }
  catch { return "captcha-resource:artifact-failed"; }
}

/** Small synchronous immutable writes cannot outlive the terminal worker receipt. */
function persistCapture(scope: CaptchaResourceDiagnosticScope, captured: Capture) {
  const configuredRoot = resolve(scope.artifactsDir);
  if (!lstatSync(configuredRoot).isDirectory() || lstatSync(configuredRoot).isSymbolicLink()) throw new Error("ARTIFACT_ROOT_INVALID");
  const root = realpathSync(configuredRoot);
  const bodyHash = sha256(captured.body);
  const manifest = JSON.stringify({ schemaVersion: "captcha-resource-diagnostic/v1", workHash: scope.workHash, authorityHash: scope.authorityHash,
    generation: scope.generation, release: scope.release, host: captured.host, path: scope.path, mime: captured.mime, status: captured.status,
    bytes: captured.body.length, bodyHash, resourceFile: "resource.js", capturedAt: captured.capturedAt, scopeExpiresAt: new Date(scope.deadlineAt).toISOString() });
  const id = sha256(manifest);
  const target = join(root, `captcha-resource-${id}`);
  const temporary = mkdtempSync(join(root, ".captcha-resource-"));
  const files = ["resource.js", "manifest.json"];
  try {
    chmodSync(temporary, 0o700);
    for (const [name, body] of [[files[0]!, captured.body], [files[1]!, `${manifest}\n`]] as const) {
      const descriptor = openSync(join(temporary, name), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(descriptor, body); } finally { closeSync(descriptor); }
    }
    try { renameSync(temporary, target); }
    catch (error) {
      if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink() || (lstatSync(target).mode & 0o777) !== 0o700) throw error;
      for (const name of files) if (!lstatSync(join(target, name)).isFile() || lstatSync(join(target, name)).isSymbolicLink() || (lstatSync(join(target, name)).mode & 0o777) !== 0o600) throw error;
      if (!readFileSync(join(target, "resource.js")).equals(captured.body) || readFileSync(join(target, "manifest.json"), "utf8") !== `${manifest}\n`) throw error;
    }
    return `captcha-resource:${id}`;
  } finally {
    for (const name of files) { try { unlinkSync(join(temporary, name)); } catch {} }
    try { rmdirSync(temporary); } catch {}
  }
}

function sha256(value: string | Buffer) { return createHash("sha256").update(value).digest("hex"); }

async function bounded<T>(promise: Promise<T>, deadlineAt: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DIAGNOSTIC_TIMEOUT")), Math.max(0, deadlineAt - Date.now())); })]); }
  finally { if (timer) clearTimeout(timer); }
}
