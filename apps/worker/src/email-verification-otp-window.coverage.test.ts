import { afterEach, describe, expect, it, vi } from "vitest";
import { createCandidateOtpWindow } from "./email-verification-otp-window";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P0 worker + Shared row; P1 clock/intent row, one-use and expiry).
 *
 * The candidate OTP request window as a unit, with recording doubles instead of a browser: the existing real-Chromium
 * file (email-verification-otp-window.browser.test.ts) proves the READ-phase fence and that preparation exposes no code;
 * nothing pinned the code-length gate, the window's single dispatch, its claim-deadline refusal or what disposal may
 * and may not tear down. Synthetic codes and URLs only; no value is ever printed.
 */
const ORIGIN = "https://site.test";
const BINDING = { url: "https://site.test/verify", method: "POST" as const };

function fakes() {
  const calls: string[] = [];
  const responseListeners: unknown[] = [];
  const session = {
    send: vi.fn(async (method: string) => { calls.push(`cdp:${method}`); return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "frame-1" } } } : {}; }),
    on: vi.fn(),
    detach: vi.fn(async () => { calls.push("cdp:detach"); }),
  };
  const codeHandle = { fill: vi.fn(async () => { calls.push("fill"); }), click: vi.fn(), dispose: vi.fn(async () => undefined) };
  const submitHandle = { fill: vi.fn(), click: vi.fn(async () => { calls.push("click"); }), dispose: vi.fn(async () => undefined) };
  const page = {
    on: vi.fn((event: string, listener: unknown) => { calls.push(`on:${event}`); if (event === "response") responseListeners.push(listener); }),
    off: vi.fn((event: string) => { calls.push(`off:${event}`); }),
    mainFrame: vi.fn(() => ({})),
    isClosed: vi.fn(() => false),
    close: vi.fn(async () => undefined),
    frames: vi.fn(() => [{}]),
    // readMetadata: the one empty code position (null) plus a hidden CSRF field, bound to the admitted endpoint.
    evaluate: vi.fn(async () => ({ url: BINDING.url, entries: [["code", null], ["csrf", "fixture-csrf"]] })),
    waitForTimeout: vi.fn(async () => undefined),
  };
  const context = {
    exposeBinding: vi.fn(async () => { calls.push("exposeBinding"); }),
    addInitScript: vi.fn(async () => { calls.push("addInitScript"); }),
    routeWebSocket: vi.fn(async () => { calls.push("routeWebSocket"); }),
    route: vi.fn(async () => { calls.push("route"); }),
    unroute: vi.fn(async () => { calls.push("unroute"); }),
    unrouteAll: vi.fn(async () => { calls.push("unrouteAll"); }),
    newCDPSession: vi.fn(async () => { calls.push("newCDPSession"); return session; }),
    cookies: vi.fn(async () => []),
  };
  const codeLocator = { elementHandle: vi.fn(async () => codeHandle) };
  const submitLocator = { elementHandle: vi.fn(async () => submitHandle) };
  return { calls, responseListeners, session, codeHandle, submitHandle, page, context, codeLocator, submitLocator };
}

async function preparedWindow(code: string, deadlineAt = Date.now() + 60_000) {
  const f = fakes();
  const window = await createCandidateOtpWindow(f.page as never, f.context as never, ORIGIN, deadlineAt, code);
  await expect(window.prepare(f.codeLocator as never, f.submitLocator as never, code, BINDING)).resolves.toBe(true);
  // Preparation only reads: the code has not entered the page.
  expect(f.codeHandle.fill).not.toHaveBeenCalled();
  expect(f.submitHandle.click).not.toHaveBeenCalled();
  return { f, window };
}

describe("candidate OTP window: code-length gate, single dispatch, deadline and disposal (coverage audit)", () => {
  afterEach(() => { vi.useRealTimers(); });

  // The worker's mail-artifact gate admits 4-12 digits (actionableEmailVerificationShape); the candidate window admits
  // only 4-8. A 9-12 digit candidate code must therefore be refused here, before any fence, page or context call.
  it.each(["123", "123456789", "123456789012", "12a456", "", " 482913"])("refuses the code %j before touching the context or page", async (code) => {
    const f = fakes();
    await expect(createCandidateOtpWindow(f.page as never, f.context as never, ORIGIN, Date.now() + 60_000, code)).rejects.toThrow("OTP_WINDOW_CODE_INVALID");
    expect(f.calls).toEqual([]);
  });

  it.each(["4829", "82630417"])("installs the full request fence for the boundary code length %j", async (code) => {
    const f = fakes();
    await createCandidateOtpWindow(f.page as never, f.context as never, ORIGIN, Date.now() + 60_000, code);
    expect(f.calls).toEqual(expect.arrayContaining(["exposeBinding", "addInitScript", "routeWebSocket", "route", "newCDPSession", "cdp:Fetch.enable", "on:response"]));
  });

  it("dispatches at most once: a second dispatch neither fills nor clicks again", async () => {
    const { f, window } = await preparedWindow("482913");
    await window.dispatch();
    expect(f.codeHandle.fill).toHaveBeenCalledTimes(1);
    expect(f.submitHandle.click).toHaveBeenCalledTimes(1);
    await expect(window.dispatch()).rejects.toThrow("OTP_WINDOW_NOT_READY");
    expect(f.codeHandle.fill).toHaveBeenCalledTimes(1);
    expect(f.submitHandle.click).toHaveBeenCalledTimes(1);
  });

  it.each(["seal", "dispose"] as const)("never dispatches after %s, and a disposed window cannot be prepared again", async (end) => {
    const { f, window } = await preparedWindow("482913");
    window[end]();
    await expect(window.dispatch()).rejects.toThrow("OTP_WINDOW_NOT_READY");
    if (end === "dispose") await expect(window.prepare(f.codeLocator as never, f.submitLocator as never, "482913", BINDING)).resolves.toBe(false);
    expect(f.codeHandle.fill).not.toHaveBeenCalled();
    expect(f.submitHandle.click).not.toHaveBeenCalled();
  });

  it("refuses a dispatch at the claim deadline before the first fill (fake clock), and allows it 1 ms earlier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-01T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const expired = await preparedWindow("482913", start + 1_000);
    vi.setSystemTime(start + 1_000);
    await expect(expired.window.dispatch()).rejects.toThrow("OTP_WINDOW_NOT_READY");
    expect(expired.f.codeHandle.fill).not.toHaveBeenCalled();
    expect(expired.f.submitHandle.click).not.toHaveBeenCalled();

    vi.setSystemTime(start);
    const live = await preparedWindow("482913", start + 1_000);
    vi.setSystemTime(start + 999);
    await live.window.dispatch();
    expect(live.f.codeHandle.fill).toHaveBeenCalledTimes(1);
  });

  // "Context is disposed by the lease on every exit. Never remove the request fence while code remains in the page."
  it("disposal drops only its own listener and handles: the context route and the CDP Fetch fence stay installed", async () => {
    const { f, window } = await preparedWindow("482913");
    await window.dispatch();
    const before = f.calls.length;
    window.dispose();
    await Promise.resolve();
    const disposal = f.calls.slice(before);
    expect(disposal).toEqual(["off:response"]);
    expect(f.page.off).toHaveBeenCalledWith("response", f.responseListeners[0]);
    expect(f.context.unroute).not.toHaveBeenCalled();
    expect(f.context.unrouteAll).not.toHaveBeenCalled();
    expect(f.session.detach).not.toHaveBeenCalled();
    expect(f.calls).not.toContain("cdp:Fetch.disable");
    expect(f.codeHandle.dispose).toHaveBeenCalledTimes(1);
    expect(f.submitHandle.dispose).toHaveBeenCalledTimes(1);
  });
});
