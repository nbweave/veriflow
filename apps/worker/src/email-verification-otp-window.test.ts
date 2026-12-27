import { describe, expect, it } from "vitest";
import { otpCookieListPresent, otpStorageStatePresent, otpValuePresent } from "./email-verification-otp-window";

// P0 OTP RED (docs/cloud/CURRENT-OTP-RED.md). Fixed synthetic inputs; no wall clock, network or browser.
// Chromium stores a cookie's expiry as epoch SECONDS (CDP Storage.getCookies: a double, -1 for a session cookie), and
// Playwright's storageState()/cookies() pass it through as a JS number. 1793570000..1793579999 is
// 2026-11-01T21:53:20Z..2026-11-02T00:39:59Z: every second there starts "179357", so it holds the short code 9357.
const CODE = "9357";
const IN_WINDOW = 1793574366.25;
const OUT_OF_WINDOW = 1793601234.25;
const ENCODINGS: ReadonlyArray<readonly [string, string]> = [
  ["raw", CODE],
  ["base64", Buffer.from(CODE).toString("base64")],
  ["base64url", Buffer.from(CODE).toString("base64url")],
  ["hex", Buffer.from(CODE).toString("hex")],
  ["percent-encoded", [...CODE].map(c => `%${c.charCodeAt(0).toString(16)}`).join("")],
  ["double percent-encoded", encodeURIComponent([...CODE].map(c => `%${c.charCodeAt(0).toString(16)}`).join(""))],
];
const cookie = (fields: Record<string, unknown> = {}) => ({ name: "fixture_csrf", value: "csrf_token.signature", domain: "otp-pin.test", path: "/", expires: IN_WINDOW, httpOnly: true, secure: true, sameSite: "Lax", ...fields });
const state = (cookies: unknown[], origins: unknown[] = []) => ({ cookies, origins });

describe("supported percent-encoded storage with unrelated malformed percent", () => {
  it("keeps benign malformed-percent storage with no code false", () => {
    const cookies = [cookie({ value: "100% %GG %FF", expires: OUT_OF_WINDOW })];
    expect(otpValuePresent(state(cookies), CODE)).toBe(false);
    expect(otpStorageStatePresent(state(cookies), CODE)).toBe(false);
    expect(otpCookieListPresent(cookies, CODE)).toBe(false);
  });
  it.each([
    ["value", { ordinary: "100%", value: "%39%33%35%37" }],
    ["key", { ordinary: "100%", "%39%33%35%37": "ordinary" }],
    ["URL", "https://otp.test/read?code=%39%33%35%37&noise=100%"],
    ["invalid UTF-8 sibling", { ordinary: "%FF", value: "%39%33%35%37" }],
  ])("retains valid encoded code in %s without parsing object data", (_label, value) => {
    expect(otpValuePresent(value, CODE)).toBe(true);
  });
  it.each([
    ["raw code with malformed noise", CODE, "100%"],
    ["healthy percent encoding", "%39%33%35%37", "ordinary"],
    ["percent encoding with unrelated malformed percent", "%39%33%35%37", "100%"],
  ])("retains the actual sensitive value: %s", (_label, value, noise) => {
    const cookies = [cookie({ value, expires: OUT_OF_WINDOW }), cookie({ name: "noise", value: noise, expires: OUT_OF_WINDOW })];
    const snapshot = state(cookies);
    expect.soft(otpValuePresent(snapshot, CODE)).toBe(true);
    expect.soft(otpStorageStatePresent(snapshot, CODE)).toBe(true);
    expect.soft(otpCookieListPresent(cookies, CODE)).toBe(true);
  });
  it("retains the same four checked percent-decoding levels", () => {
    const once = "%39%33%35%37", twice = encodeURIComponent(once), three = encodeURIComponent(twice), four = encodeURIComponent(three);
    expect(otpValuePresent({ value: three, noise: "100%" }, CODE)).toBe(true);
    // The original bound checks raw plus three decoded states, not unbounded recursion.
    expect(otpValuePresent({ value: four, noise: "100%" }, CODE)).toBe(false);
  });
});

describe("the RED mechanism, without a clock", () => {
  it("a whole-object scan matches an in-window numeric expiry and no out-of-window one", () => {
    expect(JSON.stringify(IN_WINDOW)).toContain(CODE);
    expect(otpValuePresent(state([cookie(), cookie({ name: "fixture_pending_verification", expires: IN_WINDOW - 2700 })]), CODE)).toBe(true);
    expect(otpValuePresent(state([cookie({ expires: OUT_OF_WINDOW }), cookie({ expires: OUT_OF_WINDOW - 2700 })]), CODE)).toBe(false);
  });
  it("the generic scan keeps its semantics for every other value", () => {
    expect(otpValuePresent({ expires: IN_WINDOW }, CODE)).toBe(true);
    expect(otpValuePresent(IN_WINDOW, CODE)).toBe(true);
    expect(otpValuePresent([cookie()], CODE)).toBe(true);
  });
});

describe("otpStorageStatePresent leaves out only an own finite-number cookie expiry", () => {
  it("keeps the generic verdict for a Proxy list intercepting map", () => {
    let mapReads = 0;
    const cookies = new Proxy([cookie({ value: CODE, expires: OUT_OF_WINDOW })], { get(target, key, receiver) {
      if (key === "map") { mapReads += 1; return () => []; }
      return Reflect.get(target, key, receiver);
    } });
    const snapshot = state(cookies);
    expect(otpValuePresent(snapshot, CODE)).toBe(true);
    expect(otpStorageStatePresent(snapshot, CODE)).toBe(true);
    expect(otpCookieListPresent(cookies, CODE)).toBe(true);
    expect(mapReads).toBe(0);
  });
  it("does not execute an own array map override that hides a real cookie value", () => {
    const cookies = [cookie({ value: CODE })];
    let overrideCalls = 0;
    Object.defineProperty(cookies, "map", { value: () => { overrideCalls += 1; return []; } });
    const snapshot = state(cookies);
    expect(otpValuePresent(snapshot, CODE)).toBe(true);
    expect(otpStorageStatePresent(snapshot, CODE)).toBe(true);
    expect(otpCookieListPresent(cookies, CODE)).toBe(true);
    expect(overrideCalls).toBe(0);
  });
  it.each([["in-window", IN_WINDOW], ["out-of-window", OUT_OF_WINDOW], ["session (-1)", -1], ["zero", 0]] as const)("does not refuse a %s numeric expiry", (_label, expires) => {
    expect(otpStorageStatePresent(state([cookie({ expires }), cookie({ name: "fixture_pending_verification", expires })]), CODE)).toBe(false);
  });
  it("does not mutate the snapshot it checks", () => {
    const snapshot = state([cookie()]);
    const before = JSON.stringify(snapshot);
    otpStorageStatePresent(snapshot, CODE);
    expect(JSON.stringify(snapshot)).toBe(before);
  });
  it.each(ENCODINGS)("still refuses a %s code in any other cookie leaf or in localStorage", (_label, encoded) => {
    for (const field of ["name", "value", "domain", "path", "sameSite", "partitionKey", "unknownField"]) {
      expect(otpStorageStatePresent(state([cookie({ [field]: `x${encoded}x` })]), CODE)).toBe(true);
    }
    expect(otpStorageStatePresent(state([cookie()], [{ origin: "https://otp-pin.test", localStorage: [{ name: "otp", value: encoded }] }]), CODE)).toBe(true);
    expect(otpStorageStatePresent(state([cookie()], [{ origin: "https://otp-pin.test", localStorage: [{ name: `k${encoded}`, value: "x" }] }]), CODE)).toBe(true);
    expect(otpStorageStatePresent(state([cookie()], [{ origin: `https://${encoded}.test`, localStorage: [] }]), CODE)).toBe(true);
  });
  it.each([
    ["a string expiry", cookie({ expires: String(IN_WINDOW) })],
    ["an object expiry", cookie({ expires: { at: IN_WINDOW } })],
    ["an array expiry", cookie({ expires: [IN_WINDOW] })],
    ["the same number in another cookie field", cookie({ maxAge: IN_WINDOW })],
    ["the same number in a nested cookie field", cookie({ partition: { expires: IN_WINDOW } })],
  ] as const)("still refuses %s holding the code", (_label, record) => {
    expect(otpStorageStatePresent(state([record]), CODE)).toBe(true);
  });
  it("still refuses the same number outside a cookie record", () => {
    expect(otpStorageStatePresent({ ...state([cookie()]), savedAt: IN_WINDOW }, CODE)).toBe(true);
    expect(otpStorageStatePresent(state([cookie()], [{ origin: "https://otp-pin.test", localStorage: [], expires: IN_WINDOW }]), CODE)).toBe(true);
    expect(otpStorageStatePresent(state([cookie()], [{ origin: "https://otp-pin.test", localStorage: [{ name: "exp", value: String(IN_WINDOW) }] }]), CODE)).toBe(true);
  });
  it("scans a record that is not plain data whole (fail closed)", () => {
    const getter = cookie(); Object.defineProperty(getter, "expires", { get: () => IN_WINDOW, enumerable: true });
    const withToJson = { ...cookie(), toJSON() { return { expires: IN_WINDOW }; } };
    class CookieRecord { name = "fixture_csrf"; expires = IN_WINDOW; }
    const subclassed = new (class extends Array {})(); subclassed.push(cookie());
    for (const record of [getter, withToJson, new CookieRecord()]) expect(otpStorageStatePresent(state([record]), CODE)).toBe(true);
    expect(otpStorageStatePresent({ cookies: subclassed, origins: [] }, CODE)).toBe(true);
    const cookiesGetter = { origins: [] }; Object.defineProperty(cookiesGetter, "cookies", { get: () => [cookie()], enumerable: true });
    expect(otpStorageStatePresent(cookiesGetter, CODE)).toBe(true);
    expect(otpStorageStatePresent({ ...state([cookie()]), toJSON: () => ({ at: IN_WINDOW }) }, CODE)).toBe(true);
    expect(otpStorageStatePresent(`{"expires":${IN_WINDOW}}`, CODE)).toBe(true);
    expect(otpStorageStatePresent(undefined, CODE)).toBe(true);
  });
  it("keeps the generic verdict for a snapshot without a cookie list", () => {
    expect(otpStorageStatePresent({ origins: [], expires: IN_WINDOW }, CODE)).toBe(true);
    expect(otpStorageStatePresent({ cookies: { 0: cookie() }, origins: [] }, CODE)).toBe(true);
    expect(otpStorageStatePresent({ cookies: [], origins: [] }, CODE)).toBe(false);
  });
});

describe("otpCookieListPresent (context.cookies()) applies the same single exclusion", () => {
  it("does not refuse in-window, out-of-window or session numeric expiries", () => {
    expect(otpValuePresent([cookie()], CODE)).toBe(true);
    expect(otpCookieListPresent([cookie(), cookie({ expires: OUT_OF_WINDOW }), cookie({ expires: -1 })], CODE)).toBe(false);
  });
  it.each(ENCODINGS)("still refuses a %s code in a cookie name, value or path", (_label, encoded) => {
    for (const field of ["name", "value", "path"]) expect(otpCookieListPresent([cookie({ [field]: encoded })], CODE)).toBe(true);
  });
  it("still refuses a non-number expiry and any shape that is not a plain list", () => {
    expect(otpCookieListPresent([cookie({ expires: String(IN_WINDOW) })], CODE)).toBe(true);
    expect(otpCookieListPresent({ 0: cookie() }, CODE)).toBe(true);
    expect(otpCookieListPresent(undefined, CODE)).toBe(true);
  });
});
