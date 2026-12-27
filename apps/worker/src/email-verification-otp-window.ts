import { types } from "node:util";
import type { BrowserContext, ElementHandle, Locator, Page, Request, Route } from "playwright";

export type CandidateOtpFormBinding = Readonly<{ url: string; method: "POST" }>;

/** Candidate OTP only. Installed before author scripts; the window remains closed until admission AND consume.
 * Every HTTP effect is fenced through context routing (also popups/frames). The only dispatch is one exact native
 * POST, followed by its same-origin HTTP GET redirect chain. This is deliberately narrower than JS OTP widgets.
 * All secret-bearing contract material stays in this closure, never in a diagnostic or observation. */
export async function createCandidateOtpWindow(page: Page, context: BrowserContext, origin: string, deadlineAt: number, expectedCode: string) {
  if (!/^\d{4,8}$/u.test(expectedCode)) throw new Error("OTP_WINDOW_CODE_INVALID");
  let phase: "READ" | "DISPATCH" | "SEALED" = "READ";
  let refused = false;
  let primary: Request | null = null;
  const accepted = new Set<Request>();
  let contract: { url: string; body: string } | null = null;
  let code = expectedCode;
  let codeHandle: ElementHandle<HTMLElement | SVGElement> | null = null;
  let submitHandle: ElementHandle<HTMLElement | SVGElement> | null = null;
  let finalStatus: number | null = null;
  await context.exposeBinding("__veriflowOtpRefuseTransport", () => { refused = true; });
  const transportFence = () => {
    const refuse = () => { const notify = (globalThis as { __veriflowOtpRefuseTransport?: () => Promise<void> }).__veriflowOtpRefuseTransport; void notify?.().catch(() => undefined); };
    const deny = function () { refuse(); throw new Error("OTP_TRANSPORT_REFUSED"); };
    for (const name of ["WebSocket", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection", "Worker", "SharedWorker"]) {
      if (name in globalThis) Object.defineProperty(globalThis, name, { value: deny, configurable: false, writable: false });
    }
    Object.defineProperty(navigator, "sendBeacon", { value: () => { refuse(); return false; }, configurable: false, writable: false });
  };
  await context.addInitScript(transportFence);
  await context.routeWebSocket("**/*", (socket) => { refused = true; socket.close(); });
  const route = async (route: Route) => {
    const request = route.request();
    let url: URL;
    try { url = new URL(request.url()); } catch { refused = true; await route.abort("blockedbyclient").catch(() => undefined); return; }
    const sameOrigin = url.protocol === "https:" && url.origin === origin && !url.username && !url.password;
    if (phase === "READ") {
      const cookie = (await request.allHeaders())["cookie"] ?? "";
      if (otpValuePresent(url.href, code) || otpValuePresent(cookie, code)) { refused = true; await route.abort("blockedbyclient").catch(() => undefined); return; }
    }
    // Chromium's implicit empty favicon fetch is blocked without changing the effect verdict. It carries no
    // code and reaches no server. Script/fetch/image requests (including a query) are still unexpected effects.
    if (sameOrigin && request.resourceType() === "other" && url.pathname === "/favicon.ico" && !url.search) { await route.abort("blockedbyclient").catch(() => undefined); return; }
    let allow = false;
    if (sameOrigin && phase === "READ") allow = request.method() === "GET";
    if (sameOrigin && phase === "DISPATCH" && Date.now() < deadlineAt) {
      const nativeMainFrame = request.isNavigationRequest() && request.frame() === page.mainFrame() && request.resourceType() === "document";
      if (nativeMainFrame && !primary && contract && request.method() === "POST" && url.href === contract.url
        && request.postData() === contract.body && /^application\/x-www-form-urlencoded(?:;|$)/iu.test(request.headers()["content-type"] ?? "")) {
        primary = request; accepted.add(request); allow = true;
      } else if (nativeMainFrame && primary && accepted.size < 10 && request.method() === "GET"
        && request.redirectedFrom() !== null && accepted.has(request.redirectedFrom()!) && !otpValuePresent(url.href, code)) {
        accepted.add(request); allow = true;
      }
    }
    if (!allow) { refused = true; await route.abort("blockedbyclient").catch(() => undefined); return; }
    await route.fallback().catch(() => { refused = true; });
  };
  await context.route("**/*", route);
  // A second, task-scoped CDP session sees EVERY redirect hop before it is sent; Playwright routing alone skips
  // those hops. Keep it installed until context disposal: detaching Fetch can release a paused request.
  const session = await context.newCDPSession(page);
  const { frameTree } = await session.send("Page.getFrameTree");
  const frameId = frameTree.frame.id;
  let cdpPrimary: string | null = null;
  const cdpAccepted = new Set<string>();
  let cdpLive = true;
  session.on("close", () => { cdpLive = false; if (!page.isClosed()) { refused = true; void page.close().catch(() => undefined); } });
  session.on("Fetch.requestPaused", event => { void (async () => {
    let allow = false;
    try {
      const url = new URL(event.request.url);
      const same = url.protocol === "https:" && url.origin === origin && !url.username && !url.password;
      if (phase === "READ") {
        const cookies = await context.cookies(url.href);
        if (otpValuePresent(url.href, code) || otpCookieListPresent(cookies, code)) {
          refused = true; await session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined); return;
        }
      }
      if (same && event.resourceType === "Other" && url.pathname === "/favicon.ico" && !url.search) {
        await session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined); return;
      }
      if (same && phase === "READ") allow = event.request.method === "GET";
      if (same && phase === "DISPATCH" && Date.now() < deadlineAt && event.frameId === frameId && event.resourceType === "Document") {
        if (!cdpPrimary && contract && event.request.method === "POST" && url.href === contract.url && event.request.postData === contract.body && !event.redirectedRequestId) {
          cdpPrimary = event.requestId; cdpAccepted.add(event.requestId); allow = true;
        } else if (cdpPrimary && event.redirectedRequestId && cdpAccepted.has(event.redirectedRequestId) && cdpAccepted.size < 10
          && event.request.method === "GET" && !otpValuePresent(url.href, code)) { cdpAccepted.add(event.requestId); allow = true; }
      }
    } catch { /* fixed refusal, no request material escapes */ }
    if (!allow) refused = true;
    await session.send(allow ? "Fetch.continueRequest" : "Fetch.failRequest", allow ? { requestId: event.requestId } : { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
  })(); });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });

  const onResponse = (response: import("playwright").Response) => {
    let request: Request | null = response.request();
    while (request && request !== primary) request = request.redirectedFrom();
    if (primary && request === primary) finalStatus = response.status();
  };
  page.on("response", onResponse);
  const readMetadata = async (binding: CandidateOtpFormBinding) => {
    if (!codeHandle || !submitHandle) return null;
    return page.evaluate(({ codeNode, submitNode, origin, binding }) => {
      if (!(codeNode instanceof HTMLInputElement) || !(submitNode instanceof HTMLButtonElement || submitNode instanceof HTMLInputElement)) return null;
      const form = codeNode.form;
      if (!form || submitNode.form !== form || codeNode.disabled || codeNode.readOnly || codeNode.value !== "" || !codeNode.name || codeNode.type === "hidden") return null;
      if (!codeNode.checkVisibility() || !submitNode.checkVisibility() || submitNode.disabled || submitNode.type !== "submit") return null;
      if (form.method.toUpperCase() !== "POST" || form.enctype !== "application/x-www-form-urlencoded" || form.target && form.target !== "_self"
        || submitNode.hasAttribute("formaction") || submitNode.hasAttribute("formmethod") || submitNode.hasAttribute("formenctype") || submitNode.hasAttribute("formtarget")) return null;
      const target = new URL(form.action);
      if (target.origin !== origin || target.username || target.password || target.search || target.hash || target.href !== binding.url || form.method.toUpperCase() !== binding.method) return null;
      const controls = Array.from(form.elements);
      const submitters = controls.filter(node => (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) && node.type === "submit" && !node.disabled);
      if (submitters.length !== 1 || submitters[0] !== submitNode) return null;
      // Hidden CSRF fields are permitted. No second editable input, split widget, detached or outstanding control.
      for (const node of controls) {
        if (node === codeNode || node === submitNode) continue;
        if (!(node instanceof HTMLInputElement) || node.type !== "hidden") return null;
      }
      // Read successful controls without FormData: constructing it invokes author formdata handlers. The code
      // never enters this realm during preparation. Null is a description of the one empty code position.
      const entries: Array<[string, string | null]> = [];
      let codeCount = 0;
      for (const node of controls) {
        if (!(node instanceof HTMLInputElement || node instanceof HTMLButtonElement) || node.disabled || !node.name) continue;
        if (node === codeNode) { codeCount += 1; entries.push([node.name, null]); }
        else if (node instanceof HTMLInputElement && node.type === "hidden" || node === submitNode) entries.push([node.name, node.value]);
      }
      return codeCount === 1 ? { url: target.href, entries } : null;
    }, { codeNode: codeHandle, submitNode: submitHandle, origin, binding });
  };
  const encodedBody = (entries: Array<[string, string | null]>) => {
    const body = new URLSearchParams();
    for (const [name, entry] of entries) body.append(name.replace(/\r\n|\r|\n/gu, "\r\n"), (entry === null ? code : entry).replace(/\r\n|\r|\n/gu, "\r\n"));
    return body.toString();
  };
  return {
    async prepare(codeControl: Locator, submitControl: Locator, value: string, binding: CandidateOtpFormBinding) {
      let target: URL;
      try { target = new URL(binding.url); } catch { return false; }
      if (binding.method !== "POST" || target.protocol !== "https:" || target.origin !== origin || target.username || target.password || target.search || target.hash || otpValuePresent(binding.url, code)) return false;
      if (value !== code) return false;
      if (page.frames().length !== 1 || refused || !/^\d{4,8}$/u.test(value)) return false;
      codeHandle = await codeControl.elementHandle();
      submitHandle = await submitControl.elementHandle();
      if (!codeHandle || !submitHandle) return false;
      try {
        const metadata = await readMetadata(binding);
        if (!metadata) return false;
        contract = { url: metadata.url, body: encodedBody(metadata.entries) };
      } catch { return false; }
      return Boolean(contract) && !otpValuePresent(contract!.url, code);
    },
    /** Caller has already bound and consumed the artifact and armed its observer and settlement fence. */
    async dispatch() {
      if (!contract || !codeHandle || !submitHandle || refused || phase !== "READ" || Date.now() >= deadlineAt) throw new Error("OTP_WINDOW_NOT_READY");
      // Recheck the SAME held elements and all native metadata after admission/consume, before the first fill.
      // The endpoint remains the admitted snapshot's URL, never a newly discovered same-origin destination.
      const current = await readMetadata({ url: contract.url, method: "POST" });
      if (!current || encodedBody(current.entries) !== contract.body) throw new Error("OTP_FORM_CHANGED");
      phase = "DISPATCH";
      await codeHandle.fill(code);
      // Inline/delegated handlers can already have sent the primary request. Later handlers compete with the click
      // under the same one-request fence; an unexpected or duplicate effect is blocked and makes the result uncertain.
      await page.waitForTimeout(Math.min(100, Math.max(1, deadlineAt - Date.now())));
      if (!primary && !refused) await submitHandle.click();
    },
    async clean() {
      // Drain page bindings; transport refusal state lives only in this Node closure across navigation.
      await page.evaluate(() => undefined);
      return cdpLive && !refused && page.frames().length === 1 && primary !== null && finalStatus !== null && finalStatus >= 200 && finalStatus < 300;
    },
    seal() { phase = "SEALED"; },
    // Context is disposed by the lease on every exit. Never remove the request fence while code remains in the page.
    dispose() { phase = "SEALED"; page.off("response", onResponse); contract = null; code = ""; void codeHandle?.dispose().catch(() => undefined); void submitHandle?.dispose().catch(() => undefined); codeHandle = null; submitHandle = null; },
  };
}

/** Exact code plus common transport encodings, checked before any post-fill object can leave the runtime.
 * Conservative: a short code coinciding with an unrelated computed hash also refuses. No product hash exemption. */
export function otpValuePresent(value: unknown, code: string): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string") return true;
  const encoded = [code, Buffer.from(code).toString("base64"), Buffer.from(code).toString("base64url"), Buffer.from(code).toString("hex")];
  let decoded = text;
  for (let depth = 0; depth < 4; depth += 1) {
    if (encoded.some(needle => decoded.includes(needle))) return true;
    try { const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next; }
    catch {
      // A malformed escape or UTF-8 byte elsewhere must not hide valid ASCII
      // escapes carrying the code/its supported encodings. Keep bad bytes intact;
      // every searched representation is ASCII, and retain the four-pass bound.
      const next = decoded.replace(/%([0-7][0-9a-f])/giu, (_escape, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
      if (next === decoded) break;
      decoded = next;
    }
  }
  return false;
}

/** `otpValuePresent` for a Playwright `storageState()` snapshot. Exactly one leaf is left out: a cookie record's
 * `expires` when it is an own finite JS number. Chromium computes that number itself (CDP Storage.getCookies: epoch
 * SECONDS, a double; -1 for a session cookie), e.g. creation time + Max-Age, so its leading digits are the wall
 * clock: 1793570000..1793579999 all start "179357" and so contain the 4-digit code "9357"; its six microsecond digits
 * can also contain a short code at any time. The expiry is never sent back in a request (the Cookie header carries only
 * name=value). Page script CAN read it for non-HttpOnly cookies via the Cookie Store API; that does not matter here,
 * because on this path the expiry is always produced by the browser from the site's own Set-Cookie (the worker only
 * restores states it captured, and its only other cookie write sets no expiry), and the site already knows the code
 * it mailed. Every other leaf (name, value, domain, path, sameSite, flags, unknown fields, a string/object
 * `expires`, all origins and localStorage) is scanned exactly as before, in all supported encodings. Any shape that is
 * not plain data (accessor, toJSON, non-plain prototype, Array subclass) is scanned whole, unchanged. */
export function otpStorageStatePresent(storageState: unknown, code: string): boolean {
  if (!plainRecord(storageState)) return otpValuePresent(storageState, code);
  const cookies = ownData(storageState, "cookies");
  if (!cookies.found || !plainArray(cookies.value)) return otpValuePresent(storageState, code);
  return otpValuePresent({ ...storageState, cookies: cookies.value.map(withoutNumericCookieExpiry) }, code);
}

/** The same single exclusion for a Playwright `context.cookies()` list (the same CDP cookie records). */
export function otpCookieListPresent(cookies: unknown, code: string): boolean {
  if (!plainArray(cookies)) return otpValuePresent(cookies, code);
  return otpValuePresent(cookies.map(withoutNumericCookieExpiry), code);
}

function withoutNumericCookieExpiry(cookie: unknown): unknown {
  if (!plainRecord(cookie)) return cookie;
  const expires = ownData(cookie, "expires");
  if (!expires.found || typeof expires.value !== "number" || !Number.isFinite(expires.value)) return cookie;
  const { expires: _browserComputedExpiry, ...scanned } = cookie;
  return scanned;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (types.isProxy(value)) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  // JSON.stringify would call an own/inherited toJSON or an enumerable getter; such a record is scanned whole.
  if ("toJSON" in value) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => Object.hasOwn(descriptor, "value"));
}

function plainArray(value: unknown): value is unknown[] {
  if (types.isProxy(value)) return false;
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || "toJSON" in value) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(value);
  // Only a dense list of own data slots plus length is eligible for projection.
  // An own map/accessor/extra slot must keep the original whole-value verdict.
  return keys.length === value.length + 1 && keys.every(key => typeof key === "string"
    && (key === "length" || /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < value.length)
    && Object.hasOwn(descriptors[key] ?? {}, "value"));
}

function ownData(object: object, key: string): { found: true; value: unknown } | { found: false } {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? { found: true, value: descriptor.value } : { found: false };
}
