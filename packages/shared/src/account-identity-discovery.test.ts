import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, analyzeIdentityDiscoveryHtml, identityDiscoveryReference,
  IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS, IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA, IDENTITY_DISCOVERY_GET_MAX_MS, IDENTITY_DISCOVERY_GET_MIN_MS,
  IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES, IDENTITY_DISCOVERY_RESULT_RESERVE_MS,
  observeIdentityDiscovery, observeIdentityDiscoveryPage, pathLooksLikeIdentifier, selectIdentityDiscoveryLinks, validateIdentityDiscoveryDiagnostics, validateIdentityDiscoveryObservation,
  type IdentityDiscoveryDiagnostics,
} from "./account-identity-discovery";
import { ACCOUNT_PROOF_HTML_MAX_BYTES, ACCOUNT_PROOF_HTML_SCHEMA, accountLoginProofReference, observeAccountProofResource } from "./account-login-proof";

// Root2365 identity discovery. Synthetic values only; no real site, account or private data.
const ORIGIN = "https://discovery.example";
const SUBJECT = "owner@discovery.example";
const LOGIN = "owner_name";
const IDENTITY = { subject: SUBJECT, loginIdentifier: LOGIN };
const SCOPE = { origin: ORIGIN, subject: SUBJECT, loginIdentifier: LOGIN, binding: "b".repeat(64), expiresAt: "x", schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA,
  purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, entrypointPath: "/welcome" };
const html = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const settings = html(`<h1>Settings</h1><form action="/save" method="post"><input type="email" name="email" value="${SUBJECT}"><input name="username" value="${LOGIN}"><button>Save</button></form>`);

function fakePage(routes: Record<string, { status?: number; type?: string | null; body: string; bytes?: Buffer; redirectTo?: string; onBody?: () => void; onGoto?: () => void; noResponse?: boolean; serviceWorker?: boolean }>, start: string) {
  let current = start;
  const page = {
    url: () => current,
    goto: vi.fn(async (url: string) => {
      const route = routes[url];
      if (!route) throw new Error(`unexpected GET ${url}`);
      const final = route.redirectTo ?? url; current = final; route.onGoto?.();
      if (route.noResponse) return null;
      const body = route.bytes ?? Buffer.from(route.body);
      return { url: () => final, status: () => route.status ?? 200, fromServiceWorker: () => route.serviceWorker === true,
        request: () => ({ url: () => final, redirectedFrom: () => (route.redirectTo ? { url: () => url } : null) }),
        allHeaders: async () => (route.type === null ? {} : { "content-type": route.type ?? "text/html; charset=utf-8" }), body: async () => { route.onBody?.(); return body; } };
    }),
  };
  return page;
}
const deadline = () => Date.now() + 30_000;

describe("value-free page analysis", () => {
  it("finds exactly one subject field that the unchanged HTML proof observer would accept", () => {
    const r = analyzeIdentityDiscoveryHtml(settings, IDENTITY);
    expect(r.eligibleField).toBe("email");
    expect(r.fields).toEqual([
      { fieldName: "email", fieldNameAccepted: true, matchesProofSubject: true, matchesLoginIdentifier: false, inPasswordForm: false, proofObserverAccepts: true },
      { fieldName: "username", fieldNameAccepted: true, matchesProofSubject: false, matchesLoginIdentifier: true, inPasswordForm: false, proofObserverAccepts: false },
    ]);
    expect(JSON.stringify(r.fields)).not.toContain(SUBJECT);
    expect(JSON.stringify(r.fields)).not.toContain(LOGIN);
  });
  it("treats a login-identifier-only match as information, never as an eligible proof field", () => {
    const r = analyzeIdentityDiscoveryHtml(html(`<input name="username" value="${LOGIN}">`), IDENTITY);
    expect(r.eligibleField).toBeNull();
    expect(r.fields[0]).toMatchObject({ matchesProofSubject: false, matchesLoginIdentifier: true, proofObserverAccepts: false });
  });
  it("never accepts a retained/echoed login form (a form holding a password input)", () => {
    const r = analyzeIdentityDiscoveryHtml(html(`<form method="post"><input name="email" value="${SUBJECT}"><input type="password" name="password"></form>`), IDENTITY);
    expect(r.fields[0]).toMatchObject({ matchesProofSubject: true, inPasswordForm: true });
    expect(r.eligibleField).toBeNull();
  });
  it("refuses duplicate subject fields and a duplicated field name", () => {
    expect(analyzeIdentityDiscoveryHtml(html(`<input name="email" value="${SUBJECT}"><input name="contact" value="${SUBJECT}">`), IDENTITY).eligibleField).toBeNull();
    const same = analyzeIdentityDiscoveryHtml(html(`<input name="email" value="${SUBJECT}"><input name="email" value="${SUBJECT}">`), IDENTITY);
    expect(same.fields[0]!.proofObserverAccepts).toBe(false);
    expect(same.eligibleField).toBeNull();
  });
  it("ignores fields in inert containers and withholds an identity-bearing or ungrammatical field name", () => {
    expect(analyzeIdentityDiscoveryHtml(html(`<template><input name="email" value="${SUBJECT}"></template>`), IDENTITY).fields).toEqual([]);
    const r = analyzeIdentityDiscoveryHtml(html(`<input name="${LOGIN}" value="${SUBJECT}"><input name="1bad" value="${LOGIN}">`), IDENTITY);
    expect(r.fields.map((f) => f.fieldName)).toEqual([null, null]);
    expect(r.eligibleField).toBeNull();
  });
});

describe("link selection from actual landing links", () => {
  const anchors = [
    { href: "/logout", text: "Log out" }, { href: "https://other.example/settings", text: "Settings" }, { href: "/settings?tab=1", text: "Settings" },
    { href: "/settings#top", text: "Settings" }, { href: `/profile/${LOGIN}`, text: "Profile" }, { href: "/welcome", text: "account" },
    { href: "/account/delete", text: "Delete account" }, { href: "/settings", text: "Settings" }, { href: "/setting/general", text: "General" },
    { href: "/feed", text: "Feed" }, { href: "/profile/edit", text: "Edit profile" }, { href: "/account", text: "My account" }, { href: "/settings", text: "dup" },
  ];
  it("takes at most three safe same-origin account/settings/profile/edit links in document order", () => {
    expect(selectIdentityDiscoveryLinks(anchors, `${ORIGIN}/home`, ORIGIN, "/welcome", IDENTITY))
      .toEqual([`${ORIGIN}/settings`, `${ORIGIN}/setting/general`, `${ORIGIN}/profile/edit`]);
  });
  it("takes whole-token account links before substring and label matches, still capped at three", () => {
    const privacy = "/setting/privacy-setting";
    const general = "/setting/general-setting";
    const hashtag = "/hashtag/usaaccounts";
    const labelOnly = "/dashboard";
    const extraWeak = "/hashtag/myaccounts";
    const anchors = [
      { href: hashtag, text: "trend" },
      { href: privacy, text: "Privacy" },
      { href: general, text: "General" },
      { href: privacy, text: "Privacy again" },
      { href: "/account/logout", text: "Log out" },
      { href: labelOnly, text: "Account" },
      { href: extraWeak, text: "more accounts" },
      { href: "/logout", text: "Log out" },
      { href: "https://other.example/accounts", text: "Accounts" },
      { href: "/settings?tab=1", text: "Settings" },
      { href: "/settings#top", text: "Settings" },
      { href: `/profile/${LOGIN}`, text: "Profile" },
      { href: "/account/delete", text: "Delete account" },
      { href: "/welcome", text: "account" },
    ];
    const selected = selectIdentityDiscoveryLinks(anchors, `${ORIGIN}/home`, ORIGIN, "/welcome", IDENTITY);
    expect(selected).toEqual([`${ORIGIN}${privacy}`, `${ORIGIN}${general}`, `${ORIGIN}${hashtag}`]);
    expect(selected).toHaveLength(3);
    expect(selected.filter((href) => href === `${ORIGIN}${privacy}`)).toHaveLength(1);
    for (const refused of [`${ORIGIN}/logout`, `${ORIGIN}/account/logout`, "https://other.example/accounts", `${ORIGIN}/settings?tab=1`, `${ORIGIN}/settings#top`, `${ORIGIN}/profile/${LOGIN}`, `${ORIGIN}/account/delete`, `${ORIGIN}/welcome`, `${ORIGIN}${labelOnly}`, `${ORIGIN}${extraWeak}`]) {
      expect(selected).not.toContain(refused);
    }
    // Label-only text passes the filter but stays weak: a later whole-token path outranks it.
    expect(selectIdentityDiscoveryLinks(
      [{ href: labelOnly, text: "Account" }, { href: privacy, text: "Privacy" }],
      `${ORIGIN}/home`, ORIGIN, "/welcome", IDENTITY,
    )).toEqual([`${ORIGIN}${privacy}`, `${ORIGIN}${labelOnly}`]);
  });
});

describe("one page observation (browser-owned response body, value-free result)", () => {
  it("is eligible only on an exact 200 text/html UTF-8 queryless page", async () => {
    const page = fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscoveryPage(page, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
    expect(r.page).toMatchObject({ path: "/settings", status: 200, htmlUtf8: true, redirected: false, eligibleField: "email", pathAcceptedByAuthority: true });
  });
  it.each([
    ["redirect", { body: settings, redirectTo: `${ORIGIN}/settings2` }, "/settings"],
    ["404", { status: 404, body: settings }, "/settings"],
    ["non-HTML", { type: "application/json", body: settings }, "/settings"],
    ["oversized body", { body: settings + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES) }, "/settings"],
    ["credential-entry page", { body: settings }, "/welcome"],
  ])("is never eligible after a %s", async (_label, route, path) => {
    const url = `${ORIGIN}${path}`;
    const page = fakePage({ [url]: route as any, [`${ORIGIN}/settings2`]: { body: settings } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscoveryPage(page, url, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
    expect(r.page.eligibleField).toBeNull();
  });
  it("never strips a query, never emits an identity-bearing or dotted path", async () => {
    const urls = [`${ORIGIN}/settings?x=1`, `${ORIGIN}/profile/${LOGIN}`, `${ORIGIN}/settings.php`];
    for (const url of urls) {
      const page = fakePage({ [url]: { body: settings } }, `${ORIGIN}/home`);
      const r = await observeIdentityDiscoveryPage(page, url, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
      expect(r.page.path).toBeNull();
      expect(r.page.eligibleField).toBeNull();
    }
  });
  it("the descriptor of an eligible page is exactly what the UNCHANGED HTML proof observer accepts on the same body", async () => {
    const page = fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscoveryPage(page, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
    const proof = { origin: ORIGIN, path: r.page.path, subject: SUBJECT, binding: "b", expiresAt: "x", schema: ACCOUNT_PROOF_HTML_SCHEMA, field: r.page.eligibleField };
    const proofPage = fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`);
    await expect(observeAccountProofResource(proofPage, proof, true, deadline())).resolves.toBe(true);
  });
});

describe("whole bounded discovery", () => {
  const landing = html(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/account">Account</a><a href="/account/notifications">Account mail</a><a href="/logout">Logout</a>`);
  it("observes the landing page and at most three of its links, and reports CANDIDATES", async () => {
    const page = fakePage({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings },
      [`${ORIGIN}/profile/edit`]: { body: html("<p>no identity</p>") }, [`${ORIGIN}/account`]: { body: html("<p>none</p>") } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false });
    expect(page.goto).toHaveBeenCalledTimes(4);
    expect(r.outcome).toBe("CANDIDATES");
    expect(r.pages.map((p) => [p.role, p.path, p.eligibleField])).toEqual([["LANDING", "/home", null], ["LINK", "/settings", "email"], ["LINK", "/profile/edit", null], ["LINK", "/account", null]]);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it("reports NONE when nothing is eligible", async () => {
    const page = fakePage({ [`${ORIGIN}/home`]: { body: html("<p>feed</p>") } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false });
    expect(r).toMatchObject({ outcome: "NONE" });
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it.each([[`${ORIGIN}/home?token=t`], ["https://other.example/home"]])("never re-GETs an unsupported landing %s", async (start) => {
    const page = fakePage({}, start);
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false });
    expect(page.goto).not.toHaveBeenCalled();
    expect(r.outcome).toBe("LANDING_UNSUPPORTED");
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
});

describe("Root3386 bare-root fallback for a query/fragment landing at exactly /", () => {
  // Synthetic suffix values only. The only allowed navigation is the bare root, with the existing options and no referer.
  const ROOT = `${ORIGIN}/`;
  const links = html(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/account">Account</a><a href="/account/notifications">Account mail</a>`);
  const run = (page: any, challenge: (p: any) => Promise<boolean> = async () => false, scope: any = SCOPE) =>
    observeIdentityDiscovery(page, scope, { entryPath: "/welcome", deadline: deadline(), challenge });
  const navigations = (page: any) => page.goto.mock.calls.map((call: any[]) => call[0]);
  const noSuffixSent = (page: any, ...values: string[]) => {
    for (const call of page.goto.mock.calls) expect(Object.keys(call[1]).sort()).toEqual(["timeout", "waitUntil"]);
    for (const value of values) expect(JSON.stringify(page.goto.mock.calls)).not.toContain(value);
  };

  it("a root query makes ONE query-free root GET, then only the existing at most three links; a real subject field is a valid candidate", async () => {
    const page = fakePage({ [ROOT]: { body: links }, [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/profile/edit`]: { body: html("<p>no identity</p>") },
      [`${ORIGIN}/account`]: { body: html("<p>none</p>") } }, `${ORIGIN}/?cache=c1v`);
    const r = await run(page);
    expect(navigations(page)).toEqual([ROOT, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`, `${ORIGIN}/account`]);
    noSuffixSent(page, "cache", "c1v", "?");
    expect(r.outcome).toBe("CANDIDATES");
    expect(r.pages.map((p) => [p.role, p.path, p.eligibleField])).toEqual([["LANDING", null, null], ["LINK", "/settings", "email"], ["LINK", "/profile/edit", null], ["LINK", "/account", null]]);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
    expect(JSON.stringify(r)).not.toContain("c1v");
    const proof = { origin: ORIGIN, path: r.pages[1]!.path, subject: SUBJECT, binding: "b", expiresAt: "x", schema: ACCOUNT_PROOF_HTML_SCHEMA, field: r.pages[1]!.eligibleField };
    await expect(observeAccountProofResource(fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`), proof, true, deadline())).resolves.toBe(true);
  });
  it("the LANDING row is the new response's own, and / stays ineligible even with a perfect subject field", async () => {
    const page = fakePage({ [ROOT]: { body: settings } }, `${ORIGIN}/?cache=c1v`);
    const r = await run(page);
    expect(navigations(page)).toEqual([ROOT]);
    expect(r.outcome).toBe("NONE");
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toMatchObject({ role: "LANDING", path: null, status: 200, htmlUtf8: true, redirected: false, queryPresent: false, hashPresent: false,
      pathAcceptedByAuthority: false, eligibleField: null });
    expect(r.pages[0]!.fields.find((f) => f.matchesProofSubject)).toMatchObject({ proofObserverAccepts: true });
    expect(validateIdentityDiscoveryObservation("NONE", r.pages)).toBe(true);
    expect(validateIdentityDiscoveryObservation("CANDIDATES", r.pages)).toBe(false);
  });
  it.each([[`${ORIGIN}/#f1v`], [`${ORIGIN}/?token=t1v&next=%2Fhome`], [`${ORIGIN}/?token=t1v#f1v`]])("strips the suffix of %s only for the separate root GET", async (start) => {
    const page = fakePage({ [ROOT]: { body: html("<p>feed</p>") } }, start);
    const r = await run(page);
    expect(navigations(page)).toEqual([ROOT]);
    noSuffixSent(page, "t1v", "f1v", "token", "next", "?", "#");
    expect(r.outcome).toBe("NONE");
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it.each([
    ["a non-root token query", `${ORIGIN}/home?token=t1v`, SCOPE], ["a non-root fragment", `${ORIGIN}/home#t1v`, SCOPE], ["a root-like path", `${ORIGIN}/index?cache=c1v`, SCOPE],
    ["a double-slash path", `${ORIGIN}//?cache=c1v`, SCOPE], ["URL credentials", "https://u1v:p1v@discovery.example/?cache=c1v", SCOPE],
    ["a URL username only", "https://u1v@discovery.example/#c1v", SCOPE], ["a URL password only", "https://:p1v@discovery.example/?cache=c1v", SCOPE],
    ["non-HTTPS (same origin)", "http://discovery.example/?cache=c1v", { ...SCOPE, origin: "http://discovery.example" }],
  ])("keeps refusing %s with no GET and a value-free marker", async (_label, start, scope) => {
    const page = fakePage({}, start);
    const r = await run(page, async () => false, scope);
    expect(page.goto).not.toHaveBeenCalled();
    expect(r.outcome).toBe("LANDING_UNSUPPORTED");
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toMatchObject({ role: "LANDING", path: null, status: null });
    expect(JSON.stringify(r)).not.toMatch(/t1v|c1v|u1v|p1v/u);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it("keeps refusing a cross-origin root query with no GET", async () => {
    const page = fakePage({}, "https://other.example/?cache=c1v");
    const r = await run(page);
    expect(page.goto).not.toHaveBeenCalled();
    expect(r).toEqual({ outcome: "LANDING_UNSUPPORTED", pages: [] });
  });
  it("a bare root response that redirects back to a query URL gives no links and no candidate", async () => {
    const page = fakePage({ [ROOT]: { body: links + settings, redirectTo: `${ORIGIN}/?cache=c2v` } }, `${ORIGIN}/?cache=c1v`);
    const r = await run(page);
    expect(navigations(page)).toEqual([ROOT]);
    expect(r.outcome).toBe("NONE");
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toMatchObject({ role: "LANDING", path: null, redirected: true, queryPresent: true, eligibleField: null });
    expect(JSON.stringify(r)).not.toMatch(/c1v|c2v/u);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it("a challenge after the bare root GET stops at once, with no further GET and no eligible page", async () => {
    const page = fakePage({ [ROOT]: { body: links }, [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/?cache=c1v`);
    const challenge = vi.fn(async () => true);
    const r = await run(page, challenge);
    expect(navigations(page)).toEqual([ROOT]);
    expect(challenge).toHaveBeenCalledTimes(1);
    expect(r.outcome).toBe("CHALLENGE_STOP");
    expect(r.pages.every((p) => p.eligibleField === null)).toBe(true);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
});

describe("Root3470 value-free response-admission diagnostics (decisions unchanged)", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const ctx = (role: "LANDING" | "LINK" = "LINK") => ({ origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role });
  const SENTINELS = ["windows-1251", "application/json", "SENTINEL_BODY_TEXT", SUBJECT, LOGIN, "c1v", "cache", "token"];
  const noRaw = (value: unknown) => { const json = JSON.stringify(value); for (const s of SENTINELS) expect(json).not.toContain(s); };
  const observeOne = async (route: Parameters<typeof fakePage>[0][string]) => {
    const url = `${ORIGIN}/settings`;
    return observeIdentityDiscoveryPage(fakePage({ [url]: route }, `${ORIGIN}/home`), url, ctx());
  };

  it("ADMITTED: every check passes and the row is exactly the previously eligible row", async () => {
    const r = await observeOne({ body: settings });
    expect(r.admission).toEqual({ role: "LINK", result: "ADMITTED", contentTypeAccepted: true, contentTypeClass: "TEXT_HTML", charsetAccepted: true, charsetClass: "UTF8",
      bodyBytes: Buffer.byteLength(settings), bodyWithinCap: true, beforeDeadlineAtBody: true, utf8Valid: true, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: false, getFailureClass: null,
      timeoutMs: 25_000, elapsedMs: expect.any(Number), responseCommitted: true,
      proofFieldDiagnostics: [{
        accepted: true, elementCount: 1, matchingLiveInputCount: 1, inertElementCount: 0, nonInputCount: 0, unsupportedTypeCount: 0, attributeCountInvalidCount: 0,
        duplicateNameAttribute: false, commentInDivergentContainer: false, plaintextOrFrameset: false, bangCommentEnd: false, rawNameHitCount: 1,
        rawNameOutsideField: false, scriptDoubleEscape: false, fieldInBrowserRawText: false,
        otherNamedValueCount: 0, otherNamedSubjectValueCount: 0, rawNameHitsOutsideElements: 0, rawNameHitsInBrowserRawText: 0,
      }] });
    expect(r.page).toMatchObject({ status: 200, htmlUtf8: true, eligibleField: "email", path: "/settings" });
  });
  it.each([
    ["C1 a non-HTML content type", { type: "application/json; charset=utf-8", body: settings }, { result: "CONTENT_TYPE", contentTypeAccepted: false, contentTypeClass: "OTHER", charsetAccepted: true, charsetClass: "UTF8", utf8Valid: true, utf8Scope: "WHOLE_BODY" }],
    ["C1 an absent content type", { type: null, body: settings }, { result: "CONTENT_TYPE", contentTypeAccepted: false, contentTypeClass: "ABSENT", charsetAccepted: true, charsetClass: "ABSENT", utf8Valid: true }],
    ["C1 XHTML (still refused, as before)", { type: "application/xhtml+xml", body: settings }, { result: "CONTENT_TYPE", contentTypeClass: "XHTML", utf8Valid: true }],
    ["C2 a non-UTF-8 charset", { type: "text/html; charset=windows-1251", body: settings }, { result: "CHARSET", contentTypeAccepted: true, charsetAccepted: false, charsetClass: "OTHER", utf8Valid: true }],
    ["C3 a body above 1048576 bytes", { body: settings + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES) }, { result: "BODY_OVER_CAP", bodyWithinCap: false, utf8Valid: true }],
    ["C5 an invalid UTF-8 body", { body: "", bytes: Buffer.concat([Buffer.from("<html>"), Buffer.from([0xff, 0xfe, 0xc3])]) }, { result: "UTF8_INVALID", bodyWithinCap: true, beforeDeadlineAtBody: true, utf8Valid: false, utf8Scope: "WHOLE_BODY" }],
  ])("%s: names exactly that check, keeps htmlUtf8 false, no field and no raw value", async (_label, route, expected) => {
    const r = await observeOne(route as never);
    expect(r.admission).toMatchObject({ role: "LINK", proofFieldDiagnostics: null, ...expected });
    expect(r.page).toMatchObject({ status: 200, htmlUtf8: false, fields: [], eligibleField: null });
    expect(validateIdentityDiscoveryDiagnostics({ schema: "identity-discovery-admission-diagnostics/v6", remainingMsAtStart: 30_000, landing: { route: "DIRECT", queryPresent: false, hashPresent: false },
      pages: [{ ...r.admission, role: "LANDING", timeoutMs: 15_000 }], linksSelected: 0, outcome: "NONE" })).toBe(true);
    noRaw(r.admission);
  });
  it("C3 reports the exact byte count at and above the cap (1048576 admitted, 1048577 BODY_OVER_CAP), and C3 precedes C4 and C5", async () => {
    const exactBody = settings + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES - Buffer.byteLength(settings));
    expect(Buffer.byteLength(exactBody)).toBe(1048576);
    const exact = await observeOne({ body: exactBody });
    expect(exact.admission).toMatchObject({ result: "ADMITTED", bodyBytes: 1048576, bodyWithinCap: true });
    expect(exact.page).toMatchObject({ status: 200, htmlUtf8: true, eligibleField: "email" });
    const r = await observeOne({ body: "", bytes: Buffer.alloc(1048577, 0xff) });
    // Root3498 M7: the UTF-8 fact is now reported although C3 failed first (diagnostic only; the result is still BODY_OVER_CAP).
    expect(r.admission).toMatchObject({ result: "BODY_OVER_CAP", bodyBytes: 1048577, bodyWithinCap: false, utf8Valid: false, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: false });
  });
  const lateAt = (hook: "onBody" | "onGoto") => {
    const realNow = Date.now.bind(Date); let late = false;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 120_000 : 0));
    return { [hook]: () => { late = true; } };
  };
  it.each([
    ["C1 over C2", { type: "application/json; charset=windows-1251", body: settings }, "CONTENT_TYPE"],
    ["C2 over C3", { type: "text/html; charset=windows-1251", body: "x".repeat(1048577) }, "CHARSET"],
    ["C4 over C5", { body: "", bytes: Buffer.from([0xff, 0xfe]), late: true }, "DEADLINE_AT_BODY"],
    ["C3 over C4", { body: "x".repeat(1048577), late: true }, "BODY_OVER_CAP"],
  ])("precedence %s", async (_label, route, expected) => {
    const { late, ...rest } = route as { late?: boolean };
    const r = await observeOne({ ...rest, ...(late ? lateAt("onBody") : {}) } as never);
    expect(r.admission.result).toBe(expected);
    expect(r.page).toMatchObject({ status: 200, htmlUtf8: false });
  });
  it.each([["NO_RESPONSE", { body: settings, noResponse: true }], ["SERVICE_WORKER", { body: settings, serviceWorker: true }]])("maps a pre-body %s with no check fact and status null", async (result, route) => {
    const r = await observeOne(route as never);
    expect(r.admission).toMatchObject({ result, contentTypeAccepted: null, bodyBytes: null, utf8Valid: null });
    expect(r.page).toMatchObject({ status: null, htmlUtf8: false });
  });
  it("maps DEADLINE_AFTER_RESPONSE (deadline passed during the GET)", async () => {
    const r = await observeOne({ body: settings, ...lateAt("onGoto") } as never);
    expect(r.admission).toMatchObject({ result: "DEADLINE_AFTER_RESPONSE", bodyBytes: null });
    expect(r.page).toMatchObject({ status: null, htmlUtf8: false });
  });
  it("C4 the claim deadline reached at body read (after a 200 response)", async () => {
    const realNow = Date.now.bind(Date); let late = false;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 120_000 : 0));
    const r = await observeOne({ body: settings, onBody: () => { late = true; } });
    expect(r.admission).toMatchObject({ result: "DEADLINE_AT_BODY", contentTypeAccepted: true, charsetAccepted: true, bodyWithinCap: true, beforeDeadlineAtBody: false, utf8Valid: true });
    expect(r.page).toMatchObject({ status: 200, htmlUtf8: false });
    vi.restoreAllMocks();
  });
  it("precedence follows the normative order: a wrong type over the cap is CONTENT_TYPE, yet the size fact is kept", async () => {
    const r = await observeOne({ type: "application/json", body: "x".repeat(1048577) });
    expect(r.admission).toMatchObject({ result: "CONTENT_TYPE", bodyWithinCap: false, bodyBytes: 1048577, utf8Valid: true });
  });
  it("names the pre-body reasons without any check fact", async () => {
    const off = await observeOne({ body: settings, redirectTo: "https://other.example/x" });
    expect(off.admission).toEqual({ role: "LINK", result: "OFF_ORIGIN", contentTypeAccepted: null, contentTypeClass: null, charsetAccepted: null, charsetClass: null,
      bodyBytes: null, bodyWithinCap: null, beforeDeadlineAtBody: null, utf8Valid: null, utf8Scope: null, anchorsOnlyHarvest: false, getFailureClass: null,
      timeoutMs: 25_000, elapsedMs: expect.any(Number), responseCommitted: true, proofFieldDiagnostics: null });
    const page = fakePage({}, `${ORIGIN}/home`);
    const late = await observeIdentityDiscoveryPage(page, `${ORIGIN}/settings`, { ...ctx(), deadline: Date.now() - 1 });
    expect(late.admission).toMatchObject({ result: "NOT_REQUESTED_DEADLINE", timeoutMs: null, elapsedMs: 0, responseCommitted: false, proofFieldDiagnostics: null });
    expect(page.goto).not.toHaveBeenCalled();
  });

  describe("discovery diagnostics sink: fallback provenance and unchanged outcomes", () => {
    const landingLinks = html(`<a href="/settings">Settings</a>`);
    const run = async (start: string, routes: Parameters<typeof fakePage>[0], sink?: (d: IdentityDiscoveryDiagnostics) => void) => {
      const page = fakePage(routes, start); const seen: IdentityDiscoveryDiagnostics[] = [];
      const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false, diagnostics: sink ?? ((d) => { seen.push(d); }) });
      return { r, seen, page };
    };
    it("a root query reports BARE_ROOT_FALLBACK with the original suffix only as booleans", async () => {
      const { r, seen } = await run(`${ORIGIN}/?cache=c1v`, { [`${ORIGIN}/`]: { body: landingLinks }, [`${ORIGIN}/settings`]: { body: settings } });
      expect(r.outcome).toBe("CANDIDATES");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ landing: { route: "BARE_ROOT_FALLBACK", queryPresent: true, hashPresent: false }, outcome: "CANDIDATES" });
      expect(seen[0]!.pages.map((p) => [p.role, p.result])).toEqual([["LANDING", "ADMITTED"], ["LINK", "ADMITTED"]]);
      expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
      noRaw(seen[0]);
    });
    it("a plain landing is DIRECT; a NONE with an oversized link-less landing names BODY_OVER_CAP", async () => {
      // Root3498 M5: an oversized landing WITH links now yields its links (see the M5 block); this one has none.
      const { r, seen, page } = await run(`${ORIGIN}/home`, { [`${ORIGIN}/home`]: { body: html("<p>feed</p>") + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES) } });
      expect(r).toMatchObject({ outcome: "NONE" });
      expect(page.goto).toHaveBeenCalledTimes(1);
      expect(r.pages[0]).toMatchObject({ status: 200, htmlUtf8: false });
      expect(seen[0]).toMatchObject({ landing: { route: "DIRECT", queryPresent: false, hashPresent: false }, outcome: "NONE",
        pages: [{ role: "LANDING", result: "BODY_OVER_CAP", anchorsOnlyHarvest: true, utf8Valid: true, utf8Scope: "WHOLE_BODY" }] });
      expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
    });
    it.each([[`${ORIGIN}/home?token=t1v`, "REFUSED_QUERY_OR_HASH"], ["https://other.example/?cache=c1v", "OFF_ORIGIN"], ["not a url", "UNPARSEABLE"]])("%s reports %s with no GET", async (start, route) => {
      const { r, seen, page } = await run(start, {});
      expect(r.outcome).toBe("LANDING_UNSUPPORTED");
      expect(page.goto).not.toHaveBeenCalled();
      expect(seen[0]).toMatchObject({ landing: { route }, pages: [], outcome: "LANDING_UNSUPPORTED" });
      expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
      noRaw(seen[0]);
    });
    it("a throwing (or rejecting) sink changes nothing; without a sink the result is identical", async () => {
      const routes = { [`${ORIGIN}/home`]: { body: landingLinks }, [`${ORIGIN}/settings`]: { body: settings } };
      let calls = 0;
      const a = await run(`${ORIGIN}/home`, routes, () => { calls += 1; throw new Error("sink"); });
      expect(calls).toBe(1);
      const rejecting = await run(`${ORIGIN}/home`, routes, (async () => { calls += 1; throw new Error("async sink"); }) as never);
      expect(calls).toBe(2);
      expect(rejecting.r).toEqual(a.r);
      const b = await observeIdentityDiscovery(fakePage(routes, `${ORIGIN}/home`), SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false });
      expect(a.r).toEqual(b);
      expect(b.outcome).toBe("CANDIDATES");
    });
    it("a GET whose page is gone still reports what was reached (OBSERVATION_FAILED), and the error propagates unchanged", async () => {
      // Root3498 F-GET: only a gone page/context still propagates; other GET errors are typed rows (see the F-GET block).
      const page = fakePage({}, `${ORIGIN}/home`); const seen: IdentityDiscoveryDiagnostics[] = [];
      const gone = new Error("page.goto: Target page, context or browser has been closed");
      page.goto.mockImplementation(async () => { throw gone; });
      await expect(observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false, diagnostics: (d) => { seen.push(d); } }))
        .rejects.toBe(gone);
      expect(seen[0]).toMatchObject({ landing: { route: "DIRECT" }, outcome: null, pages: [{ role: "LANDING", result: "OBSERVATION_FAILED" }] });
      expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
    });
    it("the closed validator refuses extra keys, unknown enums, inconsistent precedence and raw strings", async () => {
      const { seen } = await run(`${ORIGIN}/home`, { [`${ORIGIN}/home`]: { body: html("<p>feed</p>") + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES) } });
      const good = JSON.parse(JSON.stringify(seen[0]));
      expect(validateIdentityDiscoveryDiagnostics(good)).toBe(true);
      const variants = [
        { ...good, extra: 1 }, { ...good, schema: "x" }, { ...good, schema: "identity-discovery-admission-diagnostics/v1" }, { ...good, schema: "identity-discovery-admission-diagnostics/v2" }, { ...good, schema: "identity-discovery-admission-diagnostics/v3" }, { ...good, schema: "identity-discovery-admission-diagnostics/v4" },
        { ...good, remainingMsAtStart: -1 }, { ...good, remainingMsAtStart: 120_001 }, { ...good, remainingMsAtStart: 1.5 }, { ...good, remainingMsAtStart: "100" },
        { ...good, linksSelected: undefined }, { ...good, linksSelected: 4 }, { ...good, linksSelected: -1 }, { ...good, linksSelected: "0" },
        { ...good, pages: [{ ...good.pages[0], getFailureClass: "TIMEOUT" }] }, { ...good, landing: { ...good.landing, route: "OTHER" } },
        { ...good, landing: { ...good.landing, url: "https://x" } },
        { ...good, pages: [{ ...good.pages[0], result: "ADMITTED" }] }, { ...good, pages: [{ ...good.pages[0], contentTypeClass: "text/html" }] },
        { ...good, pages: [{ ...good.pages[0], bodyBytes: 10 }] }, { ...good, pages: [{ ...good.pages[0], utf8Valid: null }] },
        { ...good, pages: [{ ...good.pages[0], role: "LINK" }] }, { ...good, pages: [good.pages[0], good.pages[0]] },
        { ...good, pages: [good.pages[0], ...[1, 2, 3, 4].map(() => ({ ...good.pages[0], role: "LINK" }))] },
        { ...good, pages: [{ ...good.pages[0], bodyBytes: -1 }] }, { ...good, pages: [{ ...good.pages[0], bodyBytes: 1048577.5 }] }, { ...good, pages: [{ ...good.pages[0], bodyBytes: 2 ** 31 }] },
        { ...good, pages: [{ ...good.pages[0], timeoutMs: 2_999 }] }, { ...good, pages: [{ ...good.pages[0], timeoutMs: 15_001 }] }, { ...good, pages: [{ ...good.pages[0], timeoutMs: null }] },
        { ...good, pages: [{ ...good.pages[0], elapsedMs: -1 }] }, { ...good, pages: [{ ...good.pages[0], elapsedMs: 120_001 }] }, { ...good, pages: [{ ...good.pages[0], responseCommitted: false }] },
        { ...good, pages: [{ ...good.pages[0], charsetClass: "OTHER" }] }, { ...good, pages: [{ ...good.pages[0], contentTypeClass: "ABSENT" }] },
        { ...good, pages: [{ ...good.pages[0], result: "NO_RESPONSE" }] }, { ...good, pages: [{ ...good.pages[0], proofFieldDiagnostics: [] }] },
        { ...good, landing: { ...good.landing, route: "OFF_ORIGIN" } }, { ...good, landing: { route: "UNPARSEABLE", queryPresent: false, hashPresent: false }, pages: [], outcome: "LANDING_UNSUPPORTED" },
        { ...good, landing: { ...good.landing, route: "BARE_ROOT_FALLBACK" } }, { ...good, landing: { ...good.landing, queryPresent: true } }, { ...good, outcome: "CANDIDATES" },
      ];
      for (const v of variants) expect(validateIdentityDiscoveryDiagnostics(v), JSON.stringify(v).slice(0, 80)).toBe(false);
    });
  });
});

describe("Root3498 M5 landing anchors-only harvest (LINK rules unchanged)", () => {
  const MIB2 = IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES;
  const linksHtml = `<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/account">Account</a><a href="/account/notifications">Account mail</a>`;
  const oversized = (inner: string) => html(inner + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES));
  const invalidUtf8 = (inner: string) => Buffer.concat([Buffer.from(html(inner)), Buffer.from([0xff, 0xfe, 0xc3])]);
  const linkRoutes = { [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/profile/edit`]: { body: html("<p>no identity</p>") }, [`${ORIGIN}/account`]: { body: html("<p>none</p>") } };
  const run = async (routes: Parameters<typeof fakePage>[0], challenge: (p: any) => Promise<boolean> = async () => false) => {
    const page = fakePage(routes, `${ORIGIN}/home`); const seen: IdentityDiscoveryDiagnostics[] = [];
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge, diagnostics: (d) => { seen.push(d); } });
    return { r, page, d: seen[0]!, gets: page.goto.mock.calls.map((call: any[]) => call[0]) };
  };

  it.each([
    ["an oversized landing", { body: oversized(linksHtml) }, "BODY_OVER_CAP"],
    ["an invalid-UTF-8 landing", { body: "", bytes: invalidUtf8(linksHtml) }, "UTF8_INVALID"],
  ])("%s yields its links: the LINK GETs happen and a valid settings page is a candidate the unchanged proof observer accepts", async (_label, landing, result) => {
    const { r, d, gets } = await run({ [`${ORIGIN}/home`]: landing as never, ...linkRoutes });
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`, `${ORIGIN}/account`]);
    expect(r.outcome).toBe("CANDIDATES");
    // The LANDING row keeps its real admission result: not HTML-admitted, no field, never eligible.
    expect(r.pages[0]).toEqual({ role: "LANDING", path: "/home", status: 200, htmlUtf8: false, redirected: false, queryPresent: false, hashPresent: false,
      pathAcceptedByAuthority: true, pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, fields: [], eligibleField: null });
    expect(r.pages.map((p) => [p.role, p.path, p.eligibleField])).toEqual([["LANDING", "/home", null], ["LINK", "/settings", "email"], ["LINK", "/profile/edit", null], ["LINK", "/account", null]]);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
    expect(d.pages.map((p) => [p.role, p.result, p.anchorsOnlyHarvest])).toEqual([["LANDING", result, true], ["LINK", "ADMITTED", false], ["LINK", "ADMITTED", false], ["LINK", "ADMITTED", false]]);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
    const proof = { origin: ORIGIN, path: r.pages[1]!.path, subject: SUBJECT, binding: "b", expiresAt: "x", schema: ACCOUNT_PROOF_HTML_SCHEMA, field: r.pages[1]!.eligibleField };
    await expect(observeAccountProofResource(fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`), proof, true, deadline())).resolves.toBe(true);
  });

  it("an oversized landing that itself holds a perfect subject field is still never a candidate (landing fields are never analysed for the row)", async () => {
    const { r, d } = await run({ [`${ORIGIN}/home`]: { body: oversized(`<input type="email" name="email" value="${SUBJECT}">`) } });
    expect(r.outcome).toBe("NONE");
    expect(r.pages[0]).toMatchObject({ htmlUtf8: false, fields: [], eligibleField: null });
    expect(d.pages[0]).toMatchObject({ result: "BODY_OVER_CAP", anchorsOnlyHarvest: true });
  });

  it.each([
    ["a non-HTML content type", { type: "application/json", body: oversized(linksHtml) }, "CONTENT_TYPE"],
    ["a non-HTML content type (small, links in body)", { type: "text/plain", body: html(linksHtml) }, "CONTENT_TYPE"],
    ["an absent content type", { type: null, body: oversized(linksHtml) }, "CONTENT_TYPE"],
    ["XHTML", { type: "application/xhtml+xml", body: oversized(linksHtml) }, "CONTENT_TYPE"],
    ["a non-UTF-8 charset", { type: "text/html; charset=windows-1251", body: oversized(linksHtml) }, "CHARSET"],
    ["a non-200 status", { status: 404, body: oversized(linksHtml) }, "BODY_OVER_CAP"],
    ["a redirect (same origin)", { body: oversized(linksHtml), redirectTo: `${ORIGIN}/feed` }, "BODY_OVER_CAP"],
  ])("%s landing yields no links", async (_label, landing, result) => {
    const { r, d, gets } = await run({ [`${ORIGIN}/home`]: landing as never, [`${ORIGIN}/feed`]: landing as never, ...linkRoutes });
    expect(gets).toEqual([`${ORIGIN}/home`]);
    expect(r.outcome).toBe("NONE");
    expect(d.pages).toEqual([expect.objectContaining({ role: "LANDING", result, anchorsOnlyHarvest: false })]);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
  });

  it("an oversized landing whose body is read after the deadline yields no links", async () => {
    const realNow = Date.now.bind(Date); let late = false;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 120_000 : 0));
    try {
      const { r, d, gets } = await run({ [`${ORIGIN}/home`]: { body: oversized(linksHtml), onBody: () => { late = true; } }, ...linkRoutes });
      expect(gets).toEqual([`${ORIGIN}/home`]);
      expect(r.outcome).toBe("NONE");
      expect(d.pages[0]).toMatchObject({ result: "BODY_OVER_CAP", beforeDeadlineAtBody: false, anchorsOnlyHarvest: false });
    } finally { vi.restoreAllMocks(); }
  });

  it("a LINK page over 1048576 bytes, or with invalid UTF-8, is still ineligible and never harvested for further links", async () => {
    const nested = `<a href="/account/more">More account</a>`;
    const { r, d, gets } = await run({
      [`${ORIGIN}/home`]: { body: oversized(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a>`) },
      [`${ORIGIN}/settings`]: { body: settings.replace("</body>", `${nested}${"x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES)}</body>`) },
      [`${ORIGIN}/profile/edit`]: { body: "", bytes: Buffer.concat([Buffer.from(settings.replace("</body>", `${nested}</body>`)), Buffer.from([0xff])]) },
    });
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    expect(r.outcome).toBe("NONE");
    expect(r.pages.slice(1).map((p) => [p.path, p.htmlUtf8, p.fields, p.eligibleField])).toEqual([["/settings", false, [], null], ["/profile/edit", false, [], null]]);
    expect(d.pages.map((p) => [p.role, p.result, p.anchorsOnlyHarvest])).toEqual([["LANDING", "BODY_OVER_CAP", true], ["LINK", "BODY_OVER_CAP", false], ["LINK", "UTF8_INVALID", false]]);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
  });

  it("every link filter still applies to an anchors-only harvest (and inert anchors are not links)", async () => {
    const anchors = [`<template><a href="/settings/hidden">Settings</a></template>`, `<a href="/logout">Log out settings</a>`, `<a href="https://other.example/settings">Settings</a>`,
      `<a href="http://discovery.example/settings">Settings</a>`, `<a href="/settings?tab=1">Settings</a>`, `<a href="/settings#top">Settings</a>`, `<a href="/profile/${LOGIN}">Profile</a>`,
      `<a href="/welcome">account</a>`, `<a href="/account/delete">Delete account</a>`, `<a href="/home">Account home</a>`, `<a href="/feed">Feed</a>`,
      `<a href="/settings/password">Settings</a>`, `<a href="https://u:p@discovery.example/settings">Settings</a>`,
      `<a href="/settings">Settings</a>`, `<a href="/setting/general">General</a>`, `<a href="/profile/edit">Edit profile</a>`, `<a href="/account">My account</a>`].join("");
    const routes = { [`${ORIGIN}/home`]: { body: oversized(anchors) }, [`${ORIGIN}/settings`]: { body: html("<p>a</p>") }, [`${ORIGIN}/setting/general`]: { body: html("<p>b</p>") },
      [`${ORIGIN}/profile/edit`]: { body: html("<p>c</p>") } };
    const { gets } = await run(routes);
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/setting/general`, `${ORIGIN}/profile/edit`]);
    // The same anchors through an admitted landing select the same links (one selection function for both).
    const admitted = await run({ ...routes, [`${ORIGIN}/home`]: { body: html(anchors) } });
    expect(admitted.gets).toEqual(gets);
    expect(admitted.d.pages[0]).toMatchObject({ result: "ADMITTED", anchorsOnlyHarvest: false });
  });

  it("the challenge check still runs after every GET: a challenge on the first LINK stops at once with no eligible page", async () => {
    let calls = 0;
    const { r, gets } = await run({ [`${ORIGIN}/home`]: { body: oversized(linksHtml) }, ...linkRoutes }, async () => (++calls) === 2);
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
    expect(r.outcome).toBe("CHALLENGE_STOP");
    expect(r.pages.every((p) => p.eligibleField === null)).toBe(true);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });

  it("the 2 MiB bound: an anchor beyond the first 2 MiB is never harvested; one before it is", async () => {
    const pad = (n: number) => "x".repeat(n);
    const beyond = Buffer.from(html(`${pad(MIB2)}<a href="/settings">Settings</a>`));
    const far = await run({ [`${ORIGIN}/home`]: { body: "", bytes: beyond }, ...linkRoutes });
    expect(far.gets).toEqual([`${ORIGIN}/home`]);
    expect(far.d.pages[0]).toMatchObject({ result: "BODY_OVER_CAP", anchorsOnlyHarvest: true, utf8Scope: "FIRST_2_MIB", bodyBytes: beyond.length });
    // An anchor that ends exactly at the bound is still inside it.
    const prefix = html("").replace("</body></html>", "");
    const anchor = `<a href="/settings">Settings</a>`;
    const near = Buffer.from(`${prefix}${pad(MIB2 - Buffer.byteLength(prefix) - Buffer.byteLength(anchor))}${anchor}${pad(1024)}</body></html>`);
    expect(near.subarray(0, MIB2).toString("latin1").endsWith(anchor)).toBe(true);
    const inside = await run({ [`${ORIGIN}/home`]: { body: "", bytes: near }, ...linkRoutes });
    expect(inside.gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
    expect(validateIdentityDiscoveryDiagnostics(inside.d)).toBe(true);
  });

  it("the decoder never reads past the bound (only a 2 MiB prefix is decoded)", async () => {
    const spy = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      const body = Buffer.from(html(`${linksHtml}${"x".repeat(3 * 1024 * 1024)}`));
      await run({ [`${ORIGIN}/home`]: { body: "", bytes: body }, ...linkRoutes });
      const sizes = spy.mock.calls.map((call) => (call[0] as Uint8Array | undefined)?.byteLength ?? 0);
      expect(sizes.length).toBeGreaterThan(0);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(MIB2);
    } finally { spy.mockRestore(); }
  });
});

describe("Root3498 M7 UTF-8 diagnostic completeness and the anchors-only flag", () => {
  const observeLanding = async (route: Parameters<typeof fakePage>[0][string]) =>
    observeIdentityDiscoveryPage(fakePage({ [`${ORIGIN}/home`]: route }, `${ORIGIN}/home`), `${ORIGIN}/home`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LANDING" });
  const wrap = (row: unknown, outcome = "NONE") => ({ schema: "identity-discovery-admission-diagnostics/v6", remainingMsAtStart: 30_000, landing: { route: "DIRECT", queryPresent: false, hashPresent: false }, pages: [row], linksSelected: 0, outcome });

  it("reports utf8Valid when an earlier check fails, with its scope; the result and htmlUtf8 are unchanged", async () => {
    const bad = Buffer.concat([Buffer.from("x".repeat(1048577)), Buffer.from([0xff])]);
    const overCapInvalid = await observeLanding({ body: "", bytes: bad });
    expect(overCapInvalid.admission).toMatchObject({ result: "BODY_OVER_CAP", utf8Valid: false, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: true });
    expect(overCapInvalid.page.htmlUtf8).toBe(false);
    const jsonInvalid = await observeLanding({ type: "application/json", body: "", bytes: Buffer.from([0x7b, 0xff, 0x7d]) });
    expect(jsonInvalid.admission).toMatchObject({ result: "CONTENT_TYPE", utf8Valid: false, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: false });
    for (const r of [overCapInvalid, jsonInvalid]) expect(validateIdentityDiscoveryDiagnostics(wrap(r.admission))).toBe(true);
  });

  it("above 2 MiB only the prefix is checked: a sequence cut at the bound is not invalid; an invalid byte inside the prefix is", async () => {
    const cut = Buffer.concat([Buffer.from("x".repeat(IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES - 1)), Buffer.from("é", "utf8"), Buffer.from("tail")]);
    const a = await observeLanding({ body: "", bytes: cut });
    expect(a.admission).toMatchObject({ result: "BODY_OVER_CAP", utf8Valid: true, utf8Scope: "FIRST_2_MIB" });
    const early = Buffer.concat([Buffer.from([0xff]), Buffer.from("x".repeat(IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES + 10))]);
    const b = await observeLanding({ body: "", bytes: early });
    expect(b.admission).toMatchObject({ result: "BODY_OVER_CAP", utf8Valid: false, utf8Scope: "FIRST_2_MIB" });
    for (const r of [a, b]) expect(validateIdentityDiscoveryDiagnostics(wrap(r.admission))).toBe(true);
  });

  it("the closed validator accepts the new facts and refuses unknown keys, wrong scopes and an impossible anchors-only flag", async () => {
    const over = (await observeLanding({ body: html("<p>x</p>") + "x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES) })).admission;
    const ok = (await observeLanding({ body: html("<p>x</p>") })).admission;
    const big = (await observeLanding({ body: "x".repeat(IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES + 1) })).admission;
    expect(over).toMatchObject({ result: "BODY_OVER_CAP", anchorsOnlyHarvest: true });
    for (const row of [over, ok, big]) expect(validateIdentityDiscoveryDiagnostics(wrap(JSON.parse(JSON.stringify(row))))).toBe(true);
    const refused = [
      { ...over, anchorCount: 3 }, { ...over, harvestedHref: "/settings" }, { ...over, anchorsOnlyHarvest: "true" }, { ...over, anchorsOnlyHarvest: null },
      { ...over, utf8Scope: "FIRST_2_MIB" }, { ...over, utf8Scope: "PREFIX" }, { ...over, utf8Scope: null }, { ...over, utf8Valid: null },
      { ...big, utf8Scope: "WHOLE_BODY" }, { ...ok, anchorsOnlyHarvest: true }, { ...over, contentTypeAccepted: false, contentTypeClass: "OTHER", result: "CONTENT_TYPE" },
      { ...over, beforeDeadlineAtBody: false }, { ...admissionLike("NO_RESPONSE"), anchorsOnlyHarvest: true }, { ...admissionLike("NO_RESPONSE"), utf8Scope: "WHOLE_BODY" },
    ];
    for (const row of refused) expect(validateIdentityDiscoveryDiagnostics(wrap(row)), JSON.stringify(row).slice(0, 120)).toBe(false);
    // A LINK row never carries the flag.
    const linkRow = { ...over, role: "LINK" };
    expect(validateIdentityDiscoveryDiagnostics({ ...wrap(ok), pages: [ok, linkRow], linksSelected: 1 })).toBe(false);
    expect(validateIdentityDiscoveryDiagnostics({ ...wrap(ok), pages: [ok, { ...linkRow, anchorsOnlyHarvest: false }], linksSelected: 1 })).toBe(true);
  });
  function admissionLike(result: string) {
    return { role: "LANDING", result, contentTypeAccepted: null, contentTypeClass: null, charsetAccepted: null, charsetClass: null, bodyBytes: null, bodyWithinCap: null,
      beforeDeadlineAtBody: null, utf8Valid: null, utf8Scope: null, anchorsOnlyHarvest: false, getFailureClass: null, timeoutMs: 15_000, elapsedMs: 0, responseCommitted: false, proofFieldDiagnostics: null };
  }
});

describe("Root3498 F-GET: a failed discovery GET is a typed row, never an uncertain login", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const landing = html(`<a href="/profile/edit">Edit profile</a><a href="/settings">Settings</a><a href="/account">Account</a>`);
  const timeout = () => Object.assign(new Error("page.goto: Timeout 10000ms exceeded.\nCall log:\n  - navigating to \"https://discovery.example/x\""), { name: "TimeoutError" });
  const netError = () => new Error("page.goto: net::ERR_CONNECTION_RESET at https://discovery.example/x");
  // A page double whose goto throws `error` for the listed URLs, after optionally advancing the clock.
  const failing = (routes: Parameters<typeof fakePage>[0], failures: Record<string, () => unknown>, start = `${ORIGIN}/home`) => {
    const page = fakePage(routes, start); const real = page.goto.getMockImplementation()!;
    page.goto.mockImplementation((async (url: string, options: unknown) => { if (failures[url]) throw failures[url]!(); return (real as any)(url, options); }) as never);
    return page;
  };
  const run = async (page: any, challenge: (p: any) => Promise<boolean> = async () => false, end = deadline()) => {
    const seen: IdentityDiscoveryDiagnostics[] = [];
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: end, challenge, diagnostics: (d) => { seen.push(d); } });
    return { r, d: seen[0]!, gets: page.goto.mock.calls.map((call: any[]) => call[0]) };
  };
  const failedRow = (role: "LANDING" | "LINK") => ({ role, path: null, status: null, htmlUtf8: false, redirected: false, queryPresent: false, hashPresent: false, pathAcceptedByAuthority: false,
    pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, fields: [], eligibleField: null });

  it("a link GET that times out, followed by a link that qualifies: CANDIDATES with the failed row recorded", async () => {
    const challenge = vi.fn(async () => false);
    const page = failing({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/account`]: { body: html("<p>none</p>") } },
      { [`${ORIGIN}/profile/edit`]: timeout });
    const { r, d, gets } = await run(page, challenge);
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/profile/edit`, `${ORIGIN}/settings`, `${ORIGIN}/account`]);
    expect(r.outcome).toBe("CANDIDATES");
    expect(r.pages[1]).toEqual(failedRow("LINK"));
    expect(r.pages.map((p) => [p.role, p.path, p.eligibleField])).toEqual([["LANDING", "/home", null], ["LINK", null, null], ["LINK", "/settings", "email"], ["LINK", "/account", null]]);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
    // The challenge check ran after every GET that loaded a page (landing, /settings, /account), not after the failed one.
    expect(challenge).toHaveBeenCalledTimes(3);
    expect(d).toMatchObject({ linksSelected: 3, outcome: "CANDIDATES" });
    expect(d.pages.map((p) => [p.role, p.result, p.getFailureClass])).toEqual([["LANDING", "ADMITTED", null], ["LINK", "NAVIGATION_FAILED", "TIMEOUT"], ["LINK", "ADMITTED", null], ["LINK", "ADMITTED", null]]);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
    expect(JSON.stringify(d)).not.toMatch(/Timeout|discovery\.example|navigating/u);
  });

  it("all links fail: typed NONE with one classified row per link", async () => {
    const page = failing({ [`${ORIGIN}/home`]: { body: landing } },
      { [`${ORIGIN}/profile/edit`]: timeout, [`${ORIGIN}/settings`]: netError, [`${ORIGIN}/account`]: () => new Error("something odd") });
    const { r, d, gets } = await run(page);
    expect(gets).toHaveLength(4);
    expect(r.outcome).toBe("NONE");
    expect(r.pages.slice(1)).toEqual([failedRow("LINK"), failedRow("LINK"), failedRow("LINK")]);
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
    expect(d.pages.slice(1).map((p) => [p.result, p.getFailureClass])).toEqual([["NAVIGATION_FAILED", "TIMEOUT"], ["NAVIGATION_FAILED", "NAVIGATION_ERROR"], ["NAVIGATION_FAILED", "OTHER"]]);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
  });

  it.each([["a timeout", timeout, "TIMEOUT"], ["a navigation error", netError, "NAVIGATION_ERROR"], ["a non-Error throw", () => "x", "OTHER"]])(
    "a LANDING GET that fails with %s ends typed NONE (no link, no challenge check) instead of throwing", async (_label, error, cls) => {
      const challenge = vi.fn(async () => false);
      const page = failing({}, { [`${ORIGIN}/home`]: error as () => unknown });
      const { r, d, gets } = await run(page, challenge);
      expect(gets).toEqual([`${ORIGIN}/home`]);
      expect(r).toEqual({ outcome: "NONE", pages: [failedRow("LANDING")] });
      expect(challenge).not.toHaveBeenCalled();
      expect(d).toMatchObject({ linksSelected: 0, outcome: "NONE", pages: [{ role: "LANDING", result: "NAVIGATION_FAILED", getFailureClass: cls }] });
      expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
      expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
    });

  it("a bare-root fallback GET that fails is typed too", async () => {
    const page = failing({}, { [`${ORIGIN}/`]: timeout }, `${ORIGIN}/?cache=c1v`);
    const { r, d } = await run(page);
    expect(r.outcome).toBe("NONE");
    expect(d).toMatchObject({ landing: { route: "BARE_ROOT_FALLBACK" }, pages: [{ result: "NAVIGATION_FAILED", getFailureClass: "TIMEOUT" }] });
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
  });

  it("a header/body read that throws after the navigation is BODY_READ_FAILED and that page IS challenge-checked", async () => {
    const page = fakePage({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/account`]: { body: html("<p>none</p>") },
      [`${ORIGIN}/profile/edit`]: { body: "", onBody: () => { throw new Error("Protocol error (Network.getResponseBody): No resource with given identifier found"); } } }, `${ORIGIN}/home`);
    const challenge = vi.fn(async () => false);
    const { r, d } = await run(page, challenge);
    expect(r.outcome).toBe("CANDIDATES");
    expect(challenge).toHaveBeenCalledTimes(4);
    expect(d.pages[1]).toMatchObject({ result: "BODY_READ_FAILED", getFailureClass: "OTHER", bodyBytes: null });
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
    // A challenge on that page still stops at once.
    const stopPage = fakePage({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/profile/edit`]: { body: "", onBody: () => { throw new Error("x"); } } }, `${ORIGIN}/home`);
    let calls = 0;
    const stopped = await run(stopPage, async () => (++calls) === 2);
    expect(stopped.gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/profile/edit`]);
    expect(stopped.r.outcome).toBe("CHALLENGE_STOP");
    expect(validateIdentityDiscoveryObservation(stopped.r.outcome, stopped.r.pages)).toBe(true);
  });

  it("a challenge after a later successful GET still stops at once after a failed one", async () => {
    let calls = 0;
    const page = failing({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/account`]: { body: html("<p>none</p>") } },
      { [`${ORIGIN}/profile/edit`]: timeout });
    const { r, gets } = await run(page, async () => (++calls) === 2);
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/profile/edit`, `${ORIGIN}/settings`]);
    expect(r.outcome).toBe("CHALLENGE_STOP");
    expect(r.pages.every((p) => p.eligibleField === null)).toBe(true);
  });

  it("the deadline is still honoured: a GET timeout that runs into the deadline ends the discovery typed, and the skipped links are visible", async () => {
    const realNow = Date.now.bind(Date); let late = false;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + (late ? 120_000 : 0));
    const page = failing({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings } },
      { [`${ORIGIN}/profile/edit`]: () => { late = true; return timeout(); } });
    const { r, d, gets } = await run(page);
    expect(gets).toEqual([`${ORIGIN}/home`, `${ORIGIN}/profile/edit`]);
    expect(r.outcome).toBe("NONE");
    expect(d).toMatchObject({ linksSelected: 3, outcome: "NONE" });
    expect(d.pages).toHaveLength(2);
    expect(validateIdentityDiscoveryDiagnostics(d)).toBe(true);
    // The goto timeout is bounded by the deadline as before (when >= 3_000 ms remain).
    const page2 = fakePage({ [`${ORIGIN}/home`]: { body: html("<p>x</p>") } }, `${ORIGIN}/home`);
    vi.restoreAllMocks();
    await run(page2, async () => false, Date.now() + 5_000);
    const options = (page2.goto.mock.calls[0] as unknown[])[1] as { timeout: number; waitUntil: string };
    expect(options.timeout).toBeLessThanOrEqual(5_000);
    expect(options.timeout).toBeGreaterThanOrEqual(3_000);
    expect(options).toMatchObject({ waitUntil: "domcontentloaded" });
  });

  it("a gone page or context still propagates (kept), with the reached facts reported", async () => {
    for (const message of ["page.goto: Target page, context or browser has been closed", "Navigation failed because page was closed!", "page.goto: Navigating frame was detached"]) {
      const page = failing({ [`${ORIGIN}/home`]: { body: landing } }, { [`${ORIGIN}/profile/edit`]: () => new Error(message) });
      const seen: IdentityDiscoveryDiagnostics[] = [];
      await expect(observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false, diagnostics: (d) => { seen.push(d); } })).rejects.toThrow(message);
      expect(seen[0]!.pages.map((p) => p.result)).toEqual(["ADMITTED", "OBSERVATION_FAILED"]);
      expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
    }
    const closed = Object.assign(failing({}, { [`${ORIGIN}/home`]: timeout }), { isClosed: () => true });
    await expect(observeIdentityDiscovery(closed, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => false })).rejects.toThrow("Timeout");
  });

  it("the closed validator: a failure class only on the two failure results, from the closed list", async () => {
    const page = failing({ [`${ORIGIN}/home`]: { body: landing } }, { [`${ORIGIN}/profile/edit`]: timeout, [`${ORIGIN}/settings`]: timeout, [`${ORIGIN}/account`]: timeout });
    const good = JSON.parse(JSON.stringify((await run(page)).d));
    expect(validateIdentityDiscoveryDiagnostics(good)).toBe(true);
    const at = (i: number, over: object) => ({ ...good, pages: good.pages.map((p: any, j: number) => (j === i ? { ...p, ...over } : p)) });
    for (const v of [at(1, { getFailureClass: null }), at(1, { getFailureClass: "Timeout 10000ms exceeded" }), at(1, { getFailureClass: "DNS" }), at(0, { getFailureClass: "TIMEOUT" }),
      at(1, { bodyBytes: 10 }), at(1, { errorText: "x" }), { ...good, linksSelected: 2 }, { ...good, linksSelected: null }]) {
      expect(validateIdentityDiscoveryDiagnostics(v), JSON.stringify(v).slice(0, 100)).toBe(false);
    }
  });
});

describe("D1/D4 discovery fetch time budget and v6 diagnostics", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const landing = html(`<a href="/profile/edit">Edit profile</a><a href="/settings">Settings</a><a href="/account">Account</a>`);

  it("exports the exact budget constants and v6 schema", () => {
    expect(IDENTITY_DISCOVERY_GET_MAX_MS).toEqual({ LANDING: 15_000, LINK: 25_000 });
    expect(Object.isFrozen(IDENTITY_DISCOVERY_GET_MAX_MS)).toBe(true);
    expect(IDENTITY_DISCOVERY_GET_MIN_MS).toBe(3_000);
    expect(IDENTITY_DISCOVERY_RESULT_RESERVE_MS).toBe(8_000);
    expect(IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS).toBe(120_000);
    expect(IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA).toBe("identity-discovery-admission-diagnostics/v7");
  });

  it("a link GET that needs 12–20 s succeeds under the 25 s LINK cap (with 15 s LANDING cap)", async () => {
    const fixedNow = 1_700_000_000_000;
    let now = fixedNow;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const page = fakePage({
      [`${ORIGIN}/home`]: { body: landing, onGoto: () => { now += 2_000; } },
      [`${ORIGIN}/profile/edit`]: { body: html("<p>none</p>"), onGoto: () => { now += 1_000; } },
      [`${ORIGIN}/settings`]: { body: settings, onGoto: () => { now += 18_000; } },
      [`${ORIGIN}/account`]: { body: html("<p>none</p>"), onGoto: () => { now += 1_000; } },
    }, `${ORIGIN}/home`);
    const realGoto = page.goto.getMockImplementation()!;
    page.goto.mockImplementation((async (url: string, options: { waitUntil: string; timeout: number }) => {
      if (url === `${ORIGIN}/settings` && options.timeout < 18_000) {
        throw Object.assign(new Error(`Timeout ${options.timeout}ms exceeded`), { name: "TimeoutError" });
      }
      return (realGoto as any)(url, options);
    }) as never);
    const seen: IdentityDiscoveryDiagnostics[] = [];
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: fixedNow + 60_000, challenge: async () => false, diagnostics: (d) => { seen.push(d); } });
    expect(r.outcome).toBe("CANDIDATES");
    expect(r.pages[2]).toMatchObject({ role: "LINK", path: "/settings", eligibleField: "email" });
    expect(page.goto.mock.calls.map((c: any[]) => [c[0], c[1].timeout])).toEqual([
      [`${ORIGIN}/home`, 15_000],
      [`${ORIGIN}/profile/edit`, 25_000],
      [`${ORIGIN}/settings`, 25_000],
      [`${ORIGIN}/account`, 25_000],
    ]);
    expect(seen[0]).toMatchObject({
      schema: "identity-discovery-admission-diagnostics/v7",
      remainingMsAtStart: 60_000,
      linksSelected: 3,
      outcome: "CANDIDATES",
    });
    expect(seen[0]!.pages.map((p) => [p.role, p.result, p.timeoutMs, p.elapsedMs, p.responseCommitted])).toEqual([
      ["LANDING", "ADMITTED", 15_000, 2_000, true],
      ["LINK", "ADMITTED", 25_000, 1_000, true],
      ["LINK", "ADMITTED", 25_000, 18_000, true],
      ["LINK", "ADMITTED", 25_000, 1_000, true],
    ]);
    expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
  });

  it("caps timeoutMs at the remaining budget and refuses to start a GET with < 3 s left (without challenge check)", async () => {
    const fixedNow = 1_700_000_000_000;
    let now = fixedNow;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // Single-page checks: cap is Math.min(MAX, Math.trunc(remaining)), and < 3_000 ms is NOT_REQUESTED_DEADLINE.
    const pLanding = fakePage({ [`${ORIGIN}/home`]: { body: html("<p>x</p>") } }, `${ORIGIN}/home`);
    const rLanding = await observeIdentityDiscoveryPage(pLanding, `${ORIGIN}/home`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: fixedNow + 9_876.9, role: "LANDING" });
    expect(pLanding.goto).toHaveBeenCalledWith(`${ORIGIN}/home`, { waitUntil: "domcontentloaded", timeout: 9_876 });
    expect(rLanding.admission).toMatchObject({ role: "LANDING", result: "ADMITTED", timeoutMs: 9_876, responseCommitted: true, proofFieldDiagnostics: [] });

    const pLink = fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`);
    const rLink = await observeIdentityDiscoveryPage(pLink, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: fixedNow + 3_000, role: "LINK" });
    expect(pLink.goto).toHaveBeenCalledWith(`${ORIGIN}/settings`, { waitUntil: "domcontentloaded", timeout: 3_000 });
    expect(rLink.admission).toMatchObject({ role: "LINK", result: "ADMITTED", timeoutMs: 3_000, responseCommitted: true });

    const pUnstarted = fakePage({ [`${ORIGIN}/settings`]: { body: settings } }, `${ORIGIN}/home`);
    const rUnstarted = await observeIdentityDiscoveryPage(pUnstarted, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: fixedNow + 2_999, role: "LINK" });
    expect(pUnstarted.goto).not.toHaveBeenCalled();
    expect(rUnstarted.admission).toEqual({
      role: "LINK", result: "NOT_REQUESTED_DEADLINE", contentTypeAccepted: null, contentTypeClass: null,
      charsetAccepted: null, charsetClass: null, bodyBytes: null, bodyWithinCap: null, beforeDeadlineAtBody: null,
      utf8Valid: null, utf8Scope: null, anchorsOnlyHarvest: false, getFailureClass: null,
      timeoutMs: null, elapsedMs: 0, responseCommitted: false, proofFieldDiagnostics: null,
    });

    // Whole discovery where link 1 leaves 2_500 ms (< 3_000 ms, still before deadline): link 2 gets NOT_REQUESTED_DEADLINE, no goto, no challenge check.
    now = fixedNow;
    const challenge = vi.fn(async () => false);
    const page = fakePage({
      [`${ORIGIN}/home`]: { body: landing, onGoto: () => { now = fixedNow + 2_000; } },
      [`${ORIGIN}/profile/edit`]: { body: html("<p>none</p>"), onGoto: () => { now = fixedNow + 7_500; } },
      [`${ORIGIN}/settings`]: { body: settings },
      [`${ORIGIN}/account`]: { body: html("<p>none</p>") },
    }, `${ORIGIN}/home`);
    const seen: IdentityDiscoveryDiagnostics[] = [];
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: fixedNow + 10_000, challenge, diagnostics: (d) => { seen.push(d); } });
    expect(page.goto.mock.calls.map((c: any[]) => [c[0], c[1].timeout])).toEqual([
      [`${ORIGIN}/home`, 10_000],
      [`${ORIGIN}/profile/edit`, 8_000],
    ]);
    // Challenge ran only for LANDING and link 1 (which loaded pages), NOT for link 2 or link 3 (NOT_REQUESTED_DEADLINE).
    expect(challenge).toHaveBeenCalledTimes(2);
    expect(r.outcome).toBe("NONE");
    expect(seen[0]!.pages.map((p) => [p.role, p.result, p.timeoutMs, p.responseCommitted])).toEqual([
      ["LANDING", "ADMITTED", 10_000, true],
      ["LINK", "ADMITTED", 8_000, true],
      ["LINK", "NOT_REQUESTED_DEADLINE", null, false],
      ["LINK", "NOT_REQUESTED_DEADLINE", null, false],
    ]);
    expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
  });

  it("records responseCommitted true when the main-frame navigation response arrived before timeout, false when not, detaches the listener, and still fetches link 2", async () => {
    const fixedNow = 1_700_000_000_000;
    let now = fixedNow;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const mainFrame = {};
    const emitter = new EventEmitter();
    let current = `${ORIGIN}/home`;
    const page = Object.assign(emitter, {
      url: () => current,
      mainFrame: () => mainFrame,
      goto: vi.fn(async (url: string, options: { timeout: number }) => {
        if (url === `${ORIGIN}/profile/edit`) {
          // Main-frame navigation response arrives, then DCL times out at 25 s.
          emitter.emit("response", { request: () => ({ isNavigationRequest: () => true }), frame: () => mainFrame });
          now += options.timeout;
          throw Object.assign(new Error(`page.goto: Timeout ${options.timeout}ms exceeded`), { name: "TimeoutError" });
        }
        if (url === `${ORIGIN}/account`) {
          // Only a subresource response and a subframe navigation response arrive before timeout -> responseCommitted stays false.
          emitter.emit("response", { request: () => ({ isNavigationRequest: () => false }), frame: () => mainFrame });
          emitter.emit("response", { request: () => ({ isNavigationRequest: () => true }), frame: () => ({}) });
          now += options.timeout;
          throw Object.assign(new Error(`page.goto: Timeout ${options.timeout}ms exceeded`), { name: "TimeoutError" });
        }
        current = url;
        now += 500;
        const body = Buffer.from(url === `${ORIGIN}/home` ? landing : settings);
        return {
          url: () => url, status: () => 200, fromServiceWorker: () => false,
          request: () => ({ url: () => url, redirectedFrom: () => null }),
          allHeaders: async () => ({ "content-type": "text/html; charset=utf-8" }),
          body: async () => body,
        };
      }),
    });
    const seen: IdentityDiscoveryDiagnostics[] = [];
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: fixedNow + 90_000, challenge: async () => false, diagnostics: (d) => { seen.push(d); } });
    expect(emitter.listenerCount("response")).toBe(0);
    expect(r.outcome).toBe("CANDIDATES");
    expect(r.pages.map((p) => [p.role, p.path, p.eligibleField])).toEqual([
      ["LANDING", "/home", null],
      ["LINK", null, null],
      ["LINK", "/settings", "email"],
      ["LINK", null, null],
    ]);
    expect(seen[0]!.pages.map((p) => [p.role, p.result, p.getFailureClass, p.timeoutMs, p.elapsedMs, p.responseCommitted])).toEqual([
      ["LANDING", "ADMITTED", null, 15_000, 500, true],
      ["LINK", "NAVIGATION_FAILED", "TIMEOUT", 25_000, 25_000, true],
      ["LINK", "ADMITTED", null, 25_000, 500, true],
      ["LINK", "NAVIGATION_FAILED", "TIMEOUT", 25_000, 25_000, false],
    ]);
    expect(validateIdentityDiscoveryDiagnostics(seen[0])).toBe(true);
  });

  it("detaches via removeListener when page.off is absent, and swallows hostile response listener errors", async () => {
    const removeListener = vi.fn();
    let attachedHandler: ((res: any) => void) | undefined;
    const page = {
      url: () => `${ORIGIN}/settings`,
      on: vi.fn((_event: string, fn: (res: any) => void) => { attachedHandler = fn; }),
      removeListener,
      goto: vi.fn(async () => {
        attachedHandler?.({ request: () => { throw new Error("hostile request"); } });
        throw Object.assign(new Error("Timeout 25000ms exceeded"), { name: "TimeoutError" });
      }),
    };
    const r = await observeIdentityDiscoveryPage(page, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: Date.now() + 30_000, role: "LINK" });
    expect(removeListener).toHaveBeenCalledWith("response", attachedHandler);
    expect(r.admission).toMatchObject({ result: "NAVIGATION_FAILED", getFailureClass: "TIMEOUT", responseCommitted: false });
  });

  it("emits proofFieldDiagnostics on ADMITTED pages for subject-matching accepted field names and validates all v6 invariants", async () => {
    const landingWithGeneral = html(`<a href="/setting/general-setting">General</a>`);
    // Case 1: /setting/general-setting has email matching subject AND a second empty <input name="email" value=""> (or hidden input)
    const generalDuplicate = html(`<form><input name="username" value="${LOGIN}"><input type="email" name="email" value="${SUBJECT}"><input name="email" value=""></form>`);
    const seen1: IdentityDiscoveryDiagnostics[] = [];
    const r1 = await observeIdentityDiscovery(
      fakePage({ [`${ORIGIN}/home`]: { body: landingWithGeneral }, [`${ORIGIN}/setting/general-setting`]: { body: generalDuplicate } }, `${ORIGIN}/home`),
      SCOPE,
      { entryPath: "/welcome", deadline: deadline(), challenge: async () => false, diagnostics: (d) => { seen1.push(d); } },
    );
    expect(r1.outcome).toBe("CANDIDATES");
    expect(r1.pages[1]!.eligibleField).toBe("email");
    expect(r1.pages[1]!.fields).toEqual([
      { fieldName: "username", fieldNameAccepted: true, matchesProofSubject: false, matchesLoginIdentifier: true, inPasswordForm: false, proofObserverAccepts: false },
      { fieldName: "email", fieldNameAccepted: true, matchesProofSubject: true, matchesLoginIdentifier: false, inPasswordForm: false, proofObserverAccepts: true },
    ]);
    expect(seen1[0]!.schema).toBe("identity-discovery-admission-diagnostics/v7");
    expect(seen1[0]!.pages[0]!.proofFieldDiagnostics).toEqual([]);
    expect(seen1[0]!.pages[1]!.proofFieldDiagnostics).toEqual([{
      accepted: true,
      elementCount: 2,
      matchingLiveInputCount: 1,
      inertElementCount: 0,
      nonInputCount: 0,
      unsupportedTypeCount: 0,
      attributeCountInvalidCount: 0,
      duplicateNameAttribute: false,
      commentInDivergentContainer: false,
      plaintextOrFrameset: false,
      bangCommentEnd: false,
      rawNameHitCount: 2,
      rawNameOutsideField: false,
      scriptDoubleEscape: false,
      fieldInBrowserRawText: false,
      otherNamedValueCount: 0,
      otherNamedSubjectValueCount: 0,
      rawNameHitsOutsideElements: 0,
      rawNameHitsInBrowserRawText: 0,
    }]);
    expect(validateIdentityDiscoveryDiagnostics(seen1[0])).toBe(true);
    expect(validateIdentityDiscoveryObservation(r1.outcome, r1.pages)).toBe(true);

    // Case 2: /setting/general-setting has email matching subject rejected by <noscript> comment or extra raw name="email" hit
    const generalNoscriptComment = html(`<noscript><!-- comment --></noscript><form><input type="email" name="email" value="${SUBJECT}"></form>`);
    const seen2: IdentityDiscoveryDiagnostics[] = [];
    await observeIdentityDiscovery(
      fakePage({ [`${ORIGIN}/home`]: { body: landingWithGeneral }, [`${ORIGIN}/setting/general-setting`]: { body: generalNoscriptComment } }, `${ORIGIN}/home`),
      SCOPE,
      { entryPath: "/welcome", deadline: deadline(), challenge: async () => false, diagnostics: (d) => { seen2.push(d); } },
    );
    expect(seen2[0]!.pages[1]!.proofFieldDiagnostics).toEqual([{
      accepted: false,
      elementCount: 1,
      matchingLiveInputCount: 1,
      inertElementCount: 0,
      nonInputCount: 0,
      unsupportedTypeCount: 0,
      attributeCountInvalidCount: 0,
      duplicateNameAttribute: false,
      commentInDivergentContainer: true,
      plaintextOrFrameset: false,
      bangCommentEnd: false,
      rawNameHitCount: 1,
      rawNameOutsideField: false,
      scriptDoubleEscape: false,
      fieldInBrowserRawText: false,
      otherNamedValueCount: 0,
      otherNamedSubjectValueCount: 0,
      rawNameHitsOutsideElements: 0,
      rawNameHitsInBrowserRawText: 0,
    }]);
    expect(validateIdentityDiscoveryDiagnostics(seen2[0])).toBe(true);

    // Validator rejections for proofFieldDiagnostics invariants
    const base = JSON.parse(JSON.stringify(seen2[0]!));
    const acceptedFd = {
      accepted: true, elementCount: 1, matchingLiveInputCount: 1, inertElementCount: 0, nonInputCount: 0,
      unsupportedTypeCount: 0, attributeCountInvalidCount: 0, duplicateNameAttribute: false, commentInDivergentContainer: false,
      plaintextOrFrameset: false, bangCommentEnd: false, rawNameHitCount: 1, rawNameOutsideField: false,
      scriptDoubleEscape: false, fieldInBrowserRawText: false,
      otherNamedValueCount: 0, otherNamedSubjectValueCount: 0, rawNameHitsOutsideElements: 0, rawNameHitsInBrowserRawText: 0,
    };
    const withFd = (fd: unknown) => ({ ...base, pages: [base.pages[0], { ...base.pages[1], proofFieldDiagnostics: [fd] }] });
    expect(validateIdentityDiscoveryDiagnostics(withFd(acceptedFd))).toBe(true);
    expect(validateIdentityDiscoveryDiagnostics(withFd({
      ...acceptedFd, elementCount: 2, rawNameHitCount: 2, attributeCountInvalidCount: 1, accepted: true,
    }))).toBe(true);
    expect(validateIdentityDiscoveryDiagnostics(withFd({ ...acceptedFd, otherNamedValueCount: 64, otherNamedSubjectValueCount: 64, rawNameHitsOutsideElements: 64, rawNameHitsInBrowserRawText: 64 }))).toBe(false);
    const { otherNamedValueCount: _omitNamed, ...missingNamed } = acceptedFd;
    const badVariants = [
      { ...base, pages: [{ ...base.pages[0], proofFieldDiagnostics: null }, base.pages[1]] },
      { ...base, pages: [base.pages[0], { ...base.pages[1], proofFieldDiagnostics: Array.from({ length: 9 }, () => acceptedFd) }] },
      withFd({ ...acceptedFd, fieldName: "email" }),
      withFd(missingNamed),
      withFd({ ...acceptedFd, accepted: false }),
      withFd({ ...acceptedFd, matchingLiveInputCount: 0 }),
      withFd({ ...acceptedFd, elementCount: 0, matchingLiveInputCount: 0, accepted: false }),
      withFd({ ...acceptedFd, elementCount: 65, accepted: false, rawNameOutsideField: null, fieldInBrowserRawText: null }),
      withFd({ ...acceptedFd, nonInputCount: 2, accepted: false }),
      withFd({ ...acceptedFd, elementCount: 2, accepted: false, rawNameOutsideField: false, fieldInBrowserRawText: false }),
      withFd({ ...acceptedFd, elementCount: 1, accepted: false, rawNameHitCount: 2, rawNameOutsideField: false }),
      withFd({ ...acceptedFd, elementCount: 1, accepted: false, rawNameOutsideField: null, fieldInBrowserRawText: null }),
      withFd({ ...acceptedFd, otherNamedValueCount: -1 }),
      withFd({ ...acceptedFd, otherNamedSubjectValueCount: 65 }),
      withFd({ ...acceptedFd, rawNameHitsOutsideElements: 1.5 }),
      withFd({ ...acceptedFd, rawNameHitsInBrowserRawText: "1" }),
      withFd({ ...acceptedFd, rawNameHitsOutsideElements: 0, rawNameHitsInBrowserRawText: 1 }),
    ];
    for (const bad of badVariants) {
      expect(validateIdentityDiscoveryDiagnostics(bad), JSON.stringify(bad).slice(0, 120)).toBe(false);
    }
  });
});

describe("Root2374 F1/F2 targeted controls", () => {
  it("F2: a bare (form-less) password widget makes the page a credential surface: nothing on it is eligible", () => {
    for (const widget of [`<input type="password" name="pw">`, `<input name="user_password">`]) {
      const r = analyzeIdentityDiscoveryHtml(html(`<div class="login-widget"><input name="email" value="${SUBJECT}">${widget}</div>`), IDENTITY);
      expect(r.credentialWidgetPresent).toBe(true);
      expect(r.eligibleField).toBeNull();
    }
    // the same subject field in its own form, with the bare widget elsewhere on the page, is also refused (page-level)
    const split = analyzeIdentityDiscoveryHtml(html(`<form><input name="email" value="${SUBJECT}"></form><input type="password" name="pw">`), IDENTITY);
    expect(split).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
    expect(analyzeIdentityDiscoveryHtml(settings, IDENTITY)).toMatchObject({ credentialWidgetPresent: false, eligibleField: "email" });
  });
  it("F2: a page observation with a bare echoed login widget is never eligible and says why (value-free)", async () => {
    const echo = html(`<input name="email" value="${SUBJECT}"><input type="password" name="password"><button>Log in</button>`);
    const page = fakePage({ [`${ORIGIN}/settings`]: { body: echo } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscoveryPage(page, `${ORIGIN}/settings`, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
    expect(r.page).toMatchObject({ path: "/settings", credentialWidgetPresent: true, eligibleField: null });
  });
  it("F1: a challenge after a LATER linked GET stops at once, with no further GET and no eligible page", async () => {
    const landing = html(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/account">Account</a>`);
    const page = fakePage({ [`${ORIGIN}/home`]: { body: landing }, [`${ORIGIN}/settings`]: { body: settings }, [`${ORIGIN}/profile/edit`]: { body: html("<p>verify</p>") },
      [`${ORIGIN}/account`]: { body: settings } }, `${ORIGIN}/home`);
    const challenge = vi.fn(async (p: any) => p.url() === `${ORIGIN}/profile/edit`);
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge });
    expect(r.outcome).toBe("CHALLENGE_STOP");
    expect(page.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    expect(challenge).toHaveBeenCalledTimes(3);
    expect(r.pages.every((p) => p.eligibleField === null)).toBe(true);
    expect(r.pages[1]!.fields[0]).toMatchObject({ matchesProofSubject: true, proofObserverAccepts: true });
    expect(validateIdentityDiscoveryObservation(r.outcome, r.pages)).toBe(true);
  });
  it("F1: a challenge on the landing GET stops before any link; a missing challenge check is refused", async () => {
    const page = fakePage({ [`${ORIGIN}/home`]: { body: html(`<a href="/settings">Settings</a>`) } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline(), challenge: async () => true });
    expect(r).toMatchObject({ outcome: "CHALLENGE_STOP" });
    expect(page.goto).toHaveBeenCalledTimes(1);
    await expect(observeIdentityDiscovery(page, SCOPE, { entryPath: "/welcome", deadline: deadline() } as any)).rejects.toThrow("ACCOUNT_IDENTITY_DISCOVERY_CHALLENGE_CHECK_REQUIRED");
  });
});

describe("Root2374 r2 F2 form association and password hints", () => {
  const field = (body: string) => analyzeIdentityDiscoveryHtml(html(body), IDENTITY);
  it.each([
    ["a form attribute pointing at a login form", `<form id="login"><input type="password" name="pw"></form><input type="email" name="email" value="${SUBJECT}" form="login">`],
    ["a forward form-attribute reference", `<input type="email" name="email" value="${SUBJECT}" form="login"><form id="login"><input type="password" name="pw"></form>`],
    ["a password input attached to the subject form by attribute", `<form id="s"><input name="email" value="${SUBJECT}"></form><input type="password" name="pw" form="s">`],
  ])("refuses %s", (_label, body) => {
    const r = field(body);
    expect(r.eligibleField).toBeNull();
    expect(r.fields.find((f) => f.matchesProofSubject)).toMatchObject({ inPasswordForm: true });
  });
  it.each([
    ["a password input whose form attribute names no form", `<input name="email" value="${SUBJECT}"><input type="password" name="pw" form="missing">`],
    ["a current-password autocomplete hint", `<div><input name="email" value="${SUBJECT}"><input name="pass" autocomplete="current-password"></div>`],
    ["a new-password autocomplete hint", `<div><input name="email" value="${SUBJECT}"><input name="secret" autocomplete="new-password"></div>`],
  ])("treats %s as an unowned credential widget", (_label, body) => {
    expect(field(body)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  it("keeps an ordinary settings form eligible, also when another form carries the password by attribute", () => {
    expect(field(`<form id="a"><input name="email" value="${SUBJECT}"></form><form id="b"></form><input type="password" name="pw" form="b">`))
      .toMatchObject({ credentialWidgetPresent: false, eligibleField: "email" });
  });
});

describe("Root2374 r2 review: browser form-pointer and id-lookup edges", () => {
  const field = (body: string) => analyzeIdentityDiscoveryHtml(html(body), IDENTITY);
  it.each([
    ["a nested form whose first end tag closes the outer form", `<form id="a"><form id="b"></form><input type="password" name="pw"></form><input name="email" value="${SUBJECT}">`],
    ["a nested form inside the subject form", `<form id="a"><input name="email" value="${SUBJECT}"><form id="b"><input type="password" name="pw"></form></form>`],
    ["a password form implicitly closed by its parent, with the subject input after it", `<div><form id="a"><input type="password" name="pw"></div><input name="email" value="${SUBJECT}"></form>`],
    ["a form attribute whose id belongs first to a non-form element", `<div id="login"></div><form id="login"></form><input type="password" name="pw" form="login"><input name="email" value="${SUBJECT}">`],
  ])("refuses %s (ambiguous or unowned credential widget)", (_label, body) => {
    expect(field(body)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  it("a </form> inside a template does not close the outer password form", () => {
    const r = field(`<form id="a"><input type="password" name="pw"><template><form></form></template><input name="email" value="${SUBJECT}"></form>`);
    expect(r.eligibleField).toBeNull();
    expect(r.fields.find((f) => f.matchesProofSubject)).toMatchObject({ inPasswordForm: true });
  });
  it("keeps an unclosed settings form with no password-like input eligible (an implied close alone is not a credential widget)", () => {
    expect(field(`<form id="s"><input name="email" value="${SUBJECT}">`)).toMatchObject({ credentialWidgetPresent: false, eligibleField: "email" });
  });
});

describe("Root2386 F2: a form attribute whose first id match may be an inert-container node", () => {
  const field = (body: string) => analyzeIdentityDiscoveryHtml(html(body), IDENTITY);
  it("refuses the exact row: an SVG node holds the id first, so the password input has no form owner", () => {
    expect(field(`<svg><g id="credential-owner"></g></svg><form id="credential-owner"></form><input type="password" form="credential-owner">`
      + `<form id="profile"><input name="email" value="${SUBJECT}"></form>`)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  const owned = `<form id="credential-owner"></form><input type="password" form="credential-owner"><form id="profile"><input name="email" value="${SUBJECT}"></form>`;
  it("refuses a CDATA section in HTML content that hides the first-id element from the parser", () => {
    expect(field(`<![CDATA[ > <div id="credential-owner"></div> ]]>${owned}`)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  it("refuses a CDATA section that hides the password input itself (a bare password widget the parser never saw)", () => {
    expect(field(`<![CDATA[><input type="password">]]><input name="email" value="${SUBJECT}">`)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  it.each([["<!-->"], ["<!--->"]])("already refuses an abrupt empty comment %s (the parser closes it like the browser; the first-id rule applies)", (open) => {
    expect(field(`${open}<div id="credential-owner"></div>-->${owned}`)).toMatchObject({ credentialWidgetPresent: true, eligibleField: null });
  });
  it("keeps a page eligible whose only CDATA marker is inside a script (raw text, no comment)", () => {
    expect(field(`<script>//<![CDATA[\nvar x = 1;\n//]]></script><form id="login"><input type="password" name="pw"></form><form id="profile"><input name="email" value="${SUBJECT}"></form>`))
      .toMatchObject({ credentialWidgetPresent: false, eligibleField: "email" });
  });
  it("keeps the profile field eligible when the SVG id is not referenced by any form attribute", () => {
    expect(field(`<svg><g id="icon"></g></svg><form id="login"><input type="password" name="pw"></form><form id="profile"><input name="email" value="${SUBJECT}"></form>`))
      .toMatchObject({ credentialWidgetPresent: false, eligibleField: "email" });
  });
});

describe("Root2376 path privacy (fixed lexical predicate)", () => {
  it.each(["/users/12345", "/u/3F2504E0-4F89-41D3-9A0C-0305E82C3301/settings", "/x/0123456789abcdef", "/p/abcdefghijkl1234567890ab", "/p/abc_def-123_456_789_xyz0",
    "/a/%31%32%33"])("suppresses %s", (path) => { expect(pathLooksLikeIdentifier(path)).toBe(true); });
  it.each(["/settings", "/setting/general", "/v2/settings", "/abcdefabcdef", "/abcdefghijklmnopqrstuvwxyz", "/profile/edit", "/account-settings-general-page"])(
    "keeps %s", (path) => { expect(pathLooksLikeIdentifier(path)).toBe(false); });
  it("an identifier-like path is reported only by its flag: path null, never eligible, even with a perfect subject field", async () => {
    const url = `${ORIGIN}/users/12345`;
    const page = fakePage({ [url]: { body: settings } }, `${ORIGIN}/home`);
    const r = await observeIdentityDiscoveryPage(page, url, { origin: ORIGIN, identity: IDENTITY, entryPath: "/welcome", deadline: deadline(), role: "LINK" });
    expect(r.page).toMatchObject({ path: null, pathLooksLikeIdentifier: true, pathAcceptedByAuthority: true, eligibleField: null });
    expect(JSON.stringify(r.page)).not.toContain("12345");
  });
  it("the closed shape refuses an emitted identifier-like path, flagged or forged", () => {
    const good = { role: "LANDING", path: "/settings", status: 200, htmlUtf8: true, redirected: false, queryPresent: false, hashPresent: false, pathAcceptedByAuthority: true,
      pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, eligibleField: null, fields: [] };
    expect(validateIdentityDiscoveryObservation("NONE", [good])).toBe(true);
    expect(validateIdentityDiscoveryObservation("NONE", [{ ...good, pathLooksLikeIdentifier: true }])).toBe(false);
    expect(validateIdentityDiscoveryObservation("NONE", [{ ...good, path: "/users/12345" }])).toBe(false);
    expect(validateIdentityDiscoveryObservation("NONE", [{ ...good, path: null, pathLooksLikeIdentifier: true }])).toBe(true);
  });
});

describe("closed fact shape for the API", () => {
  const good = { role: "LANDING", path: "/settings", status: 200, htmlUtf8: true, redirected: false, queryPresent: false, hashPresent: false, pathAcceptedByAuthority: true,
    pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, eligibleField: "email",
    fields: [{ fieldName: "email", fieldNameAccepted: true, matchesProofSubject: true, matchesLoginIdentifier: false, inPasswordForm: false, proofObserverAccepts: true }] };
  it.each([
    ["extra key", { ...good, value: "x" }], ["query with a path", { ...good, queryPresent: true }], ["dotted path", { ...good, path: "/a.php" }],
    ["eligible without a subject field", { ...good, fields: [] }], ["eligible in a password form", { ...good, fields: [{ ...good.fields[0], inPasswordForm: true }] }],
    ["eligible with an unowned credential widget", { ...good, credentialWidgetPresent: true }], ["eligible non-200", { ...good, status: 302 }], ["non-matching field", { ...good, eligibleField: null, fields: [{ ...good.fields[0], matchesProofSubject: false, proofObserverAccepts: false }] }],
  ])("refuses %s", (_label, page) => {
    expect(validateIdentityDiscoveryObservation("CANDIDATES", [page])).toBe(false);
  });
  it("binds the outcome to the pages and bounds counts", () => {
    expect(validateIdentityDiscoveryObservation("CANDIDATES", [good])).toBe(true);
    expect(validateIdentityDiscoveryObservation("NONE", [good])).toBe(false);
    expect(validateIdentityDiscoveryObservation("CANDIDATES", [good, { ...good, role: "LINK" }, { ...good, role: "LINK" }, { ...good, role: "LINK" }, { ...good, role: "LINK" }])).toBe(false);
    expect(validateIdentityDiscoveryObservation("PROVEN", [])).toBe(false);
  });
});

describe("purpose-separated references", () => {
  it("a discovery scope can never produce an account-proof reference, and the JSON reference bytes are unchanged", () => {
    expect(() => accountLoginProofReference(SCOPE, "m-1")).toThrow("ACCOUNT_IDENTITY_DISCOVERY_IS_NOT_PROOF");
    const json = { origin: ORIGIN, path: "/authenticated-subject", subject: SUBJECT, expiresAt: "x", binding: "b" };
    expect(accountLoginProofReference(json, "m-1")).toBe(`account-proof:${createHash("sha256").update(JSON.stringify(["authenticated-subject-json/v1", "b", "m-1"])).digest("hex")}`);
    expect(identityDiscoveryReference(SCOPE, "m-1")).toBe(`account-identity-discovery:${createHash("sha256").update(JSON.stringify([ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, SCOPE.binding, "m-1"])).digest("hex")}`);
    expect(() => identityDiscoveryReference(json, "m-1")).toThrow("ACCOUNT_IDENTITY_DISCOVERY_REFERENCE_INVALID");
  });
  it("the unchanged observer refuses to run its baseline/proof with a discovery scope", async () => {
    const page = fakePage({}, `${ORIGIN}/home`);
    await expect(observeAccountProofResource(page, SCOPE, false, deadline())).resolves.toBe(false);
    expect(page.goto).not.toHaveBeenCalled();
  });
});
