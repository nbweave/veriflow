import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyAccountBoundEmailVerification, emailVerificationSignals, type VerificationSignals } from "./email-verification-evidence";

/**
 * P0 worker-author adversarial rows for the CANDIDATE observer's frozen page-level refusals (docs/cloud/BASELINE.md,
 * "Product constraints"; OVERNIGHT-BACKLOG P0 worker author): retained R4d plain previews, German and card-title layouts,
 * and the visible-cue edges around them. Each row is read by the real page read (emailVerificationSignals) in real
 * Chromium and classified by the real CANDIDATE rule. Pages are fresh synthetic markup fulfilled in memory on a fake
 * origin; Chromium resolves no hostname and no socket, server, mailbox or provider is used.
 *
 * Every page carries a banner logout form (A1 holds) and a cookie change (C1 holds), so the rule that refuses a row is the
 * one it names. Rows are classified:
 * - "regression": the existing contract refuses (or keeps positive) and the baseline already does; kept as coverage.
 * - "repair": the existing contract refuses, the baseline (554e669) completed it (a false success), fixed narrowly.
 * - "outside": outside the frozen contract; the row pins CURRENT behaviour only and is not a desired outcome. Each names
 *   the policy question it needs; changing one is a decision, not a fix:
 *   Q1 should a mail body shown under a heading outside the closed vocabulary ("Recent emails") refuse, and by which cue?
 *   Q2 should one distinct recognized non-Subject label (From:, To:, Cc:, Reply-To:) refuse without a mail-view heading?
 *   Q3 should a mail-view heading decorated with a count or badge ("Inbox (3)") count as the closed whole heading?
 *   Q4 should cues inside closed shadow roots be read (the reader cannot; only open roots are in scope)?
 *   Q5 should German (or other) labels, mail-view and preview words join the EN/RU vocabulary (Von, An, Betreff, Datum,
 *      Posteingang, Vorschau, Vorlage)? A German status line never completes today, which bounds the exposure.
 *   Q6 should a card title that is not a heading element (div.card-title "Messages") count as a heading?
 * Nearby rows already pinned in fulfillment-live-browser-runtime.guard.browser.test.ts (German Von/An/Betreff with
 * "Posteingang", a div.card-title "Email preview" far from the status, open-shadow cue rows, single Date: activity,
 * Notification settings sections) are not repeated here.
 */

const ORIGIN = "https://site.test";
const EMAIL = "adv-member-7q2k@mail-fixture.test";
const LOGOUT_FORM = '<form method="post" action="/logout"><button type="submit">Log out</button></form>';
const CHROME = `<header><nav><a href="/">Site</a> <a href="/settings">Settings</a></nav>${LOGOUT_FORM}</header>`;
const STATUS = `<p>Email address <strong>${EMAIL}</strong> confirmed.</p>`;
/** Four mail-body lines, so a cue above them is more than three rendered lines above the status line (the A3 window). */
const BODY = ["Hi member,", "Thanks for joining Site.", "We are glad you are here.", "Post your first link."].map((line) => `<p>${line}</p>`).join("");
const page = (main: string, title = "Account") => `${CHROME}<main><h1>${title}</h1>${main}</main>`;
/** An anonymous "/" anchor read before dispatch (M1 holds). */
const ANCHOR: VerificationSignals = { text: "Site\nLog in\nRegister", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: false, loginForm: false, anyLogoutControl: false, previewContext: false, quotedText: "" };
const BINDING = { email: EMAIL, loginIdentifier: "adv-login-7q2k", navigatedUrls: [`${ORIGIN}/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq`, `${ORIGIN}/account`], sessionChanged: true } as const;

type Outcome = "verified" | "account_status_unproven" | "effect_unproven";
type Row = Readonly<{ name: string; kind: "regression" | "repair" | "outside"; html: string; preview: boolean; outcome: Outcome; note: string }>;

const R4D_PLAIN_PREVIEW: ReadonlyArray<Row> = [
  {
    name: "r4d-plain-preview-no-cue", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (R4d): a mail body shown under a heading outside the closed vocabulary ('Recent emails'), no recognized header, no quote; policy decision required (Q1)",
    html: page(`<section><h2>Recent emails</h2><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "r4d-plain-preview-standalone-subject", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "the same plain preview with one recognized Subject: line (14.13b standalone Subject)",
    html: page(`<section><h2>Recent emails</h2><div class="mail-body"><p>Subject: Welcome to Site</p>${BODY}${STATUS}</div></section>`),
  },
  {
    name: "r4d-plain-preview-inbox-heading-one-header", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "the plain preview under an 'Inbox' heading with one recognized From: line (14.13c)",
    html: page(`<section><h2>Inbox</h2><div class="mail-body"><p>From: Site</p>${BODY}${STATUS}</div></section>`),
  },
  {
    name: "r4d-plain-preview-one-repeated-header", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (R4d): one distinct recognized label (From:) repeated in a list, no mail-view heading, more than three lines above the status; policy decision required (Q2)",
    html: page(`<section><h2>Recent emails</h2><ul><li>From: Site</li><li>From: Site</li><li>From: Site</li></ul><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "r4d-plain-preview-decorated-inbox-heading", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (R4d): 'Inbox (3)' is not a whole closed-vocabulary heading, so one From: line is not a cue; policy decision required (Q3)",
    html: page(`<section><h2>Inbox (3)</h2><div class="mail-body"><p>From: Site</p>${BODY}${STATUS}</div></section>`),
  },
  {
    name: "r4d-plain-preview-in-readonly-textarea", kind: "regression", preview: false, outcome: "effect_unproven",
    note: "a plain-text preview in a readonly textarea never supplies the status line (form-control text is not body text)",
    html: page(`<textarea readonly rows="6">Subject: Welcome to Site\nHi member,\nEmail address ${EMAIL} confirmed.</textarea>`),
  },
  {
    name: "r4d-open-shadow-preview-card-slotted-light-status", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "an open-shadow preview card whose heading is in the shadow root and whose status line is light DOM slotted into it",
    html: page(`<mail-card id="card">${STATUS}</mail-card><script>document.getElementById("card").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(`<h2>Email preview</h2>${BODY}<slot></slot>`)};</script>`),
  },
  {
    name: "r4d-closed-shadow-preview-card-slotted-light-status", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (only open-shadow cues are in scope): the same card in a closed shadow root; policy decision required (Q4)",
    html: page(`<mail-card id="card">${STATUS}</mail-card><script>document.getElementById("card").attachShadow({mode:"closed"}).innerHTML=${JSON.stringify(`<h2>Email preview</h2>${BODY}<slot></slot>`)};</script>`),
  },
  {
    name: "r4d-plain-preview-offscreen-content-visibility-headers", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "two recognized headers in an offscreen content-visibility:auto section still count (rendered text, not viewport)",
    html: page(`${STATUS}<div style="height:3000px"></div><section style="content-visibility:auto"><p>From: Site</p><p>To: Member</p></section>`),
  },
];

const GERMAN_AND_CARD_TITLE: ReadonlyArray<Row> = [
  {
    name: "german-labels-with-cc-under-english-inbox", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "German Von/An/Betreff are outside the vocabulary, but Cc: is recognized and 'Inbox' is a closed mail-view heading (14.13c)",
    html: page(`<div class="mail"><div class="meta"><p>Von: Site</p><p>An: ${EMAIL}</p><p>Cc: support@site.test</p><p>Betreff: Willkommen</p></div><div class="body">${BODY}${STATUS}</div></div>`, "Inbox"),
  },
  {
    name: "german-labels-with-cc-under-posteingang", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (German vocabulary): one recognized label (Cc:) under 'Posteingang', which is not a closed mail-view heading; policy decision required (Q5)",
    html: page(`<div class="mail"><div class="meta"><p>Von: Site</p><p>An: ${EMAIL}</p><p>Cc: support@site.test</p><p>Betreff: Willkommen</p></div><div class="body">${BODY}${STATUS}</div></div>`, "Posteingang"),
  },
  {
    name: "german-heading-e-mail-template", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "a German page heading 'E-Mail-Template' still holds the closed word 'template'",
    html: page(`<section><h2>E-Mail-Template</h2><div>${BODY}${STATUS}</div></section>`, "Einstellungen"),
  },
  {
    name: "german-heading-e-mail-vorschau", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (German vocabulary): 'E-Mail-Vorschau' (preview) is not a closed preview word; policy decision required (Q5)",
    html: page(`<section><h2>E-Mail-Vorschau</h2><div>${BODY}${STATUS}</div></section>`, "Einstellungen"),
  },
  {
    name: "german-status-line-never-completes", kind: "regression", preview: false, outcome: "effect_unproven",
    note: "a German status line is outside the EN/RU status grammar, so a German page never completes on it (context for Q5)",
    html: page(`<p>Ihre E-Mail-Adresse <strong>${EMAIL}</strong> wurde bestätigt.</p>`, "Konto"),
  },
  {
    name: "card-title-div-directly-above-status", kind: "regression", preview: false, outcome: "account_status_unproven",
    note: "a non-heading div.card-title 'Email preview' is no page-level cue, but the A3 text window refuses the example cue one line above",
    html: page(`<div class="card"><div class="card-body"><div class="card-title">Email preview</div>${STATUS}</div></div>`),
  },
  {
    name: "card-title-role-heading", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "a div.card-title with role=heading is a heading (14.13)",
    html: page(`<div class="card"><div class="card-body"><div class="card-title" role="heading" aria-level="5">Email preview</div>${BODY}${STATUS}</div></div>`),
  },
  {
    name: "card-title-bootstrap-h5", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "Bootstrap's own card markup, card-body > h5.card-title",
    html: page(`<div class="card"><div class="card-body"><h5 class="card-title">Email preview</h5>${BODY}${STATUS}</div></div>`),
  },
  {
    name: "card-title-h5-messages-one-header", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "an h5.card-title 'Messages' plus one recognized From: line (14.13c)",
    html: page(`<div class="card"><div class="card-body"><h5 class="card-title">Messages</h5><p>From: Site</p>${BODY}${STATUS}</div></div>`),
  },
  {
    name: "card-title-div-messages-one-header", kind: "outside", preview: false, outcome: "verified",
    note: "outside frozen contract (card title that is not a heading): div.card-title 'Messages' plus one From: line; policy decision required (Q6)",
    html: page(`<div class="card"><div class="card-body"><div class="card-title">Messages</div><p>From: Site</p>${BODY}${STATUS}</div></div>`),
  },
];

const POSITIVES_AND_COST: ReadonlyArray<Row> = [
  {
    name: "positive-single-date-activity-and-notification-settings", kind: "regression", preview: false, outcome: "verified",
    note: "a single Date: activity line and Notification-settings controls on one genuine page stay positive together ('Notification settings' is not a mail-view heading)",
    html: page(`${STATUS}<section><h2>Recent activity</h2><p>Date: 2026-10-26, sign-in from a new browser</p></section><section><h2>Notification settings</h2><label><input type="checkbox"> Weekly digest</label></section>`, "Account settings"),
  },
  {
    name: "cost-genuine-page-support-form-subject-label", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "conservative cost: a genuine verified page with a support form's 'Subject' label elsewhere ends uncertain (no region-scoping escape)",
    html: page(`${STATUS}<section><h2>Contact support</h2><form><label for="subject">Subject</label><input id="subject" name="subject"><label for="message">Message</label><textarea id="message"></textarea></form></section>`),
  },
  {
    name: "cost-genuine-page-feedback-form-tema-label", kind: "regression", preview: true, outcome: "account_status_unproven",
    note: "conservative cost: the same with a Russian feedback form's 'Тема' label",
    html: page(`${STATUS}<section><h2>Обратная связь</h2><form><label for="topic">Тема</label><input id="topic" name="topic"></form></section>`),
  },
];

/**
 * Default-ignorable code points (soft hyphen, zero-width space, word joiner, left-to-right mark) are not rendered, so each
 * of these pages SHOWS an in-scope cue: "Subject:", "From:"/"To:", an "Email preview" or "Inbox" heading, a bare "Subject"
 * table header, a mail-header line directly above the status. An in-scope cue with something around it that the reader
 * misses is an implementation failure (LEAD DECISIONS 14.13a), not residual R4d. On 554e669 every "repair" row below
 * completed (verified, reason null). The controls keep a genuine page with such characters in ordinary text positive,
 * and a status line that contains one still fails closed.
 */
const INVISIBLE_CHARACTERS: ReadonlyArray<Row> = [
  {
    name: "repair-soft-hyphen-in-subject-label", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "plain preview whose Subject: label carries a soft hyphen (as a JavaScript hyphenator inserts it)",
    html: page(`<section><h2>Recent emails</h2><p>Sub&shy;ject: Welcome to Site</p><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "repair-zero-width-in-from-and-to-labels", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "plain preview whose From: and To: labels carry a soft hyphen and a zero-width space",
    html: page(`<section><h2>Recent emails</h2><p>Fr&shy;om: Site</p><p>T&#8203;o: Member</p><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "repair-soft-hyphen-in-preview-heading", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "an 'Email pre&shy;view' heading",
    html: page(`<section><h2>Email pre&shy;view</h2><div>${BODY}${STATUS}</div></section>`),
  },
  {
    name: "repair-soft-hyphen-in-mail-view-heading", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "an 'In&shy;box' heading plus one From: line (14.13c)",
    html: page(`<section><h2>In&shy;box</h2><p>From: Site</p><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "repair-word-joiner-in-bare-th-label", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "a bare 'Sub&#8288;ject' table header cell (word joiner)",
    html: page(`<table><tr><th>Sub&#8288;ject</th><td>Welcome</td></tr></table><div class="mail-body">${BODY}${STATUS}</div>`),
  },
  {
    name: "repair-left-to-right-mark-before-subject", kind: "repair", preview: true, outcome: "account_status_unproven",
    note: "a Subject: line that starts with a left-to-right mark",
    html: page(`<section><p>&#8206;Subject: Welcome</p><div class="mail-body">${BODY}${STATUS}</div></section>`),
  },
  {
    name: "repair-zero-width-spacer-lines-above-status", kind: "repair", preview: false, outcome: "account_status_unproven",
    note: "one From: line, then three zero-width-space spacer paragraphs (visibly blank lines), then the status: the A3 window's mail-header line is the fourth line back only because the spacers counted",
    html: page(`<section><h2>Recent emails</h2><p>From: Site</p><p>&#8203;</p><p>&#8203;</p><p>&#8203;</p>${STATUS}</section>`),
  },
  {
    name: "repair-soft-hyphen-in-example-cue-above-status", kind: "repair", preview: false, outcome: "account_status_unproven",
    note: "an 'Ex&shy;ample receipt' line directly above the status (the A3 window's example cue)",
    html: page(`<section><p>Ex&shy;ample receipt</p>${STATUS}</section>`),
  },
  {
    name: "control-invisible-characters-in-ordinary-text", kind: "regression", preview: false, outcome: "verified",
    note: "a genuine page whose ordinary text carries soft hyphens and zero-width spaces stays positive",
    html: page(`<p>Wel&shy;come back to your ac&shy;count set&#8203;tings.</p><p>&#8203;</p>${STATUS}<section><h2>Pre&shy;ferences</h2><p>Weekly di&shy;gest: on</p></section>`),
  },
  {
    name: "control-soft-hyphen-in-status-line-fails-closed", kind: "regression", preview: false, outcome: "effect_unproven",
    note: "a status line whose verb carries a soft hyphen is not the status assertion, so it never completes",
    html: page(`<p>Email address <strong>${EMAIL}</strong> con&shy;firmed.</p>`),
  },
];

const ROWS: ReadonlyArray<Row> = [...R4D_PLAIN_PREVIEW, ...GERMAN_AND_CARD_TITLE, ...POSITIVES_AND_COST, ...INVISIBLE_CHARACTERS];
const PAGES = new Map(ROWS.map((row) => [row.name, row.html] as const));

describe("CANDIDATE observer: adversarial synthetic presentation rows in real Chromium (P0 worker author)", () => {
  let browser: Browser;
  let context: BrowserContext;
  let tab: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
    context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const html = url.origin === ORIGIN && url.pathname.startsWith("/read/") ? PAGES.get(decodeURIComponent(url.pathname.slice("/read/".length))) : undefined;
      if (html === undefined) return route.abort();
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Site</title></head><body>${html}</body></html>` });
    });
    tab = await context.newPage();
  });
  afterAll(async () => { await context?.close(); await browser?.close(); });

  it("names every row once", () => {
    expect(PAGES.size).toBe(ROWS.length);
  });

  it.each(ROWS.map((row) => [row.name, row.kind, row] as const))("%s (%s)", async (_name, _kind, row) => {
    await tab.goto(`${ORIGIN}/read/${encodeURIComponent(row.name)}`);
    const signals = await emailVerificationSignals(tab);
    // A1 holds on every row, so the rule that refuses it is the page-level cue (previewContext) or the A3 window.
    expect({ logoutControl: signals.logoutControl, loginForm: signals.loginForm, previewContext: signals.previewContext }).toEqual({ logoutControl: true, loginForm: false, previewContext: row.preview });
    const result = classifyAccountBoundEmailVerification(ANCHOR, signals, BINDING);
    expect({ verified: result.verified, reason: result.reason }).toEqual(row.outcome === "verified"
      ? { verified: true, reason: null }
      : { verified: false, reason: `email_verification:${row.outcome}` });
    // Leak hygiene: nothing the classifier returns names the bound identity or the page.
    expect(JSON.stringify(result)).not.toContain(EMAIL);
  });
});
