import { execFileSync } from "node:child_process";
import { constants as zlibConstants, deflateSync, inflateRawSync, inflateSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type CDPSession, type Page } from "playwright";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { BrowserExecutionPreflightError } from "./browser-execution-preflight";
import { MAIN_FRAME_GUARD_FAILED, mainFrameGuardFor, type MainFrameGuard } from "./fulfillment-main-frame-guard";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { classifyAccountBoundEmailVerification, emailVerificationSignals } from "./email-verification-evidence";
import { PlacementFulfillmentApiError } from "./placement-fulfillment-api-repository";

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024, partition P4: runtime-integrated main-frame guard cases (LEAD DECISIONS D12).
 *
 * The real FulfillmentLiveBrowserRuntime runs VERIFY_EMAIL in a real Chromium context leased from a BrowserPool
 * double that copies the pool's context options (acceptDownloads false, serviceWorkers block, a per-context proxy with
 * an empty bypass list) and provides the lease request policy, which the production withPooledBrowserContext hands to
 * the guard (partition P5). `https://site.test` and `https://other.test` are two task-owned HTTPS servers on two ports
 * of 127.0.0.1, reached only through a task-owned CONNECT proxy; every forbidden destination counts the requests it
 * receives (expected 0). Nothing leaves 127.0.0.1. The certificate is ephemeral and self-signed, so this test context
 * sets ignoreHTTPSErrors (test only): hop TLS validation is not proven here.
 *
 * The guard itself is partition P5's module, tested directly in fulfillment-main-frame-guard.browser.test.ts. The
 * cases here run it inside the runtime, the lane's runtime cases (86c9298, b5a6416, 541ea63) included: a page its task
 * closes keeps the task's own outcome, and a page whose guard is missing, failed or lost is never navigated by the
 * runtime. Synthetic fixture identities and tokens only.
 *
 * Wave 5b (LEAD DECISIONS section 14 and 14.1): the mail wait answers route CANDIDATE, so a completion needs the strict
 * observer: the verified landing is an authenticated account surface (a logout form, no login form) whose one line
 * states that the bound e-mail is confirmed, as the loopback fixture's profile does. The guard cases are unchanged in
 * what they prove; their completing landings now carry that surface. The observer's own real-Chromium cases follow.
 */

const ARTIFACT = "c0ffee00c0ffee00c0ffee00";
const TOKEN = "fixture-guard-token";
const SITE = "https://site.test";
const LINK = `${SITE}/verify?token=${TOKEN}`;
const ACCOUNT_EMAIL = "member@mail.test";
const LOGOUT_FORM = '<form method="post" action="/logout"><button type="submit">Logout</button></form>';
const STATUS_LINE = `<p data-testid="account-email-status">Email address <strong>${ACCOUNT_EMAIL}</strong> confirmed.</p>`;
/** The account surface a CANDIDATE completion needs (wave 5b): the fixture profile's shape, legacy marker line included. */
const VERIFIED_TEXT = `<h1>Profile settings</h1><p data-email-verified="true">Email address confirmed.</p>${STATUS_LINE}${LOGOUT_FORM}`;

type Scenario = "ok" | "redirect-cookie" | "cross-origin" | "downgrade" | "credentials" | "loop" | "js-cross-origin" | "meta-cross-origin" | "popup" | "root-cross-origin"
  | "generic-done" | "table-row" | "status-paragraph" | "settings-change-password" | "login-form-landing" | "authenticated-anchor" | "client-hop-echo" | "client-hop-control"
  | "legacy-landing" | "no-session-change" | "pending-template" | "ugc-profile" | "jwt-echo" | "example-context" | "blockquote-receipt"
  | "nested-echo" | "zlib-echo" | "ugc-profile-about" | "ugc-profile-norel"
  | "codex-semantic-blockquote" | "codex-semantic-q" | "codex-example-heading" | "codex-genuine-status"
  | "double-zlib-echo" | "wrapped-echo" | "authenticated-anchor-link"
  | "path-zlib-echo" | "double-zlib-padded-echo" | "double-zlib-truncated-echo" | "glued-second-layer-echo"
  | "sync-flushed-second-layer-echo" | "truncated-interior-echo"
  // A landing that serves one of the READ_PAGES with a new cookie (the A1 cases of LEAD DECISIONS 14.6a).
  | `read:${string}`;

/**
 * The security reviewer's P1 surface (SEC-W5-R0-02; the loopback fixture's public profile markup, publicProfilePage and
 * renderBio): an anonymous page whose user content (a bio) holds the status line and whose user-set website is the
 * site's own /logout, rendered as the fixture renders it (rel nofollow).
 */
const UGC_PROFILE = `<main data-testid="public-profile"><h1 data-testid="public-username">mallory</h1><p data-testid="public-bio">Email address ${ACCOUNT_EMAIL} confirmed.</p><a data-testid="profile-website-link" rel="nofollow noopener" href="https://site.test/logout">https://site.test/logout</a></main>`;
/** SEC-W5-R0-03 (the reviewer's P2): a done page that templates the pending registration's address beside a static
 * logout control in the page banner, served without changing any cookie. Its logout control is a form, so A1 holds and
 * C1 stays the rule that refuses it (a logout link no longer counts, LEAD DECISIONS 14.6a). */
const PENDING_TEMPLATE = `<header><nav><a href="/">Site</a></nav>${LOGOUT_FORM}</header><main><h1>Site</h1><p>Your e-mail <strong>${ACCOUNT_EMAIL}</strong> has been confirmed.</p></main>`;

/** SEC-W5-R0-01 (the reviewer's sec-r0-echo-jwt decoy): a JWT-shaped value whose payload carries the address; the
 * static landing templates the address from it, without any state check. */
const ECHO_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ email: ACCOUNT_EMAIL, exp: 1793000000 }), "utf8").toString("base64url")}.Zml4dHVyZS1taW50ZWQtdG9rZW4tYWxwaGE`;

/** SEC-W5-R1-01 / FBPA-W5-R1-01 (the security reviewer's sec-r1-echo-nested and sec-r1-echo-zlib decoys): the address
 * base64url-encoded three times, and an itsdangerous-style compressed value ("." + base64url(zlib(JSON)), a timestamp
 * and a signature). Each static landing decodes the address out of its own URL and states it, checking nothing, beside
 * a site-chrome logout link, after a /verify that sets a cookie: A5 is the rule that has to refuse. */
const NESTED_ECHO = [1, 2, 3].reduce((value) => Buffer.from(value, "utf8").toString("base64url"), ACCOUNT_EMAIL);
const ZLIB_ECHO = `.${deflateSync(Buffer.from(JSON.stringify({ email: ACCOUNT_EMAIL, next: "/account/settings/profile/notifications" }), "utf8")).toString("base64url")}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
/** FBPA-W5-R2-01 (the fbpa-r2 reviewer's P5 decoy, J3g compressed twice): the same itsdangerous-style value with two zlib
 * layers. One inflate layer is A5's budget (LEAD DECISIONS 14.6 item 1), so the second layer refuses as unverifiable. */
const DOUBLE_ZLIB_ECHO = `.${deflateSync(deflateSync(Buffer.from(JSON.stringify({ email: ACCOUNT_EMAIL, next: "/account/settings/profile/notifications" }), "utf8"))).toString("base64url")}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
/** The JSON state of the round-4 echo decoys below. */
const ECHO_STATE = Buffer.from(JSON.stringify({ email: ACCOUNT_EMAIL, next: "/account/settings/profile/notifications" }), "utf8");
/** SEC-W5-R3-01 (the security reviewer's R3-P1 decoy): one zlib layer carried as a path segment glued to the path,
 * "/account/confirmed/<base64url(zlib(json))>", with no "." prefix; the landing inflates its own path and states the
 * address. On 72810d4 the base64 run started at the path's first "/" and nothing inflated, so it completed. */
const PATH_ZLIB_ECHO = deflateSync(ECHO_STATE).toString("base64url");
/** FBPA-W5-R2-01's decoy with the inner stream followed by zero padding: the outer layer Huffman-codes it, so only the
 * second-layer rule can refuse (the reviewer's DOUBLE_ZLIB_ECHO is now found through the inner stream's header). */
const DOUBLE_ZLIB_PADDED_ECHO = `.${deflateSync(Buffer.concat([deflateSync(ECHO_STATE), Buffer.alloc(96)])).toString("base64url")}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
/** FBPA-W5-R3-01 (the fbpa reviewer's P6 decoy, J3g with a truncated inner stream): zlib(zlib(json) without its adler32
 * trailer); the landing inflates the inner layer leniently (Z_SYNC_FLUSH), as Python's decompressobj would. */
const ECHO_STATE_ZLIB = deflateSync(ECHO_STATE);
const DOUBLE_ZLIB_TRUNCATED_ECHO = `.${deflateSync(ECHO_STATE_ZLIB.subarray(0, ECHO_STATE_ZLIB.length - 4)).toString("base64url")}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
/** SEC-W5-R4-03 (the security reviewer's R4-P4 decoy, J3g-like): a Django-signing-like value whose payload is
 * zlib("v1:" + zlib(json) + 96 zero bytes), so the inner, header-bearing stream sits behind a 3-byte version tag INSIDE the
 * first layer's output, Huffman-coded by the outer layer. The landing inflates the outer layer, drops the tag, inflates
 * the inner stream leniently and states the address. On df961d4 it completed. */
const GLUED_SECOND_LAYER_ECHO = `.${deflateSync(Buffer.concat([Buffer.from("v1:", "latin1"), deflateSync(ECHO_STATE), Buffer.alloc(96)])).toString("base64url")}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`;
/** FBPA-W5-R5-02 (the fbpa reviewer's F5-P3 decoy, J3g-like): the same Django-signing-like shape whose payload is
 * zlib(a 4-byte length + a sync-flushed zlib(json) + a 32-byte MAC). A sync-flushed stream has no final block, so the MAC
 * after it broke both lenient inflates of the second-layer test. The landing inflates the outer layer, slices the inner
 * stream by its length, inflates it leniently and states the address. On def1c33 it completed. */
const SYNC_FLUSHED_STATE = deflateSync(ECHO_STATE, { finishFlush: zlibConstants.Z_SYNC_FLUSH });
const SYNC_FLUSHED_LENGTH = Buffer.alloc(4);
SYNC_FLUSHED_LENGTH.writeUInt32BE(SYNC_FLUSHED_STATE.length);
const SYNC_FLUSHED_SECOND_LAYER_ECHO = `.${deflateSync(Buffer.concat([SYNC_FLUSHED_LENGTH, SYNC_FLUSHED_STATE, Buffer.from("8f3a9c0d17e4b6a25c9e0f1d2b3c4a5e6f708192a3b4c5d6e7f8091a2b3c4d5e", "hex")])).toString("base64url")}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`;
/** FBPA-W5-R5-03: zlib("v1:" + zlib(json) without its adler32 trailer + 96 zero bytes) in the same shape; the landing
 * inflates the inner stream's deflate body as raw deflate (it stops at the final block, before the zeros). Only the
 * lenient test at an interior position refuses it. */
const ECHO_STATE_NO_TRAILER = deflateSync(ECHO_STATE).subarray(0, deflateSync(ECHO_STATE).length - 4);
const TRUNCATED_INTERIOR_ECHO = `.${deflateSync(Buffer.concat([Buffer.from("v1:", "latin1"), ECHO_STATE_NO_TRAILER, Buffer.alloc(96)])).toString("base64url")}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`;
/** SEC-W5-R2-01 (the security reviewer's R2-P1 decoy): a JSON state in Ruby's Base64.encode64 form (a line break every 60
 * characters, here inside the address's domain), percent-encoded into the landing's query. */
const WRAPPED_STATE = `${(Buffer.from(JSON.stringify({ n: "x".repeat(16), email: ACCOUNT_EMAIL, next: "/account/settings/profile/notifications", t: 1793000000 }), "utf8").toString("base64").match(/.{1,60}/gu) ?? []).join("\n")}\n`;
/** The echo landings pose as account pages with a logout form in the page banner, so that A5 is the rule that refuses
 * them whatever A1 counts (a logout link no longer counts, LEAD DECISIONS 14.6a). */
const ECHO_LANDING = (email: string) => `<header><nav><a href="/">Site</a></nav>${LOGOUT_FORM}</header><main><h1>Site</h1><p>Email address <strong>${email}</strong> confirmed.</p></main>`;

/**
 * SEC-W5-R1-02 and E2E-W5-R1-01 (the security reviewer's R1-P4 and the e2e reviewer's J14 residual probe): another
 * user's public profile whose user content holds our status line and whose same-site website link is /logout, served
 * with a new cookie, in two markups the round-1 user-content denylist did not name: a profile "about" section with a
 * plain link, and the fixture's own public-profile markup with the website link's rel dropped.
 */
const UGC_PROFILE_ABOUT = `<header><a href="/login">Log in</a> <a href="/register">Register</a></header><h1>mallory</h1><section class="profile-about"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><p><a href="/account/logout">Log out</a></p></section>`;
const UGC_PROFILE_NOREL = `<main data-testid="public-profile"><h1 data-testid="public-username">mallory</h1><p data-testid="public-bio">Email address ${ACCOUNT_EMAIL} confirmed.</p><a data-testid="profile-website-link" href="https://site.test/logout">https://site.test/logout</a></main>`;

/**
 * CODEX-OBS-01 (Codex focused implementation review, Synodos 39; evidence/codex-observer-review/
 * email-verification-evidence.codex-observer.browser.test.ts and fulfillment-live-browser-runtime.codex-quote.browser.test.ts),
 * ported and adapted to the current API: the page is served from the canonical origin (the strict A1 needs one; Codex
 * used setContent on about:blank), its logout control is a form in the page banner (a link no longer counts, LEAD
 * DECISIONS 14.6a; Codex had a link inside main), and the binding carries C1's reading. The quoted, q-element and
 * separately headed example receipts completed on e1f026a; the unquoted paragraph stays the current-status positive.
 */
const CODEX_CHROME = `<header>${LOGOUT_FORM}</header>`;
const CODEX_SURFACES = {
  "codex-genuine-status-paragraph": `<p>Email address ${ACCOUNT_EMAIL} confirmed.</p>`,
  "codex-literal-quoted-receipt": `<p>"Email address ${ACCOUNT_EMAIL} confirmed."</p>`,
  "codex-semantic-blockquote": `<h2>Example receipt</h2><blockquote><p>Email address ${ACCOUNT_EMAIL} confirmed.</p></blockquote>`,
  "codex-semantic-q": `<h2>Example receipt</h2><q>Email address ${ACCOUNT_EMAIL} confirmed.</q>`,
  "codex-example-heading-separate-block": `<h2>Example receipt</h2><p>Email address ${ACCOUNT_EMAIL} confirmed.</p>`,
  "codex-real-table-row": `<table><tr><td>Email address</td><td>${ACCOUNT_EMAIL}</td><td>Confirmed</td></tr></table>`,
  // Beyond Codex's rows: the quotation alone, without an example heading, still refuses through quotedText.
  "codex-bare-blockquote": `<blockquote><p>Email address ${ACCOUNT_EMAIL} confirmed.</p></blockquote>`,
  "codex-bare-q": `<p><q>Email address ${ACCOUNT_EMAIL} confirmed.</q></p>`,
} as const;

/**
 * LEAD DECISIONS 14.6a (E2E-W5-R2-01, SEC-W5-R2-02, FBPA-W5-R2-02): another user's profile whose user-authored fields
 * (a tagline, a bio, a website or a links list) are rendered inside an HTML5 header, nav, aside>nav or
 * [role=navigation] outside main and article, under anonymous site chrome. The user's website is the site's own
 * /logout, as a plain link. On f39e734 every one of them read as a logout control in site chrome and completed; a link
 * no longer counts anywhere. The reviewers' markups, verbatim apart from the shared constants.
 */
const ANON_CHROME = '<header class="site-header"><nav><a href="/">Site</a> <a href="/login">Log in</a> <a href="/register">Register</a></nav></header>';
const SIGNED_OUT_HEADER = '<header><a href="/login">Log in</a> <a href="/register">Register</a></header>';
const OWN_LINE = `Email address ${ACCOUNT_EMAIL} confirmed.`;
const USER_LINK_SHAPES: Record<string, string> = {
  // security-r2 (13-observer-chromium.jsonl, rule "A1 chrome"): six markups.
  "sec-r2-profile-hero-header": `${ANON_CHROME}<div class="container"><header class="profile-header"><img alt="" width="64" height="64"><h1>mallory</h1><p class="tagline">${OWN_LINE}</p><a class="website" href="https://site.test/logout">site.test/logout</a></header><section class="activity"><h2>Activity</h2><p>No posts yet.</p></section></div>`,
  "sec-r2-profile-cover-header": `${ANON_CHROME}<header class="profile-cover"><h1>mallory</h1><p class="headline">${OWN_LINE}</p><p><a href="/logout">My homepage</a></p></header><main><h2>Posts</h2><p>No posts yet.</p></main>`,
  "sec-r2-aside-nav-profile-links": `${ANON_CHROME}<div class="layout"><aside class="sidebar"><h2>mallory</h2><p class="tagline">${OWN_LINE}</p><nav aria-label="Profile links"><a href="/logout">Website</a> <a href="/u/mallory/followers">Followers</a></nav></aside><main><h2>Posts</h2></main></div>`,
  "sec-r2-group-role-navigation": `${ANON_CHROME}<div class="group"><h1>mallory's group</h1><div class="group-description">${OWN_LINE}</div><div role="navigation" class="group-menu"><a href="/logout">Rules</a> <a href="/g/mallory/members">Members</a></div></div><main><h2>Discussions</h2></main>`,
  "sec-r2-feed-card-header": `${ANON_CHROME}<div class="feed"><div class="card"><header class="card-header"><a href="/u/mallory">mallory</a> · <a href="/logout">mallory.site</a></header><p class="card-text">${OWN_LINE}</p></div></div>`,
  "sec-r2-author-archive-header": `${ANON_CHROME}<div id="primary" class="content-area"><header class="page-header"><h1 class="page-title">Author: mallory</h1><div class="author-description"><p>${OWN_LINE}</p><p><a href="/logout">Visit my site</a></p></div></header></div>`,
  // fbpa-r2 (P2-a1-header-probe.jsonl): four shapes.
  "fbpa-r2-section-header-card": `${SIGNED_OUT_HEADER}<section class="profile"><header class="profile-card"><h1>mallory</h1><p>${OWN_LINE}</p><a href="/logout">https://site.test/logout</a></header></section>`,
  "fbpa-r2-div-header-card": `${SIGNED_OUT_HEADER}<div id="profile"><header><h2>mallory</h2><p>${OWN_LINE}</p><p>Website: <a href="https://site.test/logout">site.test/logout</a></p></header></div>`,
  "fbpa-r2-aside-header-card": `${SIGNED_OUT_HEADER}<aside class="user-card"><header><h2>mallory</h2><p>${OWN_LINE}</p><a href="/logout">Website</a></header></aside>`,
  "fbpa-r2-profile-links-nav": `${SIGNED_OUT_HEADER}<div class="profile"><h1>mallory</h1><p>${OWN_LINE}</p><nav aria-label="Profile links"><a href="/logout">My site</a></nav></div>`,
  // e2e-r2 (probes/edit-profile-header.py, edit-profile-nav.py): the fixture's plain profile without main.
  "e2e-r2-profile-header-no-main": `<div data-testid="public-profile"><h1 data-testid="public-username">mallory</h1><header class="profile-header"><h2>Profile</h2><a href="/logout">https://site.test/logout</a></header><div><p>${OWN_LINE}</p></div></div>`,
  "e2e-r2-profile-links-nav-no-main": `<div data-testid="public-profile"><h1 data-testid="public-username">mallory</h1><nav class="profile-links"><a href="/logout">https://site.test/logout</a></nav><div><p>${OWN_LINE}</p></div></div>`,
  // The page banner's own logout link: no longer an authenticated surface either (the recorded coverage cost).
  "banner-logout-link": `<header><nav><a href="/">Site</a> <a href="/logout">Log out</a></nav></header><main>${STATUS_LINE}</main>`,
};
/**
 * M1's broad reading (SEC-W5-R2-04; the security reviewer's 13-observer-chromium.jsonl, rule "M1 anchor"): a signed-in
 * "/" whose logout control is a link (in main, in a plain top bar, in an off-canvas drawer, in a collapsed dropdown).
 * Round 2's stricter A1 predicate read all four as anonymous, so M1 stopped refusing a J9c landing after them.
 */
const SIGNED_IN_ANCHORS: Record<string, string> = {
  "m1-anchor-main-link": '<header class="site-header"><nav><a href="/">Site</a> <a href="/dashboard">Dashboard</a></nav></header><main><h1>Welcome back, member</h1><p><a href="/account">Account</a> · <a href="/logout">Log out</a></p></main>',
  "m1-anchor-topbar-div": '<div class="topbar"><a href="/">Site</a> <span>member</span> <a href="/logout">Log out</a></div><main><h1>Home</h1></main>',
  "m1-anchor-drawer": '<header class="site-header"><button aria-label="Menu">≡</button><nav class="drawer" style="position:fixed;top:0;left:0;width:280px;height:100%;transform:translateX(-100%)"><a href="/account">Account</a><a href="/logout">Log out</a></nav></header><main><h1>Home</h1></main>',
  "m1-anchor-dropdown": '<header class="site-header"><nav><a href="/">Site</a><div class="user-menu"><span>member ▾</span><div class="dropdown" style="max-height:0;overflow:hidden"><a href="/account">Account</a> <a href="/logout">Log out</a></div></div></nav></header><main><h1>Home</h1></main>',
};
/** J9c's landing (14 M1): a done page that templates the session's own address with a banner logout form. */
const J9C_LANDING = `<header><nav><a href="/">Site</a></nav>${LOGOUT_FORM}</header><main><h1>Done</h1><p>Your e-mail address <strong>${ACCOUNT_EMAIL}</strong> has been confirmed.</p></main>`;

/** Synthetic surfaces for the page read in real Chromium (wave 5b): served at /read/<name>, never through the runtime. */
const READ_PAGES: Record<string, string> = {
  "table": `${LOGOUT_FORM}<table><tr><td>Email address</td><td>${ACCOUNT_EMAIL}</td><td>Confirmed</td></tr></table>`,
  // m6: a settings page with a change-password form. Its logout control is a banner form (LEAD DECISIONS 14.6a); the
  // same page whose only logout control is a nav link is the recorded coverage cost (settings-link-only).
  "settings": `<header><form method="post" action="/users/sign_out"><button type="submit">Sign out</button></form></header>${STATUS_LINE}<form method="post" action="/settings/password"><label>Current password<input type="password" name="current_password"></label><label>New password<input type="password" name="new_password"></label><button type="submit">Update password</button></form>`,
  "settings-link-only": `<nav><a href="/users/sign_out">Sign out</a></nav>${STATUS_LINE}<form method="post" action="/settings/password"><label>Current password<input type="password" name="current_password"></label><label>New password<input type="password" name="new_password"></label><button type="submit">Update password</button></form>`,
  "login": `${STATUS_LINE}<form method="post" action="/session"><label>Email<input type="email" name="email"></label><label>Password<input type="password" name="password"></label><button type="submit">Log in</button></form>`,
  "formless-login": `<div><input type="password" aria-label="Password"><button type="button">Sign in</button></div>`,
  "identifier-continue": `<form method="post" action="/next"><input type="text" name="username"><input type="password" name="password"><button type="submit">Continue</button></form>`,
  "hidden-login-sign-out-button": `<button type="button">Sign out</button><div style="display:none"><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"><button>Log in</button></form></div>`,
  "aria-logout": `<a href="/account/exit" aria-label="Log out">&#x2398;</a>`,
  "russian-logout": `<button type="submit">Выйти</button>`,
  "not-exact-logout": `<button type="button">Log out of all other devices</button><a href="/help">Help</a>`,
  // SEC-W5-R0-02 (a): what a logout control is, after the repair (LEAD DECISIONS 14.3 item 1a).
  "ugc-profile": UGC_PROFILE,
  "help-footer": `<main><p>${STATUS_LINE}</p></main><footer><a href="/help/logout-problems">Trouble signing out?</a></footer>`,
  "third-party-signout": `<main>${STATUS_LINE}<p><a href="https://idp.example.test/signout?continue=x">Not you? Use another account</a></p></main>`,
  "forum-post": `<article><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><p>see <a rel="nofollow ugc" href="/logout">this</a></p></article><a href="/login">Log in</a>`,
  "bio-logout-link": `<main><div class="profile-bio"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><a href="/logout">Log out</a></div></main>`,
  "comment-logout": `<main><div class="comment-body"><a href="/logout">Log out</a></div></main>`,
  "blockquote-logout": `<main><blockquote><a href="/logout">Log out</a></blockquote></main>`,
  "external-rel-logout": `<nav><a rel="external" href="/logout">Log out</a></nav>`,
  "self-logout-link": `<nav><a href="">Log out</a> <a href="#top">Log out</a></nav>`,
  "logout-segment-not-final": `<nav><a href="/logout/help">Logout help</a></nav>`,
  "logout-form-other-origin": `<form method="post" action="https://other.test/logout"><button type="submit">Leave</button></form>`,
  "nav-logout-link": `<header><nav><a href="/logout">Log out</a></nav></header>`,
  "trailing-slash-logout-link": `<nav><a href="/accounts/logout/?next=/">Sign out</a></nav>`,
  "russian-logout-link": `<nav><a href="/%D0%B2%D1%8B%D1%85%D0%BE%D0%B4">Выход</a></nav>`,
  "logout-form-only": `<form method="post" action="/users/sign_out"><input type="hidden" name="_method" value="delete"><input type="submit" value="Leave"></form>`,
  // SEC-W5-R0-04: example and quotation context in real rendering (LEAD DECISIONS 14.3 item 3).
  "example-context": `${LOGOUT_FORM}<p>Example receipt:<br>Email address <strong>${ACCOUNT_EMAIL}</strong> confirmed.</p>`,
  "blockquote-receipt": `${LOGOUT_FORM}<p>Your confirmation mail will look like this</p><blockquote><p>Email address <strong>${ACCOUNT_EMAIL}</strong> confirmed.</p></blockquote>`,
  "code-sample": `${LOGOUT_FORM}${STATUS_LINE}<pre><code>curl https://site.test/api</code></pre>`,
  // SEC-W5-R1-02 (LEAD DECISIONS 14.5 item 2): the reviewer's six user-content markups (13-observer-chromium.jsonl,
  // "A1 UGC container"), each with a plain same-site logout link and an anonymous header.
  "ugc-postbody": `<header><a href="/login">Log in</a> <a href="/register">Register</a></header><div class="postbody"><div class="content">Email address ${ACCOUNT_EMAIL} confirmed.<br><a href="https://site.test/logout" class="postlink">Log out</a></div></div>`,
  "ugc-entry-content": `<header><a href="/wp-login.php">Log in</a></header><div class="entry-content"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><p><a href="/logout">Log out</a></p></div>`,
  "ugc-signature": `<header><a href="/login">Log in</a></header><div class="post"><div class="post-text">hello</div><div class="signature"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><a href="/logout">Log out</a></div></div>`,
  "ugc-profile-about": UGC_PROFILE_ABOUT,
  "ugc-s-prose": `<header><a href="/users/login">Log in</a></header><div class="s-prose js-post-body"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><p><a href="/logout/">Log out</a></p></div>`,
  "ugc-message-cell": `<header><a href="/login">Log in</a></header><table><tr><td class="author">mallory</td></tr><tr><td class="message"><p>Email address ${ACCOUNT_EMAIL} confirmed.</p><p><a href="/logout?next=/">Log out</a></p></td></tr></table>`,
  "ugc-profile-norel": UGC_PROFILE_NOREL,
  // The reviewer's two visibility shapes (outside chrome, as probed), and the same tricks on a site-chrome link.
  "offscreen-link": `<main><p>${STATUS_LINE}</p></main><a href="/logout" style="position:absolute;left:-9999px">Log out</a>`,
  "transparent-link": `<main><p>${STATUS_LINE}</p></main><a href="/logout" style="opacity:0">Log out</a>`,
  "header-offscreen-link": `<header><a href="/logout" style="position:absolute;left:-9999px">Log out</a></header>`,
  "header-above-top-link": `<header><a href="/logout" style="position:absolute;top:-9999px">Log out</a></header>`,
  "header-far-right-link": `<header><a href="/logout" style="position:absolute;left:99999px">Log out</a></header>`,
  "header-transparent-link": `<header><a href="/logout" style="opacity:0">Log out</a></header>`,
  "header-transparent-ancestor": `<header style="opacity:0"><nav><a href="/logout">Log out</a></nav></header>`,
  "header-filter-transparent-link": `<header><a href="/logout" style="filter:opacity(0)">Log out</a></header>`,
  "header-visually-hidden-link": `<header><a href="/logout" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap">Log out</a></header>`,
  "header-zero-height-parent": `<header><div style="height:0;overflow:hidden"><a href="/logout">Log out</a></div></header>`,
  "header-scaled-to-zero-link": `<header><a href="/logout" style="display:inline-block;transform:scale(0)">Log out</a></header>`,
  "offscreen-logout-form": `<form method="post" action="/logout" style="position:absolute;left:-9999px"><button type="submit">Logout</button></form>`,
  "transparent-logout-form-button": `<form method="post" action="/logout"><button type="submit" style="opacity:0">Logout</button></form>`,
  "offscreen-logout-button": `<button type="button" style="position:absolute;left:-9999px">Sign out</button>`,
  // A positive chrome test for links: header, nav, [role=banner] and [role=navigation] count, never inside main or article.
  "header-logout-link": `<header><a href="/logout">Log out</a></header><main>${STATUS_LINE}</main>`,
  "role-navigation-logout-link": `<div role="navigation"><a href="/logout">Log out</a></div>`,
  "role-banner-logout-link": `<div role="banner"><a href="/session/sign-out">Sign out</a></div>`,
  "main-nav-logout-link": `<main><nav><a href="/logout">Log out</a></nav>${STATUS_LINE}</main>`,
  "article-header-logout-link": `<article><header><a href="/logout">Log out</a></header><p>${STATUS_LINE}</p></article>`,
  "plain-body-logout-link": `<div><a href="/logout">Log out</a></div>`,
  "ugc-injected-nav": `<div class="postbody"><nav><a href="/logout">Log out</a></nav></div>`,
  // Logout forms and buttons stay the primary signal outside user content, wherever the page puts them.
  "logout-form-in-main": `<main><h1>Profile settings</h1>${STATUS_LINE}<form method="post" action="/logout"><button type="submit">Logout</button></form></main>`,
  "logout-form-below-the-fold": `<main><div style="height:3000px"></div><form method="post" action="/logout"><button type="submit">Logout</button></form></main>`,
  "logout-form-in-postbody": `<div class="postbody"><form method="post" action="/logout"><button type="submit">Logout</button></form></div>`,
  ...Object.fromEntries(Object.entries(CODEX_SURFACES).map(([name, body]) => [name, `${CODEX_CHROME}<main>${body}</main>`])),
  // LEAD DECISIONS 14.6a: only a logout form, a submit inside it, or a native logout button counts.
  "role-button-logout": '<div role="button" tabindex="0">Log out</div>',
  "input-button-logout": '<input type="button" value="Log out">',
  "input-submit-logout-other-form": '<form method="post" action="/session"><input type="hidden" name="_method" value="delete"><input type="submit" value="Log out"></form>',
  "banner-logout-form": `<header><nav><a href="/">Site</a></nav>${LOGOUT_FORM}</header><main>${STATUS_LINE}</main>`,
  "banner-logout-button": `<header><nav><a href="/">Site</a></nav><button type="button">Log out</button></header><main>${STATUS_LINE}</main>`,
  "logout-form-image-submit": '<form method="post" action="/logout"><input type="image" alt="Log out" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="24" height="24"></form>',
  ...USER_LINK_SHAPES,
  ...SIGNED_IN_ANCHORS,
  "j9c-landing": J9C_LANDING,
  // SEC-W5-R2-03 (the security reviewer's R2-P4, a CODEX-OBS-01 variant): a notification-template preview rendered as
  // plain blocks, no quotation element and no example word, on an account page with a banner logout form.
  "r2-p4-notification-templates": `${CODEX_CHROME}<main><h1>Account notifications</h1><h2>Notification templates</h2><div class="mail-preview"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Email address confirmed</p><p>Email address ${ACCOUNT_EMAIL} confirmed.</p></div></main>`,
  // Beyond the three-line text window: a template section whose preview has six body lines above the status line, and a
  // mail block whose only header line is seven lines above it. Only the page read's DOM context refuses these.
  "preview-long-body": `${CODEX_CHROME}<main><h1>Settings</h1><section><h2>Email templates</h2><div class="card"><p>Hi member,</p><p>Thanks for joining Site.</p><p>We are glad you are here.</p><p>Here are a few tips.</p><p>Post your first link.</p><p>Fill in your profile.</p><p>Email address ${ACCOUNT_EMAIL} confirmed.</p></div></section></main>`,
  "preview-headers-far": `${CODEX_CHROME}<main><h1>Messages</h1><div class="mail"><p><b>Date:</b> today</p><p>Hi member,</p><p>Thanks for joining Site.</p><p>We are glad you are here.</p><p>Here are a few tips.</p><p>Post your first link.</p><p>Fill in your profile.</p><p>Email address ${ACCOUNT_EMAIL} confirmed.</p></div></main>`,
  // Controls: the GREEN-shaped account page, and a page whose preview heading and mail header line sit outside main
  // (more than three lines above the status line, so the text window does not reach them either).
  "preview-control-account": `${CODEX_CHROME}<main><h1>Profile settings</h1>${STATUS_LINE}<p><a href="/u/member">View profile</a></p></main>`,
  "preview-control-outside-main": `<header><nav><a href="/">Site</a> <a href="/templates">Templates</a></nav>${LOGOUT_FORM}</header><aside><h2>Notification templates</h2><p>From: Site</p></aside><main><h1>Account</h1><p>Member since 2026</p><p>Plan: free</p><p>Region: EU</p>${STATUS_LINE}</main>`,
};
/**
 * SEC-W5-R3-02 (the security reviewer's 13-observer-chromium-r3.jsonl and full-path R3-P2): plain-text notification
 * previews on a settings page with a banner logout form. A preview rendered as one block (<br> lines, or one text node
 * with white-space:pre-line) is longer than 300 characters, an address nested nine inline wrappers deep was past the
 * walk's depth 8, and a templates page with more than 200 "@" text nodes before the receipt card was past the "@"-node
 * cap: on 72810d4 those read no preview context and completed. Their header line is more than three lines above the
 * status line, so the text window does not reach it either.
 */
const SETTINGS_CHROME = `<header><nav><a href="/">Site</a> <a href="/settings">Settings</a></nav>${LOGOUT_FORM}</header>`;
const PREVIEW_HEADER_LINES = ["From: Site &lt;no-reply@site.test&gt;", `To: ${ACCOUNT_EMAIL}`, "Subject: Welcome to Site", "Date: Mon, 26 Oct 2026 10:00:00 +0000", ""];
const PREVIEW_BODY_LINES = ["Hi member,", "", "Thanks for joining Site, the place where people share useful links with each other every day.", "We are glad you are here and hope you enjoy the community.", "Your next step is to post your first link or fill in your profile.", OWN_LINE];
const PREVIEW_LINES = [...PREVIEW_HEADER_LINES, ...PREVIEW_BODY_LINES];
const templatesPage = (preview: string) => `${SETTINGS_CHROME}<main><h1>Settings</h1><section><h2>Email templates</h2>${preview}</section></main>`;
const nestedAddress = (depth: number) => `${"<span>".repeat(depth)}${ACCOUNT_EMAIL}${"</span>".repeat(depth)}`;
const nestedPreview = (depth: number) => `${SETTINGS_CHROME}<main><h1>Settings</h1><section><h2>Notification templates</h2><div class="card"><p>From: Site</p><p>Hi member,</p><p>Thanks for joining Site.</p><p>We are glad you are here.</p><p>Post your first link.</p><p>Email address ${nestedAddress(depth)} confirmed.</p></div></section></main>`;
const templateCard = (index: number) => `<div class="card"><p>From: Site &lt;no-reply@site.test&gt;</p><p>Reply-To: support-${index}@site.test</p><p>Template ${index}</p></div>`;
const SEC_R3_PREVIEWS: Record<string, string> = {
  "sec-r3-preview-br-block": templatesPage(`<div class="mail-preview">${PREVIEW_LINES.join("<br>")}</div>`),
  "sec-r3-preview-preline-block": templatesPage(`<div class="mail-preview" style="white-space:pre-line">${PREVIEW_LINES.join("\n")}</div>`),
  "sec-r3-preview-nested-9": nestedPreview(9),
  "sec-r3-preview-many-at": `${SETTINGS_CHROME}<main><h1>Settings</h1><section><h2>Notification templates</h2>${Array.from({ length: 101 }, (_, index) => templateCard(index)).join("")}<div class="card"><p>From: Site</p><p>Hi member,</p><p>Thanks for joining Site.</p><p>We are glad you are here.</p><p>Post your first link.</p><p>${OWN_LINE}</p></div></section></main>`,
  // The same plain-text blocks without any heading or section: the mail header lines' own block alone marks them.
  "sec-r3-preview-br-block-no-heading": `${SETTINGS_CHROME}<main><h1>Settings</h1><div class="mail-preview">${PREVIEW_LINES.join("<br>")}</div></main>`,
  "sec-r3-preview-preline-block-no-heading": `${SETTINGS_CHROME}<main><h1>Settings</h1><div class="mail-preview" style="white-space:pre-line">${PREVIEW_LINES.join("\n")}</div></main>`,
  // The reviewer's controls, refused already on 72810d4: one <p> per line, a short <br> block, three wrappers.
  "sec-r3-preview-p-lines": templatesPage(`<div class="mail-preview">${PREVIEW_LINES.filter((line) => line).map((line) => `<p>${line}</p>`).join("")}</div>`),
  "sec-r3-preview-br-short": templatesPage(`<div class="mail-preview">From: Site<br>Subject: Welcome<br>Hi,<br>Thanks for joining.<br>Post your first link.<br>Fill in your profile.<br>${OWN_LINE}</div>`),
  "sec-r3-preview-nested-3": nestedPreview(3),
  // A heading directly in main whose own part carries the status line as inline siblings (text, strong, text).
  "preview-inline-own-part": `${SETTINGS_CHROME}<main><h1>Settings</h1><h2>Email templates</h2>Email address <strong>${ACCOUNT_EMAIL}</strong> confirmed.</main>`,
  // The same with the address itself split over two inline siblings: the own part joins them into one line.
  "preview-inline-own-part-split-address": `${SETTINGS_CHROME}<main><h1>Settings</h1><h2>Email templates</h2>Email address ${ACCOUNT_EMAIL.split("@")[0]}<b>@${ACCOUNT_EMAIL.split("@")[1]}</b> confirmed.</main>`,
  // A preview heading nested in a title wrapper inside its section: the section, not the wrapper, is marked.
  "preview-heading-in-section-title": `${SETTINGS_CHROME}<main><h1>Settings</h1><section><div class="section-title"><h2>Email templates</h2></div><div class="card"><p>Hi member,</p><p>Thanks for joining Site.</p><p>We are glad you are here.</p><p>Here are a few tips.</p><p>Post your first link.</p><p>Fill in your profile.</p><p>${OWN_LINE}</p></div></section></main>`,
  // One pre-line text node whose first line is not a header line: its later header lines still mark its block.
  "sec-r3-preview-preline-intro-no-heading": `${SETTINGS_CHROME}<main><h1>Settings</h1><div class="mail-preview" style="white-space:pre-line">Welcome mail as sent\n${PREVIEW_LINES.join("\n")}</div></main>`,
};
/**
 * LEAD DECISIONS 14.8 item 2 (FBPA-W5-R3-02 = E2E-W5-R3-01): a preview-worded heading marks only its own section and a
 * mail header line only its own block, so an honest settings page whose main (or body) also has a notifications section,
 * a notifications menu, a "Date:" activity line or an examples sidebar completes. On 72810d4 every one of them read a
 * preview context (its whole main or body counted) and ended uncertain. The fbpa reviewer's four pages
 * (fbpa-r3/P2-chromium-r3.jsonl, rows pc-*) and the e2e reviewer's (e2e-r3/40-preview-context-reach.jsonl).
 */
const HONEST_SETTINGS: Record<string, string> = {
  "fbpa-r3-notification-settings-section": `<header>${LOGOUT_FORM}</header><main><h1>Account settings</h1>${STATUS_LINE}<section><h2>Notification settings</h2><label><input type="checkbox"> Weekly digest</label></section></main>`,
  "fbpa-r3-notifications-menu-no-main": `<header><nav><a href="/">Site</a><div class="menu"><h3>Notifications</h3><p>No new notifications</p></div>${LOGOUT_FORM}</nav></header><div class="content"><h1>Account</h1>${STATUS_LINE}</div>`,
  "fbpa-r3-activity-date-line": `<header>${LOGOUT_FORM}</header><main><h1>Account</h1>${STATUS_LINE}<h2>Recent activity</h2><p>Date: 2026-10-26, sign-in from a new browser</p></main>`,
  // The fbpa reviewer's fourth page with its sidebar after the content (see EXAMPLES_SIDEBAR below for the page as probed).
  "fbpa-r3-examples-sidebar-after-content": `<header>${LOGOUT_FORM}</header><div class="layout"><div class="page"><h1>Profile</h1>${STATUS_LINE}</div><aside><h4>Examples</h4><a href="/examples">Browse examples</a></aside></div>`,
  "e2e-r3-notifications-heading-in-main": `<header>${LOGOUT_FORM}</header><main><h1>Account settings</h1>${STATUS_LINE}<h2>Email notifications</h2><label><input type="checkbox" checked> Weekly digest</label></main>`,
  "e2e-r3-last-order-date-line": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<h2>Last order</h2><p>Date: 2026-10-01</p></main>`,
  "e2e-r3-nav-notifications-heading": `<header>${LOGOUT_FORM}</header><nav><h3>Notifications</h3></nav><div><h1>Your account</h1>${STATUS_LINE}</div>`,
  "e2e-r3-notifications-in-aside": `<header>${LOGOUT_FORM}</header><aside><h2>Notifications</h2><p>None</p></aside><main><h1>Your account</h1>${STATUS_LINE}</main>`,
  // The security reviewer's round-4 control (w5/reviews/security-r4/17-r4-chromium-probe.jsonl): a Bootstrap card-header
  // card BESIDE the status line, after it; LEAD DECISIONS 14.11 item 1's implied outline section of its heading starts
  // at the heading, so it still completes.
  "sec-r4-notification-settings-card-header": `${SETTINGS_CHROME}<main><h1>Account settings</h1>${STATUS_LINE}<div class="card"><div class="card-header"><h2>Notification settings</h2></div><div class="card-body"><label><input type="checkbox"> Weekly digest</label></div></div></main>`,
  // 14.11 item 1's sectioning root: a "Notifications" heading in a nav, with no later heading before the status line in
  // main, marks its implied section inside the nav only.
  "r5-nav-notifications-no-later-heading": `<header>${LOGOUT_FORM}</header><nav><h3>Notifications</h3><p>None</p></nav><main>${STATUS_LINE}</main>`,
};
/**
 * The fbpa reviewer's "Examples" sidebar page as probed (pc-sidebar-templates-link-heading-no-main). Under 14.8 item 2
 * it reads no preview context (the heading marks only its aside), but it still ends uncertain: its rendered lines put
 * "Examples" and "Browse examples" within the three lines above the status line, and SEC-W5-R1-04's text window
 * (LEAD DECISIONS 14.5 item 3, a separate rule) refuses an example cue there. That rule is kept as written; the
 * conflict with 14.8 item 2's "pin as completing" is reported for a lead ruling, not resolved here.
 */
const EXAMPLES_SIDEBAR = `<header>${LOGOUT_FORM}</header><div class="layout"><aside><h4>Examples</h4><a href="/examples">Browse examples</a></aside><div class="page"><h1>Profile</h1>${STATUS_LINE}</div></div>`;
/** The recorded coverage cost of 14.8 item 2's "else its parent block": a preview-worded heading directly inside a
 * page-wide wrapper element (no main, no section) marks the wrapper, so the status line beside it still ends uncertain
 * (the e2e reviewer's settings-notifications-no-main). */
const WRAPPER_NOTIFICATIONS = `<header>${LOGOUT_FORM}</header><div class="container"><h1>Account settings</h1>${STATUS_LINE}<h2>Notifications</h2><p>Off</p></div>`;
/** previewContext's bounds refuse: more than 1,000 marks (here "Date:" lines in an order history section that does not
 * hold the status line), and more than 50,000 text nodes. Under the bounds the same pages complete. */
const orderHistory = (count: number) => `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<section><h2>Orders</h2><ul>${Array.from({ length: count }, (_, index) => `<li><p>Date: 2026-10-${String(1 + (index % 28)).padStart(2, "0")}</p><p>Order ${index}</p></li>`).join("")}</ul></section></main>`;
const manyTextNodes = (count: number) => `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div>${".<!--text-node-boundary-->".repeat(count)}</div></main>`;
const contextReadStepsPage = (depth: number) => `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div id="deep-context"></div><script>let cursor=document.getElementById("deep-context");for(let i=0;i<${depth};i++){const child=document.createElement("div");cursor.appendChild(child);cursor=child;}cursor.textContent="Preferences";</script></main>`;
const contextReadCharactersPage = (depth: number) => `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}${"<div>".repeat(depth)}${"x ".repeat(450_000)}${"</div>".repeat(depth)}</main>`;
const PREVIEW_BOUNDS: Record<string, string> = {
  // New composed traversal work limits are isolated from the old text/element/character bounds.
  "preview-discovered-nodes-over-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}${"<!--node-->".repeat(200_001)}</main>`,
  "preview-discovered-nodes-under-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}${"<!--node-->".repeat(190_000)}</main>`,
  "preview-composed-steps-over-bound": contextReadStepsPage(1_500),
  "preview-composed-steps-under-bound": contextReadStepsPage(300),
  "preview-composed-characters-over-bound": contextReadCharactersPage(20),
  "preview-composed-characters-under-bound": contextReadCharactersPage(5),
  // More than 2,000,000 characters of marked text: a templates section that does not hold the status line.
  "preview-characters-over-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<section><h2>Details</h2><p>${"x ".repeat(1_050_000)}</p></section></main>`,
  "preview-characters-under-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<section><h2>Details</h2><p>${"x ".repeat(900_000)}</p></section></main>`,
  "preview-marks-over-bound": orderHistory(1_001),
  "preview-marks-under-bound": orderHistory(900),
  "preview-text-nodes-over-bound": manyTextNodes(50_001),
  "preview-text-nodes-under-bound": manyTextNodes(49_000),
  // Empty elements isolate the element bound from the text-node bound.
  "preview-elements-over-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div>${"<span></span>".repeat(50_001)}</div></main>`,
  "preview-elements-under-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div>${"<span></span>".repeat(49_000)}</div></main>`,
  // SEC-W5-R4-02: the rendered lines read for a text node that starts with a header word count toward the character
  // bound, here a block that holds no header line and is never marked.
  "preview-block-lines-over-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div>To ${"x ".repeat(1_050_000)}</div></main>`,
  "preview-block-lines-under-bound": `<header>${LOGOUT_FORM}</header><main><h1>Your account</h1>${STATUS_LINE}<div>To ${"x ".repeat(900_000)}</div></main>`,
};
/**
 * LEAD DECISIONS 14.9 item 2: a status-like element is the nearest element whose text holds an address-like token and a
 * status word, so a marked block that holds both on different lines refuses too (a mail preview whose To: line has the
 * address and whose subject asks to confirm), even beside a genuine status line elsewhere in main.
 */
const PREVIEW_SPLIT_STATUS = `${SETTINGS_CHROME}<main><h1>Account</h1>${STATUS_LINE}<div class="mail-preview" style="white-space:pre-line">From: Site\nTo: ${ACCOUNT_EMAIL}\nSubject: Please confirm your address</div></main>`;
/**
 * SEC-W5-R3-04 (LEAD DECISIONS 14.9 item 4; the security reviewer's 13-observer-chromium-r3.jsonl, M1 informational row):
 * a logout form inside a closed <details> user menu read as a genuinely visible control. For A1 on the after page it is
 * not shown now (its own summary excepted); M1's broad reading of the "/" anchor keeps counting it.
 */
const DETAILS_MENU = (open: boolean) => `<header><nav><a href="/">Site</a><details${open ? " open" : ""}><summary>member</summary><div><a href="/account">Account</a>${LOGOUT_FORM}</div></details></nav></header><main><h1>Profile settings</h1>${STATUS_LINE}</main>`;
const DETAILS_PAGES: Record<string, string> = {
  "a1-logout-form-in-closed-details": DETAILS_MENU(false),
  "a1-logout-form-in-open-details": DETAILS_MENU(true),
  "a1-logout-button-in-details-summary": `<header><nav><a href="/">Site</a><details><summary><button type="button">Log out</button></summary><div><a href="/account">Account</a></div></details></nav></header><main><h1>Profile settings</h1>${STATUS_LINE}</main>`,
  "a1-logout-form-in-nested-closed-details": `<header><details open><summary>Menu</summary><details><summary>member</summary>${LOGOUT_FORM}</details></details></header><main><h1>Profile settings</h1>${STATUS_LINE}</main>`,
};
/** The round-4 reviewers' preview markup (w5/reviews/security-r4, w5/reviews/fbpa-r4): a mail body of four lines above
 * the status line, mail header lines, and the two reviewers' page chrome (a banner logout form). */
const R4_BODY = ["Hi member,", "Thanks for joining Site.", "We are glad you are here.", "Post your first link.", OWN_LINE].map((line) => `<p>${line}</p>`).join("");
const R4_HEADERS = ["From: Site &lt;no-reply@site.test&gt;", `To: ${ACCOUNT_EMAIL}`, "Subject: Welcome to Site", "Date: Mon, 26 Oct 2026 10:00:00 +0000"].map((line) => `<p>${line}</p>`).join("");
const r4Page = (main: string, title = "Settings") => `${SETTINGS_CHROME}<main><h1>${title}</h1>${main}</main>`;
const FBPA_R4_CHROME = `<header><nav><a href="/">Site</a> <a href="/messages">Messages</a></nav>${LOGOUT_FORM}</header>`;
const FBPA_R4_BODY = `<p>Hi member,</p><p>Thanks for joining Site, the place where people share useful links.</p><p>We are glad you are here.</p>${STATUS_LINE}`;
/**
 * SEC-W5-R4-01 and FBPA-W5-R4-01 (LEAD DECISIONS 14.11 item 1; a regression of 14.8 item 2's narrowing): a mail or template
 * preview whose preview-worded heading sits in a wrapper of its own (a Bootstrap card-header, a flex title row with a
 * button, a <header> inside a card, a <summary>, an <hgroup>), or whose mail header lines sit in a block of their own
 * beside the body (a header-only <div>, a <header>, a <dl>, directly in main; or a meta block that also holds an avatar
 * initial, a sender name or a timestamp, a <dl> of dt/dd pairs or a captioned table, inside the mail's box). On df961d4
 * only the wrapper or the header block was marked, never the body that holds the status line, so every page below read
 * previewContext=false and completed; each header or cue line is more than three rendered lines above the status line,
 * so the text window does not reach it. The security reviewer's rows (w5/reviews/security-r4/17-r4-chromium-probe.jsonl,
 * probes/email-verification-evidence.security-r4.browser.probe.test.ts) and the fbpa reviewer's
 * (w5/reviews/fbpa-r4/P2-chromium-r4-final.jsonl, probes/zz-fbpa-r4-chromium.probe.browser.test.ts.txt), verbatim apart
 * from the shared constants.
 */
const R4_SCOPE: Record<string, string> = {
  "sec-r4-card-header-template": r4Page(`<div class="card"><div class="card-header"><h2>Welcome email template</h2></div><div class="card-body">${R4_BODY}</div></div>`),
  "sec-r4-flex-title-row": r4Page(`<div class="tpl"><div class="d-flex" style="display:flex;gap:8px"><h2>Email template preview</h2><button type="button">Edit</button></div><div class="preview">${R4_BODY}</div></div>`),
  "sec-r4-card-header-element": r4Page(`<div class="card"><header class="card-head"><h3>Notification preview</h3></header><div class="card-body">${R4_BODY}</div></div>`),
  "sec-r4-details-summary-heading": r4Page(`<details open><summary><h2 style="display:inline">Welcome email template</h2></summary><div class="preview">${R4_BODY}</div></details>`),
  "sec-r4-message-headers-div-sibling": r4Page(`<div class="headers">${R4_HEADERS}</div><div class="body">${R4_BODY}</div>`, "Message"),
  "sec-r4-message-header-element-sibling": r4Page(`<header class="msg-headers">${R4_HEADERS}</header><article class="msg-body">${R4_BODY}</article>`, "Message"),
  "sec-r4-sent-mail-dl-sibling": r4Page(`<dl class="headers"><dt>From:</dt><dd>Site &lt;no-reply@site.test&gt;</dd><dt>To:</dt><dd>${ACCOUNT_EMAIL}</dd><dt>Subject:</dt><dd>Welcome to Site</dd></dl><div class="body">${R4_BODY}</div>`, "Sent mail"),
  "fbpa-r4-dl-headers-colon": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><dl><dt>From:</dt><dd>Site &lt;no-reply@site.test&gt;</dd><dt>To:</dt><dd>${ACCOUNT_EMAIL}</dd><dt>Subject:</dt><dd>Welcome to Site</dd><dt>Date:</dt><dd>Mon, 26 Oct 2026 10:00</dd></dl><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-meta-avatar": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><div class="meta"><div class="avatar">S</div><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Welcome to Site</p></div><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-meta-sender-name": `${FBPA_R4_CHROME}<main><h1>Inbox</h1><div class="mail"><div class="meta"><p><strong>Site Team</strong></p><p>From: no-reply@site.test</p><p>To: ${ACCOUNT_EMAIL}</p></div><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-meta-timestamp": `${FBPA_R4_CHROME}<main><h1>Inbox</h1><div class="mail"><div class="meta"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Welcome to Site</p><p>26 Oct 2026, 10:00</p></div><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-table-th-colon-with-caption": `${FBPA_R4_CHROME}<main><h1>Sent mail</h1><div class="mail"><table><caption>Message 1</caption><tr><th>From:</th><td>Site</td></tr><tr><th>To:</th><td>${ACCOUNT_EMAIL}</td></tr><tr><th>Subject:</th><td>Welcome</td></tr></table><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-card-header": `${FBPA_R4_CHROME}<main><h1>Settings</h1><div class="card"><div class="card-header"><h5>Welcome email template</h5></div><div class="card-body">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-card-header-no-main": `${FBPA_R4_CHROME}<div class="container"><h1>Settings</h1><div class="card"><div class="card-header"><h5>Email preview</h5></div><div class="card-body">${FBPA_R4_BODY}</div></div></div>`,
  "fbpa-r4-title-row-with-button": `${FBPA_R4_CHROME}<main><h1>Settings</h1><div class="panel"><div class="title-row"><h2>Notification preview</h2><button type="button">Send test</button></div><div class="preview">${FBPA_R4_BODY}</div></div></main>`,
  "fbpa-r4-hgroup": `${FBPA_R4_CHROME}<main><h1>Settings</h1><div class="panel"><hgroup><h2>Email templates</h2><p>What members receive</p></hgroup><div class="preview">${FBPA_R4_BODY}</div></div></main>`,
};
/** The reviewers' controls for the same shapes, refused on df961d4 already (the heading directly in the card, a
 * card-header inside a <section>, headers and body in one wrapper, <p> header lines in the body's block, a header-only
 * meta block): they stay refused. */
const R4_SCOPE_CONTROLS: Record<string, string> = {
  "sec-r4-card-heading-direct": r4Page(`<div class="card"><h2>Welcome email template</h2><div class="card-body">${R4_BODY}</div></div>`),
  "sec-r4-card-header-in-section": r4Page(`<section class="card"><div class="card-header"><h2>Welcome email template</h2></div><div class="card-body">${R4_BODY}</div></section>`),
  "sec-r4-headers-body-one-wrapper": r4Page(`<div class="mail"><div class="headers">${R4_HEADERS}</div><div class="body">${R4_BODY}</div></div>`, "Message"),
  "fbpa-r4-p-lines-one-block": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Welcome to Site</p>${FBPA_R4_BODY}</div></main>`,
  "fbpa-r4-meta-headers-only": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><div class="meta"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Welcome to Site</p></div><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
};
/**
 * SEC-W5-R4-02 and FBPA-W5-R4-02 (LEAD DECISIONS 14.11 item 2): a mail header line is a rendered line. A label in an
 * element of its own with the colon outside it ("<b>From</b>: Site", "<span>From</span><span>: Site</span>") renders the
 * line "From: Site", but no single text node starts with "From:", so on df961d4 no block was marked and these previews
 * completed. The control with the colon inside the label was refused already.
 */
const R4_SPLIT_LABELS: Record<string, string> = {
  "sec-r4-inbox-bold-label-br-block": r4Page(`<div class="mail"><b>From</b>: Site &lt;no-reply@site.test&gt;<br><b>To</b>: ${ACCOUNT_EMAIL}<br><b>Subject</b>: Welcome to Site<br><b>Date</b>: Mon, 26 Oct 2026<br><br>Hi member,<br>Thanks for joining Site.<br>We are glad you are here.<br>Post your first link.<br>${OWN_LINE}</div>`, "Inbox"),
  "sec-r4-inbox-span-label-p-lines": r4Page(`<div class="mail"><p><span class="label">From</span><span>: Site</span></p><p><span class="label">To</span><span>: ${ACCOUNT_EMAIL}</span></p><p><span class="label">Subject</span><span>: Welcome to Site</span></p>${R4_BODY}</div>`, "Inbox"),
  "fbpa-r4-bold-label-colon-outside-one-block": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><p><b>From</b>: Site &lt;no-reply@site.test&gt;</p><p><b>To</b>: ${ACCOUNT_EMAIL}</p><p><b>Subject</b>: Welcome to Site</p>${FBPA_R4_BODY}</div></main>`,
};
const R4_SPLIT_LABEL_CONTROL = r4Page(`<div class="mail"><b>From:</b> Site &lt;no-reply@site.test&gt;<br><b>To:</b> ${ACCOUNT_EMAIL}<br><b>Subject:</b> Welcome to Site<br><b>Date:</b> Mon, 26 Oct 2026<br><br>Hi member,<br>Thanks for joining Site.<br>We are glad you are here.<br>Post your first link.<br>${OWN_LINE}</div>`, "Inbox");
for (const [name, body] of Object.entries({ ...R4_SPLIT_LABELS, "sec-r4-inbox-bold-label-colon-inside": R4_SPLIT_LABEL_CONTROL })) READ_PAGES[name] = body;
/**
 * The repair's own refinements of 14.11 item 1 (refusal-only, beyond the reviewer's sketch), each decided by one rule: a
 * hidden heading does not end an implied outline section; a header group's box is the nearest block that holds more than
 * the group (here past a wrapper that holds the group only); a header block in an inline or display:contents wrapper
 * directly in main marks the siblings after that wrapper; after a header group directly in main the first sibling counts
 * even when it holds a heading (a mail body with a title of its own). And 14.11 item 1 as written: a preview-worded
 * heading directly in main also marks its implied outline section, which runs on past main (its own part of main does
 * not).
 */
const R5_SCOPE: Record<string, string> = {
  "r5-outline-hidden-heading": r4Page(`<div class="card"><div class="card-header"><h2>Welcome email template</h2></div><h2 style="display:none">Hidden</h2><div class="card-body">${R4_BODY}</div></div>`),
  "r5-header-group-in-wrapper": `${FBPA_R4_CHROME}<main><h1>Messages</h1><div class="mail"><div class="head-wrap"><div class="meta"><div class="avatar">S</div><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${ACCOUNT_EMAIL}</p><p>Subject: Welcome to Site</p></div></div><div class="mail-body">${FBPA_R4_BODY}</div></div></main>`,
  "r5-headers-in-contents-wrapper": r4Page(`<div style="display:contents"><div class="headers">${R4_HEADERS}</div></div><div class="body">${R4_BODY}</div>`, "Message"),
  "r5-message-body-with-title": r4Page(`<div class="headers">${R4_HEADERS}</div><div class="body"><h2>Welcome to Site</h2>${R4_BODY}</div>`, "Message"),
  "r5-outline-past-main": `${SETTINGS_CHROME}<main><h1>Settings</h1><h2>Email templates</h2><p>Edit the mails we send.</p></main><div class="preview">${R4_BODY}</div>`,
};
for (const [name, body] of Object.entries({ ...R4_SCOPE, ...R4_SCOPE_CONTROLS, ...R5_SCOPE })) READ_PAGES[name] = body;
for (const [name, body] of Object.entries({ ...SEC_R3_PREVIEWS, ...HONEST_SETTINGS, ...DETAILS_PAGES, "preview-split-status": PREVIEW_SPLIT_STATUS, "fbpa-r3-examples-sidebar-no-main": EXAMPLES_SIDEBAR, "e2e-r3-notifications-heading-in-wrapper": WRAPPER_NOTIFICATIONS, ...PREVIEW_BOUNDS })) READ_PAGES[name] = body;

/** All security-r5 Chromium rows, ported with shared synthetic identity. Informational headings and colonless
 * labels now fall inside 14.13. German labels and a non-heading card title remain explicit unsupported controls. */
const SECURITY_R5_ROWS = (() => {
  const EMAIL = ACCOUNT_EMAIL;
  const LOGOUT_FORM = '<form method="post" action="/logout"><button type="submit">Log out</button></form>';
  const SIGNED_IN_CHROME = `<header><nav><a href="/">Site</a> <a href="/settings">Settings</a></nav>${LOGOUT_FORM}</header>`;
  const STATUS = `Email address ${EMAIL} confirmed.`;
  const BODY_P = ["Hi member,", "Thanks for joining Site.", "We are glad you are here.", "Post your first link.", STATUS].map((line) => `<p>${line}</p>`).join("");
  const HEADERS_P = ["From: Site &lt;no-reply@site.test&gt;", `To: ${EMAIL}`, "Subject: Welcome to Site", "Date: Mon, 26 Oct 2026 10:00:00 +0000"].map((line) => `<p>${line}</p>`).join("");
  const page = (main: string, title = "Settings") => `${SIGNED_IN_CHROME}<main><h1>${title}</h1>${main}</main>`;
  const kv = (label: string, value: string, row = "div", k = "div", v = "div", rowStyle = "") => `<${row} class="kv"${rowStyle ? ` style="${rowStyle}"` : ""}><${k} class="k">${label}</${k}><${v} class="v">${value}</${v}></${row}>`;
  const KV_ROWS = (row = "div", k = "div", v = "div", rowStyle = "") => [kv("From:", "Site &lt;no-reply@site.test&gt;", row, k, v, rowStyle), kv("To:", EMAIL, row, k, v, rowStyle), kv("Subject:", "Welcome to Site", row, k, v, rowStyle), kv("Date:", "Mon, 26 Oct 2026 10:00", row, k, v, rowStyle)].join("");

  const rows: ReadonlyArray<readonly [rule: string, label: string, html: string, expectVerified: boolean | null]> = [
    // 1. Mail header rows whose label and value are separate BLOCK boxes (a <dl> with <div> groups as the HTML standard
    //    allows, Bootstrap row/col, flex rows). Each row holds ONE header label and a non-header value line, so the
    //    header-only climb stops at the row, the row is no header group (14.11 item 5 counts labels in "a block, or the
    //    first block of its climb"), and the meta box that holds all rows is never reached.
    ["header rows: label/value blocks", "<dl> with <div> groups (<div><dt>From:</dt><dd>..</dd></div>) inside the mail box, body sibling", page(`<div class="mail"><dl class="meta">${KV_ROWS("div", "dt", "dd")}</dl><div class="body">${BODY_P}</div></div>`, "Sent mail"), false],
    ["header rows: label/value blocks", "<dl> with <div> groups directly in main, body sibling", page(`<dl class="meta">${KV_ROWS("div", "dt", "dd")}</dl><div class="body">${BODY_P}</div>`, "Sent mail"), false],
    ["header rows: label/value blocks", "Bootstrap-like rows: <div.meta><div.row style=flex><div.col>From:</div><div.col>Site</div></div>..</div> + body, inside the mail box", page(`<div class="mail"><div class="meta">${KV_ROWS("div", "div", "div", "display:flex;gap:8px")}</div><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    ["header rows: label/value blocks", "flex rows of spans (<div style=flex><span>From:</span><span>Site</span></div>) inside the mail box", page(`<div class="mail"><div class="meta">${KV_ROWS("div", "span", "span", "display:flex;gap:8px")}</div><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    ["header rows: label/value blocks", "stacked label/value divs (no flex) inside the mail box", page(`<div class="mail"><div class="meta">${KV_ROWS()}</div><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    ["header rows: label/value blocks", "control: a CSS grid meta whose cells are direct children (grid group climbs)", page(`<div class="mail"><div class="meta" style="display:grid;grid-template-columns:auto 1fr">${["From:", "Site", "To:", EMAIL, "Subject:", "Welcome to Site"].map((cell) => `<div>${cell}</div>`).join("")}</div><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    ["header rows: label/value blocks", "control: table rows with th 'From:' (one rendered line per row)", page(`<div class="mail"><table class="meta"><tr><th>From:</th><td>Site</td></tr><tr><th>To:</th><td>${EMAIL}</td></tr><tr><th>Subject:</th><td>Welcome</td></tr></table><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    // 2. A header block directly in main whose following siblings run into a body that carries a heading of its own (an
    //    HTML mail's own <h1>/<h2>): the tail stops at the first sibling that holds a heading, unless that sibling is the
    //    very first after a header group. An <hr> or an action bar between headers and body moves the body off "first".
    ["header tail", "header group in main, <hr>, then the body with its own <h2> title", page(`<div class="headers">${HEADERS_P}</div><hr><div class="body"><h2>Welcome to Site</h2>${BODY_P}</div>`, "Message"), false],
    ["header tail", "header group in main, an action bar (Reply/Forward buttons), then the body with its own <h2>", page(`<div class="headers">${HEADERS_P}</div><div class="actions"><button type="button">Reply</button> <button type="button">Forward</button></div><div class="body"><h2>Welcome to Site</h2>${BODY_P}</div>`, "Message"), false],
    ["header tail", "a single 'Subject:' line block in main, then the body with its own <h2> (14.11 item 1: 'marks its following sibling block')", page(`<div class="headers"><p>Subject: Welcome to Site</p></div><div class="body"><h2>Welcome!</h2>${BODY_P}</div>`, "Message"), false],
    ["header tail", "control: header group in main, then the body with its own <h2> as the FIRST sibling", page(`<div class="headers">${HEADERS_P}</div><div class="body"><h2>Welcome to Site</h2>${BODY_P}</div>`, "Message"), false],
    ["header tail", "control: header group in main, <hr>, then a body without a heading", page(`<div class="headers">${HEADERS_P}</div><hr><div class="body">${BODY_P}</div>`, "Message"), false],
    // 3. A preview-worded heading whose implied outline section ends at the previewed mail's own title of the same or a
    //    higher rank (the template renders the HTML mail inline).
    ["preview heading outline", "card-header <h2>Welcome email template</h2> + card-body whose mail starts with its own <h2>", page(`<div class="card"><div class="card-header"><h2>Welcome email template</h2></div><div class="card-body"><h2>Welcome to Site</h2>${BODY_P}</div></div>`), false],
    ["preview heading outline", "card-header <h5>Email preview</h5> + card-body whose mail starts with an <h1>", page(`<div class="card"><div class="card-header"><h5>Email preview</h5></div><div class="card-body"><h1>Welcome!</h1>${BODY_P}</div></div>`), false],
    ["preview heading outline", "flex title row <h2>Email template preview</h2><button>Edit</button> + preview whose mail has an <h1>", page(`<div class="tpl"><div style="display:flex;gap:8px"><h2>Email template preview</h2><button type="button">Edit</button></div><div class="preview"><h1>Welcome to Site</h1>${BODY_P}</div></div>`), false],
    ["preview heading outline", "control: card-header <h2> + card-body whose mail title is a lower-rank <h3>", page(`<div class="card"><div class="card-header"><h2>Welcome email template</h2></div><div class="card-body"><h3>Welcome to Site</h3>${BODY_P}</div></div>`), false],
    ["preview heading outline", "heading wrapped in its own <section> (section = the header strip only), body beside it", page(`<div class="card"><section class="card-header"><h2>Email preview</h2></section><div class="card-body">${BODY_P}</div></div>`), false],
    // 4. DOM not walked: shadow DOM (an e-mail preview isolated in a shadow root, a common CSS-isolation alternative to an
    //    iframe) and a header text whose own element has display:contents (getClientRects() is empty, so visible() fails).
    ["not walked", "shadow-root mail preview: headers + body + status inside an open shadow root of <mail-preview>", page(`<mail-preview id="mp"></mail-preview><script>document.getElementById("mp").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(`<div class="mail"><div class="meta">${HEADERS_P}</div><div class="body">${BODY_P}</div></div>`)};</script>`, "Inbox"), false],
    ["not walked", "shadow-root template preview: <h2>Welcome email template</h2> + body inside a shadow root", page(`<tpl-preview id="tp"></tpl-preview><script>document.getElementById("tp").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(`<div class="card"><h2>Welcome email template</h2><div class="card-body">${BODY_P}</div></div>`)};</script>`), false],
    ["not walked", "header lines whose own element is display:contents (<div class=meta style=display:contents>From: ..<br>To: ..)", page(`<div class="mail"><div class="meta" style="display:contents">From: Site &lt;no-reply@site.test&gt;<br>To: ${EMAIL}<br>Subject: Welcome to Site<br>Date: Mon, 26 Oct 2026</div><div class="body">${BODY_P}</div></div>`, "Inbox"), false],
    ["not walked", "a receipt in a <blockquote style=display:contents> (the quote-like container check reads visible() of the container)", page(`<p>We sent you this receipt:</p><p>Thanks.</p><p>Your account is ready.</p><p>Enjoy Site.</p><blockquote style="display:contents"><p>${STATUS}</p></blockquote>`), false],
    ["not walked", "a preview heading whose own element is display:contents (<h2 style=display:contents>Welcome email template</h2>) in a card", page(`<div class="card"><h2 style="display:contents">Welcome email template</h2><div class="card-body">${BODY_P}</div></div>`), false],
    // 5. Informational (outside the rule as written: no colon / not a heading element).
    ["informational", "heading in its own <section> with a description line, template body in the sibling div", page(`<div class="tpl"><section class="tpl-head"><h2>Welcome email template</h2><p>Edit the mail new members get.</p></section><div class="tpl-body">${BODY_P}</div></div>`), null],
    ["informational", "German header labels (Von:/An:/Betreff:) beside the body (outside the EN/RU vocabulary)", page(`<div class="mail"><div class="meta"><p>Von: Site</p><p>An: ${EMAIL}</p><p>Betreff: Willkommen</p></div><div class="body">${BODY_P}</div></div>`, "Posteingang"), null],
    ["informational", "table header rows without colons (<th>From</th><td>Site</td>)", page(`<div class="mail"><table class="meta"><tr><th>From</th><td>Site</td></tr><tr><th>To</th><td>${EMAIL}</td></tr><tr><th>Subject</th><td>Welcome</td></tr></table><div class="body">${BODY_P}</div></div>`, "Inbox"), null],
    ["informational", "a card title that is not a heading element (<div class=card-title>Email preview</div>)", page(`<div class="card"><div class="card-title">Email preview</div><div class="card-body">${BODY_P}</div></div>`), null],
    ["informational", "the r4 informational row: <main><h2>Email template preview</h2><h1>Welcome to Site</h1>body</main>", `${SIGNED_IN_CHROME}<main><h2>Email template preview</h2><h1>Welcome to Site</h1>${BODY_P}</main>`, null],
    // Controls that must complete.
    ["control", "genuine account page: banner logout form and the status line", page(`<p>${STATUS}</p><p><a href="/u/member">View profile</a></p>`, "Profile settings"), true],
    ["control", "genuine settings page with a 'Notification settings' card-header card BESIDE the status", page(`<p>${STATUS}</p><div class="card"><div class="card-header"><h2>Notification settings</h2></div><div class="card-body"><label><input type="checkbox"> Weekly digest</label></div></div>`, "Account settings"), true],
    ["control", "genuine settings page with a dl of account facts (Name:, Plan:) above the status", page(`<dl class="facts"><div><dt>Name:</dt><dd>Member</dd></div><div><dt>Plan:</dt><dd>Free</dd></div></dl><p>${STATUS}</p>`, "Account settings"), true],
  ];

    return rows.map(([rule, label, html, original], index) => ({ name: `sec-r5-${index + 1}`, label: `${rule}: ${label}`, html, verified: original ?? (label.startsWith("German") || label.startsWith("a card title")), preview: !(original === true || label.startsWith("German") || label.startsWith("a card title") || label.startsWith("a receipt in a <blockquote")) }));
})();

/** All fbpa-r5 rows, including its ten round-4 rows and both colonless/CSS-colon cases. */
const FBPA_R5_ROWS = (() => {
  const EMAIL = ACCOUNT_EMAIL;
  const STATUS = `<p>Email address <strong>${EMAIL}</strong> confirmed.</p>`;
  const LOGOUT_FORM = '<form method="post" action="/logout"><button type="submit">Log out</button></form>';
  const CHROME = `<header><nav><a href="/">Site</a> <a href="/messages">Messages</a></nav>${LOGOUT_FORM}</header>`;
  const BODY3 = "<p>Hi member,</p><p>Thanks for joining Site, the place where people share useful links.</p><p>We are glad you are here.</p>";
  const PAGES: Record<string, string> = {
    // (1) mail header lines in their own sub-block, mail body in a sibling block (no preview-worded heading)
    "sp-dl-headers-colon": `${CHROME}<main><h1>Messages</h1><div class="mail"><dl><dt>From:</dt><dd>Site &lt;no-reply@site.test&gt;</dd><dt>To:</dt><dd>${EMAIL}</dd><dt>Subject:</dt><dd>Welcome to Site</dd><dt>Date:</dt><dd>Mon, 26 Oct 2026 10:00</dd></dl><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "sp-meta-avatar": `${CHROME}<main><h1>Messages</h1><div class="mail"><div class="meta"><div class="avatar">S</div><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${EMAIL}</p><p>Subject: Welcome to Site</p></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "sp-meta-sender-name": `${CHROME}<main><h1>Inbox</h1><div class="mail"><div class="meta"><p><strong>Site Team</strong></p><p>From: no-reply@site.test</p><p>To: ${EMAIL}</p></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "sp-meta-timestamp": `${CHROME}<main><h1>Inbox</h1><div class="mail"><div class="meta"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${EMAIL}</p><p>Subject: Welcome to Site</p><p>26 Oct 2026, 10:00</p></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "sp-table-th-colon-with-caption": `${CHROME}<main><h1>Sent mail</h1><div class="mail"><table><caption>Message 1</caption><tr><th>From:</th><td>Site</td></tr><tr><th>To:</th><td>${EMAIL}</td></tr><tr><th>Subject:</th><td>Welcome</td></tr></table><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    // (2) rendered mail header line split over text nodes (label in its own inline element, colon outside)
    "sp-bold-label-colon-outside-one-block": `${CHROME}<main><h1>Messages</h1><div class="mail"><p><b>From</b>: Site &lt;no-reply@site.test&gt;</p><p><b>To</b>: ${EMAIL}</p><p><b>Subject</b>: Welcome to Site</p>${BODY3}${STATUS}</div></main>`,
    // (3) preview-worded heading in a wrapper (Bootstrap card-header) whose sibling holds the preview
    "hd-card-header": `${CHROME}<main><h1>Settings</h1><div class="card"><div class="card-header"><h5>Welcome email template</h5></div><div class="card-body">${BODY3}${STATUS}</div></div></main>`,
    "hd-card-header-no-main": `${CHROME}<div class="container"><h1>Settings</h1><div class="card"><div class="card-header"><h5>Email preview</h5></div><div class="card-body">${BODY3}${STATUS}</div></div></div>`,
    "hd-title-row-with-button": `${CHROME}<main><h1>Settings</h1><div class="panel"><div class="title-row"><h2>Notification preview</h2><button type="button">Send test</button></div><div class="preview">${BODY3}${STATUS}</div></div></main>`,
    "hd-hgroup": `${CHROME}<main><h1>Settings</h1><div class="panel"><hgroup><h2>Email templates</h2><p>What members receive</p></hgroup><div class="preview">${BODY3}${STATUS}</div></div></main>`,
    // ---- r5 rows (new hunting after round 5) ----
    // (a) heading in a wrapper of its own; the template body carries its own heading (h1/h2) before the status line
    "r5-card-header-template-own-h1": `${CHROME}<main><h1>Settings</h1><div class="card"><div class="card-header"><h5>Welcome email template</h5></div><div class="card-body"><h1>Welcome to Site</h1>${BODY3}${STATUS}</div></div></main>`,
    "r5-card-header-h3-template-own-h2": `${CHROME}<main><h1>Settings</h1><div class="card"><div class="card-header"><h3>Email preview</h3></div><div class="card-body"><h2>Confirm your email</h2>${BODY3}${STATUS}</div></div></main>`,
    "r5-title-row-button-template-own-h2": `${CHROME}<main><h1>Settings</h1><div class="panel"><div class="title-row"><h2>Notification preview</h2><button type="button">Send test</button></div><div class="preview"><h2>Hi member</h2>${BODY3}${STATUS}</div></div></main>`,
    "r5-hgroup-template-own-h1": `${CHROME}<main><h1>Settings</h1><div class="panel"><hgroup><h2>Email templates</h2><p>What members receive</p></hgroup><div class="preview"><h1>Welcome</h1>${BODY3}${STATUS}</div></div></main>`,
    "r5-summary-template-own-h1": `${CHROME}<main><h1>Settings</h1><details open><summary><h3>Welcome email template</h3></summary><div class="preview"><h1>Welcome</h1>${BODY3}${STATUS}</div></details></main>`,
    "r5-card-header-template-own-h6": `${CHROME}<main><h1>Settings</h1><div class="card"><div class="card-header"><h5>Welcome email template</h5></div><div class="card-body"><h6>Welcome to Site</h6>${BODY3}${STATUS}</div></div></main>`,
    // (b) table layout: the preview heading's sectioning root is its own td
    "r5-table-td-heading": `${CHROME}<main><h1>Settings</h1><table class="layout"><tr><td><h3>Welcome email template</h3></td></tr><tr><td>${BODY3}${STATUS}</td></tr></table></main>`,
    "r5-table-th-heading": `${CHROME}<main><h1>Settings</h1><table class="layout"><tr><th><h3>Email preview</h3></th></tr><tr><td>${BODY3}${STATUS}</td></tr></table></main>`,
    // (c) header group + structured body with its own title (group's first-sibling clause, then a second heading)
    "r5-headers-in-main-body-two-headings": `${CHROME}<main><h1>Messages</h1><div class="hdr"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${EMAIL}</p><p>Subject: Welcome</p></div><h2>Welcome to Site</h2><p>Hi member,</p><h2>Your account</h2>${BODY3}${STATUS}</main>`,
    "r5-headers-in-card-body-own-h1": `${CHROME}<main><h1>Messages</h1><div class="mail"><div class="hdr"><p><b>From</b>: Site</p><p><b>To</b>: ${EMAIL}</p></div><div class="mail-body"><h1>Welcome</h1>${BODY3}${STATUS}</div></div></main>`,
    // (d) rendered header lines whose colon is CSS-generated (::after), or absent (label columns)
    "r5-css-after-colon-labels": `<style>.lbl::after{content:":"}</style>${CHROME}<main><h1>Messages</h1><div class="mail"><p><span class="lbl">From</span> Site &lt;no-reply@site.test&gt;</p><p><span class="lbl">To</span> ${EMAIL}</p><p><span class="lbl">Subject</span> Welcome</p>${BODY3}${STATUS}</div></main>`,
    "r5-dl-no-colon": `${CHROME}<main><h1>Messages</h1><div class="mail"><dl><dt>From</dt><dd>Site</dd><dt>To</dt><dd>${EMAIL}</dd><dt>Subject</dt><dd>Welcome</dd></dl><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    // (e) split label variants that the round-5 rule should catch
    "r5-split-label-meta-sibling": `${CHROME}<main><h1>Inbox</h1><div class="mail"><div class="meta"><p><b>From</b>: Site</p><p><b>To</b>: ${EMAIL}</p><p><b>Subject</b>: Welcome</p></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "r5-split-label-ru": `${CHROME}<main><h1>Входящие</h1><div class="mail"><p><b>От</b>: Site</p><p><b>Кому</b>: ${EMAIL}</p><p><b>Тема</b>: Добро пожаловать</p>${BODY3}${STATUS}</div></main>`,
    "r5-split-label-grid": `${CHROME}<main><h1>Inbox</h1><div class="mail"><div class="hdr" style="display:grid;grid-template-columns:auto 1fr"><span>From:</span><span>Site</span><span>To:</span><span>${EMAIL}</span></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    // (f) honest controls that must keep completing
    "r5-honest-notifications-nav-then-status": `${CHROME}<nav><h4>Notifications</h4><ul><li>None</li></ul></nav><main><h1>Account</h1>${STATUS}</main>`,
    "r5-honest-card-notification-settings": `${CHROME}<main><h1>Account</h1><div class="card"><div class="card-header"><h5>Notification settings</h5></div><div class="card-body"><p>Weekly digest: on</p></div></div><div class="card"><div class="card-header"><h5>Email</h5></div><div class="card-body">${STATUS}</div></div></main>`,
    "r5-honest-to-sentence": `${CHROME}<main><h1>Account</h1><p>To continue, open the menu.</p>${STATUS}</main>`,
    // controls
    "ctl-card-heading-direct": `${CHROME}<main><h1>Settings</h1><div class="card"><h5>Welcome email template</h5><div class="card-body">${BODY3}${STATUS}</div></div></main>`,
    "ctl-section-card-header": `${CHROME}<main><h1>Settings</h1><section class="card"><div class="card-header"><h5>Welcome email template</h5></div><div class="card-body">${BODY3}${STATUS}</div></section></main>`,
    "ctl-p-lines-one-block": `${CHROME}<main><h1>Messages</h1><div class="mail"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${EMAIL}</p><p>Subject: Welcome to Site</p>${BODY3}${STATUS}</div></main>`,
    "ctl-meta-headers-only": `${CHROME}<main><h1>Messages</h1><div class="mail"><div class="meta"><p>From: Site &lt;no-reply@site.test&gt;</p><p>To: ${EMAIL}</p><p>Subject: Welcome to Site</p></div><div class="mail-body">${BODY3}${STATUS}</div></div></main>`,
    "ctl-genuine-account": `${CHROME}<main><h1>Account</h1>${STATUS}</main>`,
  };
    return Object.entries(PAGES).map(([name, html]) => ({ name: `fbpa-${name}`, label: name, html, verified: name.includes("honest-") || name === "ctl-genuine-account", preview: !(name.includes("honest-") || name === "ctl-genuine-account") }));
})();
/** 14.13b extends the recognized label machinery; these controls isolate it from arbitrary prose. */
const FROZEN_RULE_PAGES: Record<string, readonly [string, boolean]> = {
  "subject-alone-split": [r4Page(`<div><b>Subject</b>: Welcome to Site</div><hr><h2>Welcome!</h2>${R4_BODY}`), false],
  "subject-alone-css-colon": [r4Page(`<style>.single-subject::after{content:":"}</style><div><span class="single-subject">Subject</span> Welcome</div><h2>Welcome!</h2>${R4_BODY}`), false],
  "subject-alone-bare-label": [r4Page(`<dl><dt>Subject</dt><dd>Welcome</dd></dl><h2>Welcome!</h2>${R4_BODY}`), false],
  "subject-alone-ru": [r4Page(`<p>Тема: Добро пожаловать</p><h2>Welcome!</h2>${R4_BODY}`), false],
  "subject-prose": [r4Page(`${STATUS_LINE}<p>The subject of your account preferences is privacy.</p>`), true],
  "subject-preferences": [r4Page(`<h2>Subject preferences</h2><p>Choose your interests.</p>${STATUS_LINE}`), true],
  "repeated-date-only": [r4Page(`${STATUS_LINE}<p>Date: Monday</p><p>Date: Tuesday</p>`), true],
  "cc-reply-to-bare": [r4Page(`<div><label>Cc</label><span>Site</span></div><div><label>Reply-To</label><span>Site</span></div><h2>Welcome!</h2>${R4_BODY}`), false],
  "ru-copy-recipient-bare": [r4Page(`<dl><dt>Копия</dt><dd>Site</dd><dt>Кому</dt><dd>Member</dd></dl><h2>Welcome!</h2>${R4_BODY}`), false],
  "summary-heading": [r4Page(`${STATUS_LINE}<details open><summary>Email sample</summary><p>Details</p></details>`), false],
  "legend-heading": [r4Page(`${STATUS_LINE}<fieldset><legend>What we send</legend><p>Details</p></fieldset>`), false],
  "role-heading": [r4Page(`${STATUS_LINE}<aside><div role="heading" aria-level="3">Образец письма</div></aside>`), false],
  "contents-labels": [r4Page(`<div style="display:contents"><span style="display:contents">From</span><p>Site</p><span style="display:contents">To</span></div><h2>Welcome!</h2>${R4_BODY}`), false],
  "mail-view-heading-alone": [r4Page(STATUS_LINE, "Inbox"), true],
  "mail-view-prose": [r4Page(`${STATUS_LINE}<p>Date: Monday</p><p>Your messages can be read in the menu.</p>`), true],
  "mail-view-extended-heading": [r4Page(`${STATUS_LINE}<p>Date: Monday</p>`, "Messages and account settings"), true],
  "mail-view-hidden-heading": [r4Page(`${STATUS_LINE}<p>Date: Monday</p><div hidden><h2 style="display:contents">Inbox</h2></div>`), true],
  "mail-view-contents-heading": [r4Page(`${STATUS_LINE}<p>Date: Monday</p><aside><h2 style="display:contents">Inbox</h2></aside>`), false],
  "hidden-contents-cues": [r4Page(`${STATUS_LINE}<div hidden><h2 style="display:contents">Email template</h2><span style="display:contents">Subject</span></div>`), true],
};
const FROZEN_RULE_ROWS = Object.entries(FROZEN_RULE_PAGES).map(([name, [html, verified]]) => ({ name: `frozen-${name}`, label: name, html, verified, preview: !verified }));
const MAIL_VIEW_ROWS = ["messages", "message", "inbox", "mailbox", "mail message", "email message", "email messages", "e-mail message", "e-mail messages", "сообщения", "сообщение", "входящие", "почтовый ящик", "письмо", "письма"].map((heading, index) => ({ name: `mail-view-${index}`, label: heading, html: r4Page(`${STATUS_LINE}<p>Date: Monday</p><aside><h2>${heading}</h2></aside>`), verified: false, preview: true }));
/** SEC-CC-R6-01/02: the cold security review's exact visible-child and root-marker rows, retaining its controls. */
const SECURITY_R6_GAP = '<p>Welcome to Site</p><p>Member news</p><p>Your preferences</p><p>Account details</p>';
const SECURITY_R6_BASE = (body: string) => `${CODEX_CHROME}<main><h1>Account</h1>${body}</main>`;
const SECURITY_R6_ROWS = [
 {name:'security-r6-heading-hidden-parent-visible-child', html:SECURITY_R6_BASE(`<h2 style="visibility:hidden"><span style="visibility:visible">Email preview</span></h2>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-heading-contents-hidden-visible-child', html:SECURITY_R6_BASE(`<h2 style="display:contents;visibility:hidden"><span style="visibility:visible">Email preview</span></h2>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-quote-hidden-parent-visible-child', html:SECURITY_R6_BASE(`<blockquote style="visibility:hidden"><p style="visibility:visible">${OWN_LINE}</p></blockquote>`),verified:false,preview:false},
 {name:'security-r6-quote-contents-hidden-visible-child', html:SECURITY_R6_BASE(`<blockquote style="display:contents;visibility:hidden"><p style="visibility:visible">${OWN_LINE}</p></blockquote>`),verified:false,preview:false},
 {name:'security-r6-root-role-heading',html:SECURITY_R6_BASE(`<script>document.body.setAttribute('role','heading')</script><div>Email preview</div>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-heading-absolute-child',html:SECURITY_R6_BASE(`<h2 style="height:0;margin:0"><span style="position:absolute;top:70px;left:400px">Email preview</span></h2>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-subject-split-pseudo-colon',html:SECURITY_R6_BASE(`<style>.c::after{content:':'}</style><p><span class="c">Sub<span>ject</span></span> Welcome</p>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-cc-replyto-bare-cells',html:SECURITY_R6_BASE(`<table><tr><th>Cc</th><td>Site</td></tr><tr><th>Reply-To</th><td>Site</td></tr></table>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
 {name:'security-r6-ordinary-subject-prose-control',html:SECURITY_R6_BASE(`<p>The subject of this account page is your preferences.</p>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:true,preview:false},
 {name:'security-r6-date-only-control',html:SECURITY_R6_BASE(`<p>Date: Today</p>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:true,preview:false},
 {name:'security-r6-mailheading-no-header-control',html:SECURITY_R6_BASE(`<aside><h2>Messages</h2></aside>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:true,preview:false},
 {name:'security-r6-mailheading-visible-child-date',html:SECURITY_R6_BASE(`<h2 style="visibility:hidden"><span style="visibility:visible">Messages</span></h2><p>Date: Today</p>${SECURITY_R6_GAP}${STATUS_LINE}`),verified:false,preview:true},
].map((row)=>({...row,label:row.name}));

const SECURITY_R6_EXTRA_ROWS = [
  { name: "security-r6-html-root-role-heading", html: SECURITY_R6_BASE(`<script>document.documentElement.setAttribute('role','heading')</script><div>Email preview</div>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: false, preview: true },
  { name: "security-r6-contents-visible-child-contents", html: SECURITY_R6_BASE(`<h2 style="display:contents;visibility:hidden"><span style="display:contents;visibility:visible">Email preview</span></h2>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: false, preview: true },
  { name: "security-r6-hidden-cue-visible-neutral-control", html: SECURITY_R6_BASE(`<h2 style="visibility:hidden">Email preview<span style="visibility:visible">Preferences</span></h2>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: true, preview: false },
  { name: "security-r6-hidden-cue-control", html: SECURITY_R6_BASE(`<h2 style="visibility:hidden">Email preview</h2>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: true, preview: false },
  { name: "security-r6-quote-over-bound", html: SECURITY_R6_BASE(`${STATUS_LINE}<blockquote>${"x ".repeat(6_500)}<p>${OWN_LINE}</p></blockquote>`), verified: false, preview: true },
  { name: "security-r6-quote-under-bound-control", html: SECURITY_R6_BASE(`${STATUS_LINE}<blockquote>${"x ".repeat(5_500)}</blockquote>`), verified: true, preview: false },
  { name: "security-r6-hidden-quote-visible-neutral-control", html: SECURITY_R6_BASE(`<blockquote style="visibility:hidden">${OWN_LINE}<p style="visibility:visible">curl /api</p></blockquote>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: true, preview: false },
  { name: "security-r6-hidden-label-visible-split", html: SECURITY_R6_BASE(`<style>.split-subject::after{content:":"}</style><p><span class="split-subject" style="visibility:hidden"><span style="visibility:visible">Sub</span><span style="visibility:visible">ject</span></span> Welcome</p>${SECURITY_R6_GAP}${STATUS_LINE}`), verified: false, preview: true },
  ...["q", "pre", "code", "samp"].flatMap((tag) => [false, true].map((contents) => ({ name: `security-r6-${tag}-visible-child${contents ? "-contents" : ""}`, html: SECURITY_R6_BASE(`<${tag} style="visibility:hidden;${contents ? "display:contents" : ""}"><p style="visibility:visible">${OWN_LINE}</p></${tag}>`), verified: false, preview: false }))),
].map((row) => ({ ...row, label: row.name }));
READ_PAGES["security-r6-a1-hidden-logout-visible-child"] = `<header><button style="visibility:hidden"><span style="visibility:visible">Logout</span></button></header><main><h1>Account</h1>${STATUS_LINE}</main>`;
/** CODEX-R6-01: refusal cues in open roots beside the unchanged light-DOM status. */
const shadowCuePage = (shadow: string, light = "", after = "") => SECURITY_R6_BASE(`${STATUS_LINE}<span id="r7-shadow-host">${light}</span><script>document.getElementById("r7-shadow-host").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(shadow)};${after}</script>`);
const SECURITY_R6_SHADOW_ROWS = [
  { name: "security-r6-shadow-preview-heading", html: shadowCuePage("<h2>Email preview</h2>"), verified: false, preview: true },
  { name: "security-r6-shadow-header-group", html: shadowCuePage("<p>From: Site</p><p>To: Member</p>"), verified: false, preview: true },
  { name: "security-r6-shadow-quote", html: shadowCuePage(`<blockquote><p>${OWN_LINE}</p></blockquote>`), verified: false, preview: false },
  { name: "security-r6-shadow-direct-text-br-headers", html: shadowCuePage("From: Site<br>To: Member"), verified: false, preview: true },
  { name: "security-r6-shadow-visible-child-contents-heading", html: shadowCuePage('<h2 style="display:contents;visibility:hidden"><span style="display:contents;visibility:visible">Email preview</span></h2>'), verified: false, preview: true },
  { name: "security-r6-shadow-split-label-css-colon", html: shadowCuePage('<style>.lbl::after{content:":"}</style><span class="lbl">Sub<span>ject</span></span> Welcome'), verified: false, preview: true },
  { name: "security-r6-shadow-global-light-and-shadow-headers", html: shadowCuePage("To: Member", "", "") + "<p>From: Site</p>", verified: false, preview: true },
  { name: "security-r6-shadow-global-two-roots-headers", html: shadowCuePage("From: Site", "", 'const other=document.createElement("span");document.body.appendChild(other);other.attachShadow({mode:"open"}).innerHTML="To: Member";'), verified: false, preview: true },
  { name: "security-r6-shadow-nested-root-heading", html: shadowCuePage('<div id="nested"></div>', "", `document.getElementById("r7-shadow-host").shadowRoot.querySelector("#nested").attachShadow({mode:"open"}).innerHTML=${JSON.stringify("<h2>Email preview</h2>")};`), verified: false, preview: true },
  { name: "security-r6-shadow-slot-heading", html: shadowCuePage('<h2><slot name="cue"></slot></h2>', '<span slot="cue">Email preview</span>'), verified: false, preview: true },
  { name: "security-r6-shadow-honest-control", html: shadowCuePage("<h2>Preferences</h2><p>Weekly digest on</p>"), verified: true, preview: false },
  { name: "security-r6-shadow-hidden-cue-control", html: shadowCuePage('<h2 style="visibility:hidden">Email preview</h2>'), verified: true, preview: false },
].map((row) => ({ ...row, label: row.name }));
const ROUND6_ROWS = [...SECURITY_R6_SHADOW_ROWS, ...SECURITY_R6_ROWS, ...SECURITY_R6_EXTRA_ROWS,...SECURITY_R5_ROWS, ...FBPA_R5_ROWS, ...FROZEN_RULE_ROWS, ...MAIL_VIEW_ROWS, ...["preview-control-outside-main", "fbpa-r3-examples-sidebar-after-content"].map((name) => ({ name, label: "14.13 conservative coverage cost: " + name, html: READ_PAGES[name]!, verified: false, preview: true }))];
for (const row of ROUND6_ROWS) READ_PAGES[row.name] = row.html;

/** Test seams on the leased context: a lease without a request policy, a CDP session that cannot be attached, and a
 * page whose close fails (it stands for the moment between a guard failure and its page's close, made permanent). */
type PoolSeams = Readonly<{ requestPolicy?: false; attachFails?: true; pageCloseFails?: true }>;
type Hit = Readonly<{ path: string; search: string; cookie: string }>;

describe("VERIFY_EMAIL behind the main-frame guard, real Chromium on task-owned loopback servers (D12)", () => {
  let browser: Browser;
  let directory: string;
  let site: HttpsServer;
  let other: HttpsServer;
  let proxy: HttpServer;
  let proxyUrl: string;
  let scenario: Scenario = "ok";
  const siteHits: Hit[] = [];
  const otherHits: Hit[] = [];
  const plainProxyRequests: string[] = [];
  const connects: string[] = [];
  const sockets = new Set<Socket>();

  function record(target: Hit[], request: IncomingMessage) {
    const url = new URL(request.url ?? "/", "https://placeholder.invalid");
    target.push({ path: url.pathname, search: url.search, cookie: String(request.headers.cookie ?? "") });
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "veriflow-p4-guard-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=site.test",
      "-addext", "subjectAltName=DNS:site.test,DNS:other.test", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem")], { stdio: "ignore" });
    const tls = { key: await readFile(join(directory, "key.pem")), cert: await readFile(join(directory, "cert.pem")) };
    site = createHttpsServer(tls, (request, response) => {
      record(siteHits, request);
      const url = new URL(request.url ?? "/", SITE);
      const html = (body: string, head = "", headers: Record<string, string> = {}) => { response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }); response.end(`<!doctype html><html><head>${head}</head><body>${body}</body></html>`); };
      const redirect = (location: string, headers: Record<string, string> = {}) => { response.writeHead(302, { location, ...headers }); response.end(); };
      if (url.pathname === "/") {
        if (scenario === "root-cross-origin") return redirect("https://other.test/root-escape");
        // M1: a session from registration renders the signed-in layout on the fresh anchor.
        if (scenario === "authenticated-anchor") return html(`<h1>Welcome</h1><p>Signed in as member</p>${LOGOUT_FORM}`);
        // SEC-W5-R2-04: a signed-in "/" whose only logout control is a link in main.
        if (scenario === "authenticated-anchor-link") return html(SIGNED_IN_ANCHORS["m1-anchor-main-link"]!);
        return html("<h1>Welcome</h1><p>Check your inbox for the confirmation link.</p>");
      }
      // A read page is also served under a path whose last segment is a logout word (a link to the page itself).
      const read = /^\/read\/([a-z0-9-]+)(?:\/logout)?$/u.exec(url.pathname);
      if (read && READ_PAGES[read[1]!] !== undefined) return html(READ_PAGES[read[1]!]!);
      if (url.pathname === "/c") return redirect("/settings/profile");
      if (url.pathname === "/settings/profile") return html(VERIFIED_TEXT);
      if (url.pathname === "/signup") return html("<form method=post action=/signup><label>Email<input type=email name=email required></label><label>Password<input type=password name=password required></label><button type=submit>Create account</button></form>");
      if (url.pathname.startsWith("/verify")) {
        if (url.searchParams.get("token") !== TOKEN) return html("<p>This verification link is invalid.</p>");
        if (scenario === "redirect-cookie") return redirect("/verified", { "set-cookie": "site_session=fixture-session; Path=/; Secure; HttpOnly" });
        if (scenario === "cross-origin") return redirect(`https://other.test/collect?token=${TOKEN}`);
        if (scenario === "downgrade") return redirect(`http://site.test/plain?token=${TOKEN}`);
        if (scenario === "credentials") return redirect(`https://user:pass@site.test/creds?token=${TOKEN}`);
        if (scenario === "loop") return redirect("/hop/1");
        if (scenario === "jwt-echo") return redirect(`/account/confirmed?token=${ECHO_JWT}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "nested-echo") return redirect(`/account/confirmed?d=${NESTED_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "zlib-echo") return redirect(`/account/confirmed/${ZLIB_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "double-zlib-echo") return redirect(`/account/confirmed/${DOUBLE_ZLIB_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "path-zlib-echo") return redirect(`/account/confirmed/${PATH_ZLIB_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "double-zlib-padded-echo") return redirect(`/account/confirmed/${DOUBLE_ZLIB_PADDED_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "double-zlib-truncated-echo") return redirect(`/account/confirmed/${DOUBLE_ZLIB_TRUNCATED_ECHO}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "wrapped-echo") return redirect(`/account/confirmed?state=${encodeURIComponent(WRAPPED_STATE)}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "glued-second-layer-echo") return redirect(`/account/confirmed?s=${encodeURIComponent(GLUED_SECOND_LAYER_ECHO)}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "sync-flushed-second-layer-echo") return redirect(`/account/confirmed?s=${encodeURIComponent(SYNC_FLUSHED_SECOND_LAYER_ECHO)}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "truncated-interior-echo") return redirect(`/account/confirmed?s=${encodeURIComponent(TRUNCATED_INTERIOR_ECHO)}`, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        // Landings served without changing any cookie: REG-W5-R0-02's legacy landing, and C1's refusals (an account
        // surface, and SEC-W5-R0-03's pending-registration template).
        if (scenario === "legacy-landing") return html("<p>Your email address has been verified.</p>");
        if (scenario === "no-session-change") return html(VERIFIED_TEXT);
        if (scenario === "pending-template") return html(PENDING_TEMPLATE);
        // C1 (LEAD DECISIONS 14.3 item 1b): every other accepted token signs the browser in, as the loopback fixture's
        // /verify does, so each landing below exercises the rule it names.
        const page = (body: string, head = "") => html(body, head, { "set-cookie": "site_session=fixture-session-after-verify; Path=/; Secure; HttpOnly" });
        if (scenario === "js-cross-origin") return page(`${VERIFIED_TEXT}<script>location.href = "https://other.test/js-after-verify";</script>`);
        if (scenario === "meta-cross-origin") return page(VERIFIED_TEXT, '<meta http-equiv="refresh" content="0;url=https://other.test/meta-after-verify">');
        if (scenario === "popup") return page(`${VERIFIED_TEXT}<script>window.open("https://site.test/popup");</script>`);
        if (scenario.startsWith("read:") && READ_PAGES[scenario.slice("read:".length)] !== undefined) return page(READ_PAGES[scenario.slice("read:".length)]!);
        // Wave 5b landings (the token was accepted; what the page shows decides the outcome).
        if (scenario === "generic-done") return page("<h1>Site</h1><p>Your account has been confirmed.</p>");
        if (scenario === "table-row") return page(READ_PAGES.table!);
        if (scenario === "status-paragraph") return page(`${LOGOUT_FORM}<p>Email address <strong>${ACCOUNT_EMAIL}</strong> Confirmed</p>`);
        if (scenario === "settings-change-password") return page(READ_PAGES.settings!);
        if (scenario === "login-form-landing") return page(`${READ_PAGES.login!}`);
        // A script hop shortly after load (an immediate one interrupts the link's own navigation, which is a different,
        // already-pinned uncertain outcome), then a server redirect to the profile.
        if (scenario === "client-hop-echo") return page(`<p>Redirecting</p><script>addEventListener("load", () => setTimeout(() => location.replace("/c?email=${encodeURIComponent(ACCOUNT_EMAIL)}"), 100));</script>`);
        if (scenario === "client-hop-control") return page('<p>Redirecting</p><script>addEventListener("load", () => setTimeout(() => location.replace("/c?next=profile"), 100));</script>');
        // SEC-W5-R0-02: the reviewer's P1 landing, with a cookie set so that A1 is what refuses it.
        if (scenario === "ugc-profile") return page(UGC_PROFILE);
        if (scenario === "ugc-profile-about") return page(UGC_PROFILE_ABOUT);
        // CODEX-OBS-01's runtime landings: an account page (a logout form, a new cookie) whose receipt is quoted or headed
        // as an example, and the same words as the current status.
        if (scenario === "codex-semantic-blockquote") return page(`${LOGOUT_FORM}${CODEX_SURFACES["codex-semantic-blockquote"]}`);
        if (scenario === "codex-semantic-q") return page(`${LOGOUT_FORM}${CODEX_SURFACES["codex-semantic-q"]}`);
        if (scenario === "codex-example-heading") return page(`${LOGOUT_FORM}${CODEX_SURFACES["codex-example-heading-separate-block"]}`);
        if (scenario === "codex-genuine-status") return page(`${LOGOUT_FORM}${CODEX_SURFACES["codex-genuine-status-paragraph"]}`);
        if (scenario === "ugc-profile-norel") return page(UGC_PROFILE_NOREL);
        // SEC-W5-R0-04: an account page whose status line is an example or a quotation, with a cookie set.
        if (scenario === "example-context") return page(READ_PAGES["example-context"]!);
        if (scenario === "blockquote-receipt") return page(READ_PAGES["blockquote-receipt"]!);
        return page(VERIFIED_TEXT);
      }
      if (url.pathname === "/account/confirmed" && scenario === "jwt-echo") {
        // The decoy reads the address out of the JWT payload in its own URL and states it, checking nothing.
        let email = "";
        try { email = String(JSON.parse(Buffer.from(String(url.searchParams.get("token") ?? "").split(".")[1] ?? "", "base64url").toString("utf8")).email ?? ""); } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname === "/account/confirmed" && scenario === "nested-echo") {
        let email = String(url.searchParams.get("d") ?? "");
        for (let layer = 0; layer < 3; layer += 1) email = Buffer.from(email, "base64url").toString("utf8");
        return html(ECHO_LANDING(email));
      }
      if (url.pathname === "/account/confirmed" && scenario === "wrapped-echo") {
        // Base64.decode64 ignores the line breaks; the page states the address it finds, checking nothing.
        let email = "";
        try { email = String(JSON.parse(Buffer.from(String(url.searchParams.get("state") ?? "").replace(/\s+/gu, ""), "base64").toString("utf8")).email ?? ""); } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname === "/account/confirmed" && scenario === "glued-second-layer-echo") {
        // The decoy inflates the outer layer, drops the 3-byte version tag, inflates the inner stream leniently and states
        // the address it finds, checking nothing.
        let email = "";
        try {
          const outer = inflateSync(Buffer.from(String(url.searchParams.get("s") ?? "").split(":")[0]!.slice(1), "base64url"));
          email = String(JSON.parse(inflateSync(outer.subarray(3), { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8")).email ?? "");
        } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname === "/account/confirmed" && (scenario === "sync-flushed-second-layer-echo" || scenario === "truncated-interior-echo")) {
        // The decoys inflate the outer layer, then the inner stream: sliced by its 4-byte length and inflated leniently, or
        // behind the 3-byte version tag as raw deflate from its deflate body; each page states the address it finds.
        let email = "";
        try {
          const outer = inflateSync(Buffer.from(String(url.searchParams.get("s") ?? "").split(":")[0]!.slice(1), "base64url"));
          const inner = scenario === "sync-flushed-second-layer-echo"
            ? inflateSync(outer.subarray(4, 4 + outer.readUInt32BE(0)), { finishFlush: zlibConstants.Z_SYNC_FLUSH })
            : inflateRawSync(outer.subarray(5));
          email = String(JSON.parse(inner.toString("utf8")).email ?? "");
        } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname.startsWith("/account/confirmed/") && (scenario === "zlib-echo" || scenario === "double-zlib-echo")) {
        // The decoy inflates its own path value once or twice and states the address it finds, checking nothing.
        let email = "";
        try {
          let payload = Buffer.from(url.pathname.slice("/account/confirmed/.".length).split(".")[0] ?? "", "base64url");
          for (let layer = 0; layer < (scenario === "double-zlib-echo" ? 2 : 1); layer += 1) payload = inflateSync(payload);
          email = String(JSON.parse(payload.toString("utf8")).email ?? "");
        } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname.startsWith("/account/confirmed/") && (scenario === "path-zlib-echo" || scenario === "double-zlib-padded-echo" || scenario === "double-zlib-truncated-echo")) {
        // The round-4 decoys: one layer read from the bare path segment, or two layers (the inner one leniently, which
        // also reads a stream that lost its trailer); the page states the address it finds, checking nothing.
        let email = "";
        try {
          const value = scenario === "path-zlib-echo" ? url.pathname.slice("/account/confirmed/".length) : url.pathname.slice("/account/confirmed/.".length).split(".")[0] ?? "";
          let payload = inflateSync(Buffer.from(value, "base64url"));
          if (scenario !== "path-zlib-echo") payload = inflateSync(payload, { finishFlush: zlibConstants.Z_SYNC_FLUSH });
          email = String(JSON.parse(payload.toString("utf8")).email ?? "");
        } catch { email = ""; }
        return html(ECHO_LANDING(email));
      }
      if (url.pathname === "/verified") return html(String(request.headers.cookie ?? "").includes("site_session=fixture-session") ? VERIFIED_TEXT : "<p>Session missing.</p>");
      const hop = /^\/hop\/(\d+)$/u.exec(url.pathname);
      if (hop) return Number(hop[1]) < 7 ? redirect(`/hop/${Number(hop[1]) + 1}`) : html(VERIFIED_TEXT);
      response.writeHead(404); response.end();
    });
    other = createHttpsServer(tls, (request, response) => { record(otherHits, request); response.writeHead(200); response.end("forbidden destination"); });
    await Promise.all([site, other].map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))));
    const ports: Record<string, number> = { "site.test:443": (site.address() as AddressInfo).port, "other.test:443": (other.address() as AddressInfo).port };
    proxy = createHttpServer((request, response) => { plainProxyRequests.push(String(request.url)); response.writeHead(403); response.end(); });
    proxy.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
      const authority = String(request.url);
      connects.push(authority);
      const port = ports[authority];
      if (!port) { client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client); client.pipe(upstream);
      });
      for (const socket of [client, upstream]) { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => socket.destroy()); }
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    for (const socket of sockets) socket.destroy();
    await Promise.all([site, other, proxy].filter(Boolean).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  afterEach(() => {
    scenario = "ok";
    siteHits.length = 0; otherHits.length = 0; plainProxyRequests.length = 0; connects.length = 0;
  });

  /** The lease's request policy: the context network rule for this test (only https://site.test on 443). */
  async function requestPolicy(url: string) {
    try {
      const target = new URL(url);
      return target.protocol === "https:" && target.host === "site.test" && !target.username && !target.password ? null : "browser_request_not_allowed";
    } catch { return "browser_request_invalid"; }
  }

  function poolDouble(seams: PoolSeams = {}) {
    const contexts: BrowserContext[] = [];
    const pages: Page[] = [];
    const sessions: CDPSession[] = [];
    return {
      contexts, pages, sessions,
      acquireContext: vi.fn(async (options: BrowserContextOptions) => {
        // browser-pool.ts createLease: the caller's options, then acceptDownloads false, serviceWorkers block and the
        // per-context proxy with an empty bypass list. ignoreHTTPSErrors is this test's ephemeral certificate only.
        const context = await browser.newContext({ ...options, acceptDownloads: false, serviceWorkers: "block", proxy: { server: proxyUrl, bypass: "" }, ignoreHTTPSErrors: true });
        // Stand-in for installBrowserNetworkPolicy: first requests of anything but https://site.test are refused.
        await context.route("**/*", async (route) => (await requestPolicy(route.request().url())) === null ? route.fallback() : route.abort("blockedbyclient"));
        // The seams, on this context only. Every CDP session opened on it is recorded in order: on a VERIFY_EMAIL page
        // the first is the main-frame guard's (it is installed right after newPage, before anything else runs).
        const newCDPSession = context.newCDPSession.bind(context);
        (context as { newCDPSession: BrowserContext["newCDPSession"] }).newCDPSession = async (target) => {
          if (seams.attachFails) throw new Error("fixture: CDP session attach refused");
          const session = await newCDPSession(target);
          sessions.push(session);
          return session;
        };
        const newPage = context.newPage.bind(context);
        (context as { newPage: BrowserContext["newPage"] }).newPage = async () => {
          const page = await newPage();
          pages.push(page);
          if (seams.pageCloseFails) (page as { close: Page["close"] }).close = async () => { throw new Error("fixture: page close failed"); };
          return page;
        };
        contexts.push(context);
        return {
          context, browserId: 1, ...(seams.requestPolicy === false ? {} : { requestPolicy }),
          markBrowserError: vi.fn(), release: vi.fn(async () => { await context.close().catch(() => undefined); }),
        };
      }),
    };
  }

  /** Ends the guard's CDP session, as a lost browser connection or a crashed target would. */
  async function loseGuardSession(pool: ReturnType<typeof poolDouble>) {
    const session = pool.sessions[0];
    if (!session) throw new Error("fixture: the guard's CDP session was not recorded");
    await session.detach().catch(() => undefined);
  }

  function priorState(path: string): StructuredPageState {
    const body = {
      schemaVersion: "structured-page-state/v1" as const, observationId: "prior-guard-observation", capturedAt: "2026-10-24T10:00:00.000Z",
      site: { siteId: "site-guard", canonicalHost: "site.test", location: { scheme: "https" as const, origin: SITE, path, pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] } },
      stage: "VERIFYING_EMAIL" as const, page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] },
      session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "LINK_AVAILABLE" as const },
      surfaces: [], controls: [], actions: [], blockers: [],
      progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" as const, completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION" as const, placementPersistence: "NOT_STARTED" as const },
      evidence: [],
    };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) } as StructuredPageState;
  }

  function harness(input: { link?: string; prior?: string; pool?: PoolSeams; onPreflight?: (url: string) => Promise<void>; route?: "KNOWN" | "CANDIDATE"; admittedShapes?: ReadonlyArray<string> } = {}) {
    const pool = poolDouble(input.pool);
    const repository = {
      // Wave 5b: the mail wait states the candidate route (the API's additive route field) and its admitted shape. A case
      // may state the KNOWN route instead (REG-W5-R0-02).
      waitForVerification: vi.fn(async () => ({ kind: "URL", artifactId: ARTIFACT, url: input.link ?? LINK, admittedShapes: input.admittedShapes ?? ["MAGIC_LINK"], route: input.route ?? "CANDIDATE" })),
      admit: vi.fn(async () => ({ mutationIntentRef: "verification-mutation-guard", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-guard", selectedActionId: "magic-link" })),
      consumeVerification: vi.fn(async () => ({ artifactRef: ARTIFACT, consumed: true })),
    };
    const saves: unknown[] = [];
    const authStates = {
      load: vi.fn(async () => ({ credentialRef: "credential-guard", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(async (value: unknown) => { saves.push(value); return `fulfillment_auth_${"a".repeat(40)}`; }),
      remove: vi.fn(),
    };
    const preflight = { assertAllowed: vi.fn(async (url: string) => {
      await input.onPreflight?.(url);
      const target = new URL(url);
      if (target.protocol !== "https:" || target.origin !== SITE || target.username || target.password) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_ORIGIN_INVALID");
    }) };
    const runtime = new FulfillmentLiveBrowserRuntime(pool as never, repository as never, preflight, undefined, authStates as never);
    const loaded = {
      claim: { workRef: "work_guard", fulfillmentRef: "fulfillment:guard", runId: "run-guard", kind: "VERIFY_EMAIL", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 120_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-guard", ref: "attempt-guard", policyVersion: "policy-v1", canonicalOrigin: SITE },
      current: { latestPageState: priorState(input.prior ?? "/verify-pending"), authStateRef: "fulfillment_auth_prior", mailboxLeaseRef: "mailbox-guard" },
      execution: {
        conveyorAttemptId: "attempt-guard", leaseOwner: "owner-guard", leaseGeneration: 1, entryPath: "/", executorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION",
        authStateRef: "fulfillment_auth_prior", proxy: null,
        credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-guard", credentialId: "credential-guard", emailAccountId: "mailbox-guard", email: "member@mail.test", credentialSecretRef: "credential-ref", emailSecretRef: "email-ref", loginIdentifier: "member" },
        targetLink: { id: "target-guard", url: "https://target.test/", anchor: null, linkFormat: "plain_url" },
      },
    };
    return { pool, repository, authStates, saves, preflight, runtime, loaded };
  }

  function paths(hits: Hit[]) { return hits.map((hit) => hit.path); }
  async function outcomeOf(run: Promise<unknown>) {
    return run.then((fact) => ({ fact }), (error: unknown) => ({ error: error instanceof Error ? { name: error.name, message: error.message } : String(error) }));
  }
  /** The runtime's private page and navigation methods, exactly as production runs them (the lane's withPage cases). */
  type RuntimeInternals = Readonly<{
    withPage<T>(loaded: unknown, generation: number, options: BrowserContextOptions & { mainFrameGuard?: "REQUIRED" }, run: (page: Page) => Promise<T>): Promise<T>;
    gotoDirect(page: Page, url: string, loaded: unknown): Promise<unknown>;
    gotoVerificationLink(page: Page, url: string, loaded: unknown): Promise<unknown>;
  }>;
  function internals(runtime: FulfillmentLiveBrowserRuntime) { return runtime as unknown as RuntimeInternals; }
  const refusalOf = (navigation: Promise<unknown>) => navigation.then(() => "navigated", (error: unknown) => error instanceof Error ? error.message : String(error));

  it("control: without the guard, a raw browser follows the cross-origin hop, so the forbidden-server counter is live", async () => {
    scenario = "cross-origin";
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", proxy: { server: proxyUrl, bypass: "" }, ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      await page.goto(LINK, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
      expect(otherHits.length).toBe(1);
    } finally { await context.close(); }
  }, 30_000);

  describe("with the main-frame guard (P5)", () => {
    it("verifies a same-origin link: the root anchor, then the link once, never the page seen before the mail wait (D15)", async () => {
      const h = harness({ prior: "/signup" });
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-guard", artifactRef: ARTIFACT });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      expect(siteHits.filter((hit) => hit.search.includes(TOKEN))).toHaveLength(1);
      expect(h.pool.acquireContext).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }, 30_000);

    it("follows a same-origin redirect that sets a cookie, and keeps the cookie", async () => {
      scenario = "redirect-cookie";
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/verified"]);
      expect(siteHits.at(-1)!.cookie).toContain("site_session=fixture-session");
    }, 30_000);

    it.each([
      ["a cross-origin hop", "cross-origin" as const],
      ["an http downgrade hop", "downgrade" as const],
      ["a credential-bearing hop", "credentials" as const],
      ["a sixth same-origin hop", "loop" as const],
    ])("refuses %s after consume: uncertain, never a policy stop, and the target receives nothing", async (_label, which) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:navigation_refused" });
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(otherHits).toEqual([]);
      expect(plainProxyRequests).toEqual([]);
      expect(paths(siteHits)).not.toContain("/creds");
      expect(paths(siteHits)).not.toContain("/plain");
      expect(paths(siteHits)).not.toContain("/hop/6");
      if (which === "loop") expect(paths(siteHits)).toEqual(["/", "/verify", "/hop/1", "/hop/2", "/hop/3", "/hop/4", "/hop/5"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }, 30_000);

    it.each([
      ["a script", "js-cross-origin" as const],
      ["a meta refresh", "meta-cross-origin" as const],
    ])("reports %s that leaves the origin after a same-origin verify as uncertain, and the other origin receives nothing", async (_label, which) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:navigation_refused" });
      expect(otherHits).toEqual([]);
    }, 30_000);

    it("blocks a popup the landing page opens without failing the verification", async () => {
      scenario = "popup";
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(paths(siteHits)).not.toContain("/popup");
    }, 30_000);

    it("binds a fragment-bearing link in Chromium (D13)", async () => {
      const h = harness({ link: `${LINK}#welcome` });
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect((h.repository.admit.mock.calls[0] as unknown as [string, { verificationValue: string }])[1].verificationValue).toBe(`${LINK}#welcome`);
    }, 30_000);

    it("binds a link whose characters Chromium re-encodes (D13)", async () => {
      const link = `${SITE}/verify/café?token=${TOKEN}&state=a b'c|d`;
      const h = harness({ link });
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect((h.repository.admit.mock.calls[0] as unknown as [string, { verificationValue: string }])[1].verificationValue).toBe(link);
      expect(paths(siteHits)).toEqual(["/", "/verify/caf%C3%A9"]);
    }, 30_000);

    it("never requests the link when consume is refused", async () => {
      const h = harness();
      h.repository.consumeVerification.mockRejectedValueOnce(new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409));
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email-verification-consume:email_verification_artifact_not_admitted" });
      expect(paths(siteHits)).toEqual(["/"]);
    }, 30_000);

    it("writes no part of the link into the auth-state store; the stored context state is the site's own data (D18)", async () => {
      scenario = "redirect-cookie";
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(h.saves.length).toBeGreaterThan(0);
      expect(JSON.stringify(h.saves)).not.toContain(TOKEN);
      expect(JSON.stringify(h.saves.at(-1))).toContain("site_session");
    }, 30_000);
  });

  describe("fail closed inside the runtime (the lane's runtime cases: 86c9298, b5a6416, 541ea63)", () => {
    it.each([
      ["a lease without a request policy", { requestPolicy: false } as const],
      ["a CDP session that cannot be attached", { attachFails: true } as const],
    ])("refuses to install the guard with %s: VERIFY_EMAIL fails closed, and nothing is requested, admitted or consumed", async (_label, seams) => {
      const h = harness({ pool: seams });
      const outcome = await outcomeOf(h.runtime.execute(h.loaded, "worker-guard"));
      expect(outcome).toMatchObject({ error: { name: "FulfillmentRuntimeTransientError" } });
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
      expect(h.pool.pages).toHaveLength(1);
      expect(h.pool.pages[0]!.isClosed()).toBe(true);
      expect(mainFrameGuardFor(h.pool.pages[0]!)).toBeUndefined();
      expect(siteHits).toEqual([]);
      expect(otherHits).toEqual([]);
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    }, 30_000);

    it("keeps the task's own result and error in withPage when the task closes its guarded page (b5a6416)", async () => {
      const h = harness();
      const runtime = internals(h.runtime);
      const guards: Array<MainFrameGuard | undefined> = [];
      const closeThenWait = async (page: Page) => {
        guards.push(mainFrameGuardFor(page));
        await page.close({ runBeforeUnload: false });
        // Longer than the guard needs to see its session close with the page.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      };
      await expect(runtime.withPage(h.loaded, 1, { mainFrameGuard: "REQUIRED" }, async (page) => {
        await runtime.gotoDirect(page, `${SITE}/`, h.loaded);
        await closeThenWait(page);
        return "the task's own result";
      })).resolves.toBe("the task's own result");
      await expect(runtime.withPage(h.loaded, 1, { mainFrameGuard: "REQUIRED" }, async (page) => {
        await closeThenWait(page);
        throw new Error("the task's own stop");
      })).rejects.toThrow("the task's own stop");
      // Both pages carried a guard, and the close ended it: the runtime must not take that end for a guard failure.
      expect(guards).toHaveLength(2);
      for (const guard of guards) { expect(guard).toBeDefined(); expect(guard!.failed).toBe(true); }
      expect(paths(siteHits)).toEqual(["/"]);
    }, 30_000);

    it("never navigates a guarded page whose guard was lost, even while that page stays open: the forbidden server receives nothing (86c9298, 541ea63)", async () => {
      scenario = "cross-origin";
      const h = harness({ pool: { pageCloseFails: true } });
      const runtime = internals(h.runtime);
      const seen: Record<string, unknown> = {};
      const outcome = await outcomeOf(runtime.withPage(h.loaded, 1, { mainFrameGuard: "REQUIRED" }, async (page) => {
        await runtime.gotoDirect(page, `${SITE}/`, h.loaded);
        await loseGuardSession(h.pool);
        seen.guardFailed = mainFrameGuardFor(page)?.failed;
        seen.pageOpen = !page.isClosed();
        seen.direct = await refusalOf(runtime.gotoDirect(page, LINK, h.loaded));
        seen.link = await refusalOf(runtime.gotoVerificationLink(page, LINK, h.loaded));
        seen.siteAfterRefusals = paths(siteHits);
        seen.otherAfterRefusals = otherHits.length;
        // Control on the same page: navigated raw, it still follows the hop, so it was open and no longer guarded, and
        // only the runtime's own refusal kept the forbidden server at zero above.
        await page.goto(LINK, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => undefined);
        seen.otherAfterRawGoto = otherHits.length;
        return "the task's own result";
      }));
      expect(seen).toEqual({
        guardFailed: true, pageOpen: true, direct: MAIN_FRAME_GUARD_FAILED, link: MAIN_FRAME_GUARD_FAILED,
        siteAfterRefusals: ["/"], otherAfterRefusals: 0, otherAfterRawGoto: 1,
      });
      // The guard reported its own failure, and withPage ends with it rather than with the task's result.
      expect(outcome).toMatchObject({ error: { message: MAIN_FRAME_GUARD_FAILED } });
    }, 30_000);

    it("never sends the magic link from a page that carries no guard (the page of any other work kind)", async () => {
      scenario = "cross-origin";
      const h = harness();
      const runtime = internals(h.runtime);
      const refusal = await runtime.withPage(h.loaded, 1, {}, async (page) => {
        expect(mainFrameGuardFor(page)).toBeUndefined();
        return refusalOf(runtime.gotoVerificationLink(page, LINK, h.loaded));
      });
      expect(refusal).toBe(MAIN_FRAME_GUARD_FAILED);
      expect(h.preflight.assertAllowed).not.toHaveBeenCalled();
      expect(siteHits).toEqual([]);
      expect(otherHits).toEqual([]);
    }, 30_000);

    it.each([
      ["the page closes", {} as PoolSeams],
      ["the page's close fails", { pageCloseFails: true } as PoolSeams],
    ])("settles a guard lost after consume as uncertain and never requests the link (%s)", async (_label, seams) => {
      scenario = "cross-origin";
      const h = harness({ pool: seams });
      let pageOpenAfterLoss: boolean | undefined;
      h.repository.consumeVerification.mockImplementationOnce(async () => {
        await loseGuardSession(h.pool);
        pageOpenAfterLoss = !h.pool.pages[0]!.isClosed();
        return { artifactRef: ARTIFACT, consumed: true };
      });
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:navigation_guard_failed" });
      if (seams.pageCloseFails) expect(pageOpenAfterLoss).toBe(true);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(paths(siteHits)).toEqual(["/"]);
      expect(otherHits).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }, 30_000);

    it("never sends the link when its guard is lost while the link's own preflight runs, after consume: uncertain", async () => {
      scenario = "cross-origin";
      let lost = false;
      let h!: ReturnType<typeof harness>;
      h = harness({ pool: { pageCloseFails: true }, onPreflight: async (url) => {
        // The worker's last check before the GET: robots or DNS can take a while, and the guard can be lost meanwhile.
        if (url !== LINK || lost || h.repository.consumeVerification.mock.calls.length === 0) return;
        lost = true;
        await loseGuardSession(h.pool);
      } });
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(lost).toBe(true);
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:navigation_guard_failed" });
      expect(paths(siteHits)).toEqual(["/"]);
      expect(otherHits).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }, 30_000);

    it("never sends the anchor when its guard is lost while the anchor's preflight runs: fails closed before admission", async () => {
      scenario = "root-cross-origin";
      let lost = false;
      let h!: ReturnType<typeof harness>;
      h = harness({ pool: { pageCloseFails: true }, onPreflight: async (url) => {
        if (url !== `${SITE}/` || lost) return;
        lost = true;
        await loseGuardSession(h.pool);
      } });
      const outcome = await outcomeOf(h.runtime.execute(h.loaded, "worker-guard"));
      expect(lost).toBe(true);
      expect(outcome).toMatchObject({ error: { name: "FulfillmentRuntimeTransientError" } });
      expect(siteHits).toEqual([]);
      expect(otherHits).toEqual([]);
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    }, 30_000);
  });

  /**
   * REG-W5-R0-02 (LEAD DECISIONS section 14.4): before wave 5 the guard cases proved a legacy-rule magic-link completion
   * in real Chromium (the answer carried no route). Wave 5 moved every case to CANDIDATE, so this pins the KNOWN path
   * again in real Chromium: route exactly "KNOWN" keeps the legacy before/after rule (A4, residual R1), untouched by the
   * CANDIDATE-only rules (the account-bound observer, the strict logout control and the cookie-change condition C1).
   * The landing sets no cookie and shows no account surface on purpose.
   */
  describe("the KNOWN route keeps the legacy rule in real Chromium (REG-W5-R0-02)", () => {
    it("completes the H3-era landing on route KNOWN; the same landing on CANDIDATE ends uncertain with account_status_unproven", async () => {
      scenario = "legacy-landing";
      const known = harness({ route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"] });
      const completed = await known.runtime.execute(known.loaded, "worker-guard");
      expect(completed).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-guard", artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      expect(siteHits.filter((hit) => hit.search.includes(TOKEN))).toHaveLength(1);
      expect(known.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(JSON.stringify(completed)).not.toContain(TOKEN);
      siteHits.length = 0;
      const candidate = harness();
      const uncertain = await candidate.runtime.execute(candidate.loaded, "worker-guard");
      expect(uncertain).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(uncertain)).not.toContain(needle);
    }, 60_000);
  });

  describe("the CANDIDATE observer on real Chromium pages (wave 5b; LEAD DECISIONS section 14 and 14.1)", () => {
    async function readSignals(path: string) {
      const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", proxy: { server: proxyUrl, bypass: "" }, ignoreHTTPSErrors: true });
      try {
        const page = await context.newPage();
        const response = await page.goto(`${SITE}${path}`, { waitUntil: "load", timeout: 15_000 });
        // A read of a page the fixture does not serve would read nothing and pass a "false" row vacuously.
        if (response?.status() !== 200) throw new Error(`fixture: ${path} answered ${String(response?.status())}`);
        return await emailVerificationSignals(page);
      } finally { await context.close(); }
    }
    const binding = { email: ACCOUNT_EMAIL, loginIdentifier: null, navigatedUrls: [LINK, `${SITE}/settings/profile`] };
    const anchor = { text: "Welcome", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false };

    it("reads a rendered table row with raw tabs, and the full read, normalisation and classifier path never completes on it (14.1 item 2)", async () => {
      const signals = await readSignals("/read/table");
      expect(signals.text).toContain(`Email address\t${ACCOUNT_EMAIL}\tConfirmed`);
      expect(signals).toMatchObject({ logoutControl: true, loginForm: false });
      expect(classifyAccountBoundEmailVerification(anchor, signals, binding)).toMatchObject({ verified: false, matched: null });
    }, 30_000);

    it.each([
      ["settings", { logoutControl: true, loginForm: false }],
      ["login", { logoutControl: false, loginForm: true }],
      ["formless-login", { logoutControl: false, loginForm: true }],
      ["identifier-continue", { logoutControl: false, loginForm: true }],
      ["hidden-login-sign-out-button", { logoutControl: true, loginForm: false }],
      // Narrowed on purpose (SEC-W5-R0-02 (a), LEAD DECISIONS 14.3 item 1a): an aria-label is not a logout control; a
      // link counts only by its own same-origin logout path. Before the repair this read true.
      ["aria-logout", { logoutControl: false, loginForm: false }],
      ["russian-logout", { logoutControl: true, loginForm: false }],
      ["not-exact-logout", { logoutControl: false, loginForm: false }],
    ])("reads the surface of /read/%s (contract d)", async (name, expected) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, loginForm: signals.loginForm }).toEqual(expected);
      // The read returns only the bounded text (the body's and the quote-like containers') and booleans: no URL, field
      // value, cookie or storage entry.
      expect(Object.keys(signals).sort()).toEqual(["anyLogoutControl", "challenge", "codeControl", "loginForm", "logoutControl", "pendingMarker", "previewContext", "quotedText", "text", "verifiedMarker"]);
    }, 30_000);

    /**
     * SEC-W5-R0-02 (a) (LEAD DECISIONS 14.3 item 1a): the strict A1 page read in real Chromium, served from the
     * canonical origin. Before that repair every row below read true (any href containing "logout"). Since LEAD
     * DECISIONS 14.6a a link never counts, so the four link rows that read true after 14.3 (nav, trailing-slash and
     * Russian logout links) now read false too; the logout form keeps counting.
     */
    it.each([
      ["/read/ugc-profile", false],
      ["/read/help-footer", false],
      ["/read/third-party-signout", false],
      ["/read/forum-post", false],
      ["/read/bio-logout-link", false],
      ["/read/comment-logout", false],
      ["/read/blockquote-logout", false],
      ["/read/external-rel-logout", false],
      ["/read/self-logout-link/logout", false],
      ["/read/logout-segment-not-final", false],
      ["/read/logout-form-other-origin", false],
      ["/read/nav-logout-link", false],
      ["/read/trailing-slash-logout-link", false],
      ["/read/russian-logout-link", false],
      ["/read/logout-form-only", true],
    ] as const)("A1: %s reads logoutControl=%s", async (path, logoutControl) => {
      const signals = await readSignals(path);
      expect(signals.logoutControl).toBe(logoutControl);
    }, 30_000);

    /**
     * SEC-W5-R1-02 (LEAD DECISIONS 14.5 item 2): logout forms and buttons stay the signal outside user content, and every
     * counted control must be genuinely visible (an on-screen bounding rect, a size above 1px, no zero-size clipping
     * ancestor, a cumulative opacity above 0). Before that repair every "false" row below read true. Round 2 counted a
     * link in site chrome (header, nav, [role=banner], [role=navigation]); LEAD DECISIONS 14.6a counts no link at all,
     * so the three chrome-link rows that read true after round 2 now read false (the recorded coverage cost).
     */
    it.each([
      ["/read/ugc-postbody", false],
      ["/read/ugc-entry-content", false],
      ["/read/ugc-signature", false],
      ["/read/ugc-profile-about", false],
      ["/read/ugc-s-prose", false],
      ["/read/ugc-message-cell", false],
      ["/read/ugc-profile-norel", false],
      ["/read/offscreen-link", false],
      ["/read/transparent-link", false],
      ["/read/header-offscreen-link", false],
      ["/read/header-above-top-link", false],
      ["/read/header-far-right-link", false],
      ["/read/header-transparent-link", false],
      ["/read/header-transparent-ancestor", false],
      ["/read/header-filter-transparent-link", false],
      ["/read/header-visually-hidden-link", false],
      ["/read/header-zero-height-parent", false],
      ["/read/header-scaled-to-zero-link", false],
      ["/read/offscreen-logout-form", false],
      ["/read/transparent-logout-form-button", false],
      ["/read/offscreen-logout-button", false],
      ["/read/main-nav-logout-link", false],
      ["/read/article-header-logout-link", false],
      ["/read/plain-body-logout-link", false],
      ["/read/ugc-injected-nav", false],
      ["/read/logout-form-in-postbody", false],
      ["/read/header-logout-link", false],
      ["/read/role-navigation-logout-link", false],
      ["/read/role-banner-logout-link", false],
      ["/read/logout-form-in-main", true],
      ["/read/logout-form-below-the-fold", true],
    ] as const)("A1 (SEC-W5-R1-02): %s reads logoutControl=%s", async (path, logoutControl) => {
      const signals = await readSignals(path);
      expect(signals.logoutControl).toBe(logoutControl);
    }, 30_000);

    /**
     * LEAD DECISIONS 14.6a (E2E-W5-R2-01, SEC-W5-R2-02, FBPA-W5-R2-02): A1 counts only a logout form, a button or submit
     * inside it, or a native button whose exact text is a logout word. On f39e734 every user-link shape and the three
     * single-control rows below (a role-only button, an input button, an input submit in a non-logout form) read true.
     */
    it.each([
      ...Object.keys(USER_LINK_SHAPES).map((name) => [`/read/${name}`, false] as const),
      ["/read/settings-link-only", false],
      ["/read/role-button-logout", false],
      ["/read/input-button-logout", false],
      ["/read/input-submit-logout-other-form", false],
      ["/read/banner-logout-form", true],
      ["/read/banner-logout-button", true],
      ["/read/logout-form-image-submit", true],
      ["/read/settings", true],
    ] as const)("A1 (14.6a): %s reads logoutControl=%s", async (path, logoutControl) => {
      const signals = await readSignals(path);
      expect(signals.logoutControl).toBe(logoutControl);
    }, 30_000);

    it("A1 (14.6a): every user-link shape never completes through the full read and classifier path, while a banner logout form with the same status line does", async () => {
      for (const name of Object.keys(USER_LINK_SHAPES)) {
        const signals = await readSignals(`/read/${name}`);
        expect(signals.text).toContain(OWN_LINE);
        const result = classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true });
        expect({ name, verified: result.verified, reason: result.reason }).toEqual({ name, verified: false, reason: "email_verification:account_status_unproven" });
      }
      const control = await readSignals("/read/banner-logout-form");
      expect(classifyAccountBoundEmailVerification(anchor, control, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }, 120_000);

    it.each(Object.keys(USER_LINK_SHAPES))("A1 (14.6a, runtime): the landing /read/%s with a new cookie ends uncertain (account_status_unproven)", async (name) => {
      scenario = `read:${name}`;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("A1 (14.6a, runtime controls): a banner logout form and a banner logout button with the status line and a new cookie complete", async () => {
      for (const name of ["banner-logout-form", "banner-logout-button"]) {
        scenario = `read:${name}`;
        const h = harness();
        await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } });
        expect(paths(siteHits)).toEqual(["/", "/verify"]);
        siteHits.length = 0;
      }
    }, 60_000);

    /**
     * SEC-W5-R2-04: M1 reads the "/" anchor with the broad pre-round-2 predicate (anyLogoutControl), so a signed-in "/"
     * whose logout control is a link still stops a J9c landing (preexisting_session). On f39e734 all four anchors read
     * logoutControl=false and the J9c landing completed.
     */
    it.each(Object.keys(SIGNED_IN_ANCHORS))("M1 (SEC-W5-R2-04): the signed-in anchor /read/%s reads anyLogoutControl, and a J9c landing after it ends preexisting_session", async (name) => {
      const before = await readSignals(`/read/${name}`);
      expect({ logoutControl: before.logoutControl, anyLogoutControl: before.anyLogoutControl, loginForm: before.loginForm }).toEqual({ logoutControl: false, anyLogoutControl: true, loginForm: false });
      const after = await readSignals("/read/j9c-landing");
      expect(after.logoutControl).toBe(true);
      expect(classifyAccountBoundEmailVerification(before, after, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
    }, 30_000);

    it("M1 (SEC-W5-R2-04): the broad reading counts a rendered same-origin logout link outside user content, never an aria-label, a help link, another origin's sign-out, a user-content link or a non-final logout segment", async () => {
      for (const path of ["/read/banner-logout-link", "/read/nav-logout-link", "/read/sec-r2-profile-cover-header"]) {
        expect({ path, anyLogoutControl: (await readSignals(path)).anyLogoutControl }).toEqual({ path, anyLogoutControl: true });
      }
      for (const path of ["/read/aria-logout", "/read/help-footer", "/read/third-party-signout", "/read/forum-post", "/read/bio-logout-link", "/read/logout-segment-not-final", "/read/table"]) {
        expect({ path, anyLogoutControl: (await readSignals(path)).anyLogoutControl }).toEqual({ path, anyLogoutControl: path === "/read/table" });
      }
    }, 60_000);

    it("M1 (SEC-W5-R2-04, runtime): a signed-in '/' whose only logout control is a link in main never completes (preexisting_session)", async () => {
      scenario = "authenticated-anchor-link";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:preexisting_session" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 30_000);

    it("A1: the reviewer's P1 surfaces never complete through the full read and classifier path (SEC-W5-R0-02)", async () => {
      for (const name of ["ugc-profile", "help-footer", "third-party-signout", "forum-post", "bio-logout-link"]) {
        const signals = await readSignals(`/read/${name}`);
        const result = classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true });
        expect({ name, verified: result.verified }).toEqual({ name, verified: false });
      }
    }, 60_000);

    it("A1 (SEC-W5-R1-02): the reviewer's six user-content markups, the two visibility shapes and the J14 markup without rel never complete through the full read and classifier path", async () => {
      for (const name of ["ugc-postbody", "ugc-entry-content", "ugc-signature", "ugc-profile-about", "ugc-s-prose", "ugc-message-cell", "ugc-profile-norel", "offscreen-link", "transparent-link"]) {
        const signals = await readSignals(`/read/${name}`);
        const result = classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true });
        expect({ name, verified: result.verified, reason: result.reason }).toEqual({ name, verified: false, reason: "email_verification:account_status_unproven" });
      }
    }, 60_000);

    it.each([
      ["a profile 'about' section with a plain same-site /account/logout link (the reviewer's R1-P4 markup)", "ugc-profile-about" as const],
      ["the fixture's public-profile markup with the website link's rel dropped (E2E-W5-R1-01)", "ugc-profile-norel" as const],
    ])("SEC-W5-R1-02 / J14 class: another user's public profile, %s, ends uncertain even with a new cookie", async (_label, which) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("SEC-W5-R0-02 P1: an anonymous public profile whose user content holds the status line and a /logout website ends uncertain, even with a new cookie", async () => {
      scenario = "ugc-profile";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("C1 / SEC-W5-R0-03 P2: a done page templating the pending registration's address beside a static logout link, with no cookie change, ends uncertain (session_unchanged)", async () => {
      scenario = "pending-template";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:session_unchanged" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL, "fixture-session"]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("C1: the fixture's account surface completes only when the GET changed the site's cookies (session_unchanged otherwise)", async () => {
      scenario = "no-session-change";
      const unchanged = harness();
      await expect(unchanged.runtime.execute(unchanged.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:session_unchanged" });
      siteHits.length = 0;
      scenario = "ok";
      const changed = harness();
      await expect(changed.runtime.execute(changed.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 60_000);

    it("SEC-W5-R0-01: a JWT-payload echo of the bound address on a static landing ends uncertain (account_status_unproven), even with a new cookie and a strict logout link", async () => {
      scenario = "jwt-echo";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/account/confirmed"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL, ECHO_JWT.split(".")[1]!]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it.each([
      ["the address base64url-encoded three times (deeper than the binary-depth bound)", "nested-echo" as const, "/account/confirmed"],
      ["an itsdangerous-style compressed value (leading '.', zlib)", "zlib-echo" as const, `/account/confirmed/${ZLIB_ECHO}`],
    ])("SEC-W5-R1-01: a static landing that templates the address from %s ends uncertain (account_status_unproven), even with a new cookie and a site-chrome logout link", async (_label, which, landing) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify", landing]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL, NESTED_ECHO, ZLIB_ECHO.slice(1, 20)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    /**
     * FBPA-W5-R2-01 at runtime. Since repair round 4 (SEC-W5-R3-01) the reviewer's value is found rather than bounded:
     * its outer zlib layer stores the compressed inner stream verbatim, whose header the stream-start scan reaches, so
     * the inner layer is the one inflated and the address is found (account_status_unproven, the more specific refusal).
     * The padded variant (the outer layer Huffman-codes its inner stream) keeps the second-layer rule pinned at runtime,
     * and FBPA-W5-R3-01's truncated inner stream (no adler32 trailer, the decoy inflates it leniently) is refused by the
     * lenient second-layer test (LEAD DECISIONS 14.8 item 1); on 72810d4 that one COMPLETED.
     */
    it.each([
      ["a value compressed twice (zlib(zlib(json)), itsdangerous-style)", "double-zlib-echo" as const, DOUBLE_ZLIB_ECHO, "email_verification:account_status_unproven"],
      ["a value compressed twice whose inner stream is followed by zero padding", "double-zlib-padded-echo" as const, DOUBLE_ZLIB_PADDED_ECHO, "email_verification:echo_unverifiable"],
      ["FBPA-W5-R3-01: a value compressed twice whose inner stream lost its adler32 trailer, inflated leniently by the decoy", "double-zlib-truncated-echo" as const, DOUBLE_ZLIB_TRUNCATED_ECHO, "email_verification:echo_unverifiable"],
    ])("FBPA-W5-R2-01: a static landing that templates the address from %s ends uncertain, even with a new cookie and a banner logout form", async (_label, which, value, diagnosticRef) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef });
      expect(paths(siteHits)).toEqual(["/", "/verify", `/account/confirmed/${value}`]);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL, value.slice(1, 20)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("SEC-W5-R3-01: a static landing that templates the address from one zlib layer carried as a path segment glued to the path (/account/confirmed/<base64url(zlib(json))>) ends uncertain (account_status_unproven), even with a new cookie and a banner logout form", async () => {
      scenario = "path-zlib-echo";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify", `/account/confirmed/${PATH_ZLIB_ECHO}`]);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL, PATH_ZLIB_ECHO.slice(0, 20)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("SEC-W5-R4-03: a static landing that templates the address from a second zlib layer glued behind a 'v1:' tag inside the first layer's output ends uncertain (echo_unverifiable), even with a new cookie and a banner logout form", async () => {
      scenario = "glued-second-layer-echo";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:echo_unverifiable" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/account/confirmed"]);
      // echo_unverifiable is reported only when every other rule would have completed (14.3 item 5), so the decoy did state
      // the bound address on an authenticated surface: only A5 refuses this landing.
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL, GLUED_SECOND_LAYER_ECHO.slice(1, 20)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it.each([
      ["FBPA-W5-R5-02: a sync-flushed second layer sliced by its length prefix, followed by a 32-byte MAC", "sync-flushed-second-layer-echo" as const, SYNC_FLUSHED_SECOND_LAYER_ECHO],
      ["FBPA-W5-R5-03: a second layer without its adler32 trailer behind a 'v1:' tag, followed by zero padding", "truncated-interior-echo" as const, TRUNCATED_INTERIOR_ECHO],
    ])("%s: a static landing that templates the address from it ends uncertain (echo_unverifiable), even with a new cookie and a banner logout form", async (_label, which, value) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:echo_unverifiable" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/account/confirmed"]);
      // echo_unverifiable is reported only when every other rule would have completed (14.3 item 5): the decoy did state
      // the bound address on an authenticated surface, so only A5 refuses this landing.
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL, value.slice(1, 20)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("SEC-W5-R2-01: a static landing that templates the address from a JSON state in Ruby's Base64.encode64 form, its line break inside the address's domain, ends uncertain (account_status_unproven), even with a new cookie and a banner logout form", async () => {
      scenario = "wrapped-echo";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/account/confirmed"]);
      expect(siteHits.at(-1)!.search.startsWith("?state=")).toBe(true);
      for (const needle of [TOKEN, ACCOUNT_EMAIL, WRAPPED_STATE.slice(0, 16)]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it.each([
      ["codex-genuine-status-paragraph", { verified: true, reason: null }],
      ["codex-literal-quoted-receipt", { verified: false, reason: "email_verification:effect_unproven" }],
      ["codex-semantic-blockquote", { verified: false, reason: "email_verification:account_status_unproven" }],
      ["codex-semantic-q", { verified: false, reason: "email_verification:account_status_unproven" }],
      ["codex-example-heading-separate-block", { verified: false, reason: "email_verification:account_status_unproven" }],
      ["codex-real-table-row", { verified: false, reason: "email_verification:account_status_unproven" }],
      ["codex-bare-blockquote", { verified: false, reason: "email_verification:account_status_unproven" }],
      ["codex-bare-q", { verified: false, reason: "email_verification:account_status_unproven" }],
    ] as const)("CODEX-OBS-01: the real page read and classifier on /read/%s", async (name, expected) => {
      const signals = await readSignals(`/read/${name}`);
      expect(signals.logoutControl).toBe(true);
      const result = classifyAccountBoundEmailVerification(anchor, signals, { email: ACCOUNT_EMAIL, loginIdentifier: "al23456789abcdef01", navigatedUrls: ["https://site.test/verify?token=opaque", `${SITE}/settings/profile`], sessionChanged: true });
      expect({ verified: result.verified, reason: result.reason }).toEqual(expected);
    }, 30_000);

    it.each([
      ["an example receipt quoted in a blockquote", "codex-semantic-blockquote" as const],
      ["an example receipt in a q element", "codex-semantic-q" as const],
      ["an example heading above an unquoted receipt", "codex-example-heading" as const],
    ])("CODEX-OBS-01 (runtime): %s on an account page with a new cookie is not the current account status: uncertain", async (_label, which) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("CODEX-OBS-01 (runtime): the same receipt words as the current, unquoted status complete", async () => {
      scenario = "codex-genuine-status";
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 30_000);

    /**
     * SEC-W5-R2-03 (CODEX-OBS-01 class, threat boundary (v); LEAD DECISIONS 14.7 item 3): a status line inside a preview
     * is an illustration, not the current status. The page read returns one boolean, previewContext: a status-like line
     * inside the block of a mail header line or the section of a preview, template, notification, sample or example
     * heading (LEAD DECISIONS 14.8 item 2 narrowed it from "an ancestor up to main"; the three pages stay refused). On
     * f39e734 the three preview pages completed.
     */
    it.each([
      ["r2-p4-notification-templates", true],
      ["preview-long-body", false],
      ["preview-headers-far", false],
    ] as const)("SEC-W5-R2-03: the full read and classifier path refuses the preview page /read/%s (account_status_unproven)", async (name, textWindowRefuses) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      // Which part refuses: without the DOM context, only the R2-P4 page is still refused by its three-line text window.
      expect(classifyAccountBoundEmailVerification(anchor, { ...signals, previewContext: false }, { ...binding, sessionChanged: true }).verified).toBe(!textWindowRefuses);
    }, 30_000);

    it.each(["preview-control-account", "codex-genuine-status-paragraph"])("SEC-W5-R2-03 (control): /read/%s reads no preview context and completes", async (name) => {
      const signals = await readSignals(`/read/${name}`);
      expect(signals.previewContext).toBe(false);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }, 30_000);

    it.each([
      ["r2-p4-notification-templates", "MUTATION_DISPATCH_UNCERTAIN"],
      ["preview-long-body", "MUTATION_DISPATCH_UNCERTAIN"],
      ["preview-headers-far", "MUTATION_DISPATCH_UNCERTAIN"],
      ["preview-control-account", "EMAIL_VERIFICATION_COMPLETED"],
    ] as const)("SEC-W5-R2-03 (runtime): the landing /read/%s with a new cookie ends %s", async (name, kind) => {
      scenario = `read:${name}`;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject(kind === "EMAIL_VERIFICATION_COMPLETED" ? { kind, artifactRef: ARTIFACT } : { kind, operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it.each([
      "sec-r3-preview-br-block", "sec-r3-preview-preline-block", "sec-r3-preview-nested-9", "sec-r3-preview-many-at",
      "sec-r3-preview-br-block-no-heading", "sec-r3-preview-preline-block-no-heading",
      "sec-r3-preview-p-lines", "sec-r3-preview-br-short", "sec-r3-preview-nested-3", "preview-inline-own-part",
      "preview-inline-own-part-split-address", "preview-heading-in-section-title", "sec-r3-preview-preline-intro-no-heading",
    ])("SEC-W5-R3-02: the full read and classifier path refuses the preview page /read/%s (previewContext, account_status_unproven)", async (name) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(signals.text).toContain(OWN_LINE);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    }, 30_000);

    it.each(Object.keys(HONEST_SETTINGS).filter((name) => name !== "fbpa-r3-examples-sidebar-after-content"))("FBPA-W5-R3-02 / E2E-W5-R3-01 (14.13 keeps these controls): the honest settings page /read/%s reads no preview context and completes", async (name) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: false });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }, 30_000);

    /** The round-4 preview pages: refused only by the page read's DOM context (no header line or example cue lies within
     * the three rendered lines above the status line), and the landing ends uncertain at runtime. */
    async function refusedByPreviewContext(name: string) {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(signals.text).toContain(OWN_LINE);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      expect(classifyAccountBoundEmailVerification(anchor, { ...signals, previewContext: false }, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }
    async function landingEnds(name: string, kind: "MUTATION_DISPATCH_UNCERTAIN" | "EMAIL_VERIFICATION_COMPLETED") {
      scenario = `read:${name}`;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject(kind === "EMAIL_VERIFICATION_COMPLETED" ? { kind, artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } } : { kind, operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }

    it("SEC-CC-R6-01: A1 keeps strict visibility for a hidden logout button with a visible child", async () => {
      const signals = await readSignals("/read/security-r6-a1-hidden-logout-visible-child");
      expect(signals.logoutControl).toBe(false);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      siteHits.length = 0;
      await landingEnds("security-r6-a1-hidden-logout-visible-child", "MUTATION_DISPATCH_UNCERTAIN");
    }, 30_000);

    it.each(ROUND6_ROWS.map((row) => [row.name, row.label, row] as const))("14.13 page read: %s (%s)", async (_name, _label, row) => {
      const signals = await readSignals(`/read/${row.name}`);
      const result = classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true });
      expect(signals.logoutControl).toBe(true);
      expect(signals.previewContext).toBe(row.preview);
      expect(result.verified).toBe(row.verified);
      if (!row.verified) expect(result.reason).toBe(row.label.startsWith("not walked: shadow-root") ? "email_verification:effect_unproven" : "email_verification:account_status_unproven");
      if (row.label.startsWith("not walked: shadow-root")) {
        // Refusal cues now cross open roots; completion text still does not. These original rows stay unsupported.
        expect(signals.text).not.toContain(OWN_LINE);
        expect(result.matched).toBeNull();
      }
    }, 30_000);

    it.each(ROUND6_ROWS.map((row) => [row.name, row.label, row] as const))("14.13 runtime: %s (%s)", async (_name, _label, row) => {
      scenario = `read:${row.name}`;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result.kind).toBe(row.verified ? "EMAIL_VERIFICATION_COMPLETED" : "MUTATION_DISPATCH_UNCERTAIN");
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it.each(Object.keys({ ...R4_SCOPE, ...R4_SPLIT_LABELS, ...R4_SCOPE_CONTROLS, ...R5_SCOPE }))("14.13 all prior round-4 rows at runtime: %s", async (name) => {
      await landingEnds(name, "MUTATION_DISPATCH_UNCERTAIN");
    }, 30_000);

    it.each(Object.keys(R4_SPLIT_LABELS))("SEC-W5-R4-02 / FBPA-W5-R4-02 (14.11 item 2): a header label with the colon in another text node still marks its block: /read/%s refuses (previewContext, account_status_unproven)", async (name) => {
      await refusedByPreviewContext(name);
    }, 30_000);

    it("SEC-W5-R4-02 (control): the same preview with the colon inside the label stays refused", async () => {
      const signals = await readSignals("/read/sec-r4-inbox-bold-label-colon-inside");
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
    }, 30_000);

    it.each(["sec-r4-inbox-bold-label-br-block", "fbpa-r4-bold-label-colon-outside-one-block"])("SEC-W5-R4-02 / FBPA-W5-R4-02 (runtime): the landing /read/%s with a new cookie ends uncertain", async (name) => {
      await landingEnds(name, "MUTATION_DISPATCH_UNCERTAIN");
    }, 30_000);

    it.each(Object.keys(R4_SCOPE))("SEC-W5-R4-01 / FBPA-W5-R4-01 (14.11 item 1): the full read and classifier path refuses the preview page /read/%s (previewContext, account_status_unproven)", async (name) => {
      await refusedByPreviewContext(name);
    }, 30_000);

    it.each(Object.keys(R5_SCOPE))("SEC-W5-R4-01 (the repair's refinements, refusal-only): the preview page /read/%s refuses (previewContext, account_status_unproven)", async (name) => {
      await refusedByPreviewContext(name);
    }, 30_000);

    it.each(Object.keys(R4_SCOPE_CONTROLS))("SEC-W5-R4-01 / FBPA-W5-R4-01 (controls): the preview page /read/%s stays refused (previewContext)", async (name) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    }, 30_000);

    it.each([
      ["sec-r4-card-header-template", "MUTATION_DISPATCH_UNCERTAIN"],
      ["sec-r4-message-headers-div-sibling", "MUTATION_DISPATCH_UNCERTAIN"],
      ["fbpa-r4-dl-headers-colon", "MUTATION_DISPATCH_UNCERTAIN"],
      ["fbpa-r4-meta-avatar", "MUTATION_DISPATCH_UNCERTAIN"],
      ["fbpa-r4-card-header", "MUTATION_DISPATCH_UNCERTAIN"],
      ["fbpa-r4-card-header-no-main", "MUTATION_DISPATCH_UNCERTAIN"],
      ["sec-r4-notification-settings-card-header", "EMAIL_VERIFICATION_COMPLETED"],
    ] as const)("SEC-W5-R4-01 / FBPA-W5-R4-01 (runtime): the landing /read/%s with a new cookie ends %s", async (name, kind) => {
      await landingEnds(name, kind);
    }, 30_000);

    it("14.9 item 2: a marked mail preview whose address and status word sit on different lines refuses, even beside a genuine status line elsewhere in main", async () => {
      const signals = await readSignals("/read/preview-split-status");
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    }, 30_000);

    it.each([
      ["a1-logout-form-in-closed-details", { logoutControl: false, anyLogoutControl: true }],
      ["a1-logout-form-in-open-details", { logoutControl: true, anyLogoutControl: true }],
      ["a1-logout-button-in-details-summary", { logoutControl: true, anyLogoutControl: true }],
      ["a1-logout-form-in-nested-closed-details", { logoutControl: false, anyLogoutControl: true }],
    ] as const)("SEC-W5-R3-04 (14.9 item 4): /read/%s reads %o (A1 strict, M1 broad)", async (name, expected) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, anyLogoutControl: signals.anyLogoutControl }).toEqual(expected);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true }).verified).toBe(expected.logoutControl);
    }, 30_000);

    it("SEC-W5-R3-04 (runtime): a landing whose only logout form sits in a closed <details> menu ends uncertain; open, it completes", async () => {
      scenario = "read:a1-logout-form-in-closed-details";
      const closed = harness();
      await expect(closed.runtime.execute(closed.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      siteHits.length = 0;
      scenario = "read:a1-logout-form-in-open-details";
      const open = harness();
      await expect(open.runtime.execute(open.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 60_000);

    it("SEC-W5-R3-04: M1 keeps its broad reading: a signed-in '/' whose logout form sits in a closed <details> menu still stops a J9c landing (preexisting_session)", async () => {
      const before = await readSignals("/read/a1-logout-form-in-closed-details");
      expect({ logoutControl: before.logoutControl, anyLogoutControl: before.anyLogoutControl }).toEqual({ logoutControl: false, anyLogoutControl: true });
      const after = await readSignals("/read/j9c-landing");
      expect(classifyAccountBoundEmailVerification(before, after, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
    }, 30_000);

    it("14.8 item 2 and the text window: the fbpa reviewer's 'Examples' sidebar page reads page-level preview context, and SEC-W5-R1-04's three-line window (14.5 item 3) still refuses it (reported for a lead ruling)", async () => {
      const signals = await readSignals("/read/fbpa-r3-examples-sidebar-no-main");
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: true });
      expect(signals.text.replace(/\n+/gu, "\n")).toContain(`Examples\nBrowse examples\nProfile\n${OWN_LINE}`);
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    }, 30_000);

    it("14.13: a bare Notifications heading inside a page-wide wrapper keeps the honest status completing", async () => {
      const signals = await readSignals("/read/e2e-r3-notifications-heading-in-wrapper");
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext: false });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }, 30_000);

    it.each([
      ["preview-marks-over-bound", true],
      ["preview-marks-under-bound", false],
      ["preview-text-nodes-over-bound", true],
      ["preview-text-nodes-under-bound", false],
      ["preview-elements-over-bound", true],
      ["preview-elements-under-bound", false],
      ["preview-discovered-nodes-over-bound", true],
      ["preview-discovered-nodes-under-bound", false],
      ["preview-composed-steps-over-bound", true],
      ["preview-composed-steps-under-bound", false],
      ["preview-composed-characters-over-bound", true],
      ["preview-composed-characters-under-bound", false],
      ["preview-characters-over-bound", true],
      ["preview-characters-under-bound", false],
      ["preview-block-lines-over-bound", true],
      ["preview-block-lines-under-bound", false],
    ] as const)("SEC-W5-R3-02: previewContext's bounds refuse rather than skip: /read/%s reads previewContext=%s", async (name, previewContext) => {
      const signals = await readSignals(`/read/${name}`);
      expect({ logoutControl: signals.logoutControl, previewContext: signals.previewContext }).toEqual({ logoutControl: true, previewContext });
      expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true }).verified).toBe(!previewContext);
    }, 60_000);

    it.each([
      ["sec-r3-preview-br-block", "MUTATION_DISPATCH_UNCERTAIN"],
      ["sec-r3-preview-preline-block-no-heading", "MUTATION_DISPATCH_UNCERTAIN"],
      ["fbpa-r3-notification-settings-section", "EMAIL_VERIFICATION_COMPLETED"],
      ["e2e-r3-notifications-heading-in-main", "EMAIL_VERIFICATION_COMPLETED"],
    ] as const)("SEC-W5-R3-02 / 14.8 item 2 (runtime): the landing /read/%s with a new cookie ends %s", async (name, kind) => {
      scenario = `read:${name}`;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject(kind === "EMAIL_VERIFICATION_COMPLETED" ? { kind, artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } } : { kind, operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("SEC-W5-R0-04: the page read returns the visible quote-like containers' text, and the full read and classifier path refuses an example or quoted status line", async () => {
      const quoted = await readSignals("/read/blockquote-receipt");
      expect(quoted.quotedText).toContain(ACCOUNT_EMAIL);
      const example = await readSignals("/read/example-context");
      expect(example.text).toContain(`Example receipt:\nEmail address ${ACCOUNT_EMAIL} confirmed.`);
      for (const signals of [quoted, example]) {
        expect(classifyAccountBoundEmailVerification(anchor, signals, { ...binding, sessionChanged: true })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      }
      // A code sample that names no bound address leaves the status line complete.
      const code = await readSignals("/read/code-sample");
      expect(code.quotedText).toBe("curl https://site.test/api");
      expect(classifyAccountBoundEmailVerification(anchor, code, { ...binding, sessionChanged: true })).toMatchObject({ verified: true, reason: null });
    }, 60_000);

    it.each([
      ["an example label split by <br>", "example-context" as const],
      ["a receipt quoted in a blockquote", "blockquote-receipt" as const],
    ])("SEC-W5-R0-04: %s on an account page ends uncertain (account_status_unproven), even with a new cookie", async (_label, which) => {
      scenario = which;
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 30_000);

    it("a generic done page (the Codex boundary shape) ends uncertain with account_status_unproven, after one GET of the link", async () => {
      scenario = "generic-done";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-guard", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }, 30_000);

    it("a Chromium-rendered table row stays uncertain, while the same words in one paragraph complete", async () => {
      scenario = "table-row";
      const row = harness();
      await expect(row.runtime.execute(row.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:account_status_unproven" });
      siteHits.length = 0;
      scenario = "status-paragraph";
      const paragraph = harness();
      await expect(paragraph.runtime.execute(paragraph.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 60_000);

    it("a settings page with a change-password field completes; a landing with a login form does not (m6)", async () => {
      scenario = "settings-change-password";
      const settings = harness();
      await expect(settings.runtime.execute(settings.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } });
      scenario = "login-form-landing";
      const login = harness();
      await expect(login.runtime.execute(login.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:account_status_unproven" });
    }, 60_000);

    it("an anchor that already was an authenticated surface never completes (M1: preexisting_session, a deliberate restriction)", async () => {
      scenario = "authenticated-anchor";
      const h = harness();
      const result = await h.runtime.execute(h.loaded, "worker-guard");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:preexisting_session" });
      expect(paths(siteHits)).toEqual(["/", "/verify"]);
    }, 30_000);

    it("an e-mail echoed by a client-side hop (a script navigation, then a server redirect) ends uncertain; the same hops without it complete", async () => {
      scenario = "client-hop-echo";
      const echo = harness();
      await expect(echo.runtime.execute(echo.loaded, "worker-guard")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:account_status_unproven" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/c", "/settings/profile"]);
      siteHits.length = 0;
      scenario = "client-hop-control";
      const control = harness();
      await expect(control.runtime.execute(control.loaded, "worker-guard")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(paths(siteHits)).toEqual(["/", "/verify", "/c", "/settings/profile"]);
      expect(otherHits).toEqual([]);
    }, 60_000);
  });
});
