import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { PlatformAiAdapterCandidateService, parseVNextAdapterCandidateDraft } from "./platform-ai-adapter-candidate.service";
import { extractVisibleBodyTextBlocks, extractVisibleStructuralSnapshot, observeEmailVerificationNoticeShapes, PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { emailVerificationNoticeShapesFromHtml } from "./platform-email-verification-notice";
import { LOOPBACK_CHROMIUM_ARGS, LoopbackSite, loopbackBrowserFactory, traceApiCalls } from "./platform-email-verification-producer.fixture";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import type { PlatformModelPort, PlatformModelRequest } from "./platform-model-port";
import { browserEvidence, createSiteEvidencePackage, type BrowserObservationEvidenceSource } from "./platform-research-batch.service";

describe("anonymous browser visible structural evidence", () => {
  let browser: Browser;

  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { if (browser) await browser.close(); });

  it("keeps visible inherited rich-editor fields and drops hidden service controls", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.setContent(`
      <style>
        #hidden-clipboard { position: fixed; left: -100000px; width: 100px; height: 20px; }
        #editor { width: 700px; min-height: 240px; }
        #editor > * { min-height: 32px; }
        #hidden-action { display: none; }
        #below-fold { margin-top: 1200px; }
      </style>
      <input id="hidden-input" type="url" hidden>
      <div id="hidden-clipboard" contenteditable="true"></div>
      <article id="editor" contenteditable="true">
        <h1 data-placeholder="Title" data-label="Title"><br></h1>
        <p data-placeholder="Your story..."><br></p>
      </article>
      <button id="hidden-action">Hidden publish</button>
      <button id="publish">Publish</button>
      <button id="below-fold">Continue below fold</button>
    `);

    const snapshot = await extractVisibleStructuralSnapshot(page);

    expect(snapshot.inputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "contenteditable", placeholder: "Title", label: expect.stringContaining("Title") }),
      expect.objectContaining({ type: "contenteditable", placeholder: "Your story..." }),
    ]));
    expect(snapshot.inputs.some((input) => input.id === "hidden-input" || input.id === "hidden-clipboard")).toBe(false);
    expect(snapshot.buttons).toContain("Publish");
    expect(snapshot.buttons).toContain("Continue below fold");
    expect(snapshot.buttons).not.toContain("Hidden publish");

    await context.close();
  });
});

/**
 * The browser notice reader on its own, in real Chromium (setContent, no network): the production read
 * (observeEmailVerificationNoticeShapes) and the static HTTP reader must agree on plain visible markup.
 */
describe("visible body copy for e-mail verification notices", () => {
  let browser: Browser;

  beforeAll(async () => { browser = await chromium.launch({ headless: true, args: [...LOOPBACK_CHROMIUM_ARGS] }); });
  afterAll(async () => { if (browser) await browser.close(); });

  const shell = (main: string) => `<!doctype html><html><head><title>Create account</title></head><body><main><h1>Create account</h1>${main}<form method="post"><label>Email</label><input type="email" name="email"><button type="submit">Create account</button></form></main></body></html>`;
  async function read(html: string) {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    try {
      const tab = await context.newPage();
      await tab.setContent(html, { waitUntil: "load" });
      return { blocks: await extractVisibleBodyTextBlocks(tab), shapes: await observeEmailVerificationNoticeShapes(tab, 5_000) };
    } finally { await context.close(); }
  }

  it("keeps the single space between inline elements, so a sentence split over spans still reads as one notice (P9R0-F2)", async () => {
    // React renders {" "} between elements as its own whitespace-only text node; this is the common SPA shape.
    const html = shell("<p><span>Check your</span> <strong>email</strong> <span>for a confirmation link.</span></p>");
    const browserRead = await read(html);
    expect(browserRead.blocks).toContain("Check your email for a confirmation link.");
    expect(browserRead.shapes).toEqual(["MAGIC_LINK"]);
    expect(emailVerificationNoticeShapesFromHtml(html)).toEqual(["MAGIC_LINK"]);
  }, 30_000);

  it("finds the loopback site's JavaScript notice as soon as the document is parsed, so the observer's one read never races it (P9R0-F6)", async () => {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    try {
      const tab = await context.newPage();
      await tab.setContent(LOOPBACK_PAGES["/register-notice-js"]!, { waitUntil: "domcontentloaded" });
      expect(await extractVisibleBodyTextBlocks(tab)).toContain(NOTICE_LINK);
    } finally { await context.close(); }
  }, 30_000);

  it.each([
    ["inline elements separated by source whitespace", "<p><span>Check your</span> <strong>email</strong> <span>for a confirmation link.</span></p>", ["MAGIC_LINK"]],
    ["inline elements separated by line breaks and indentation", "<p>\n  <span>Please confirm your</span>\n  <em>email</em>\n  <span>with the link we send.</span>\n</p>", ["MAGIC_LINK"]],
    ["inline markup and entities", "<p>We&#39;ll <em>email</em> you a <a href=\"#help\">confirmation&nbsp;link</a>.</p>", ["MAGIC_LINK"]],
    ["a Russian code notice", "<div>Мы отправим <b>код</b> подтверждения на&nbsp;электронную почту.</div>", ["OTP"]],
    ["a notice inside the form, outside its label", "<form method=\"post\"><p>We will email you a confirmation link.</p><input type=\"email\" name=\"email\"></form>", ["MAGIC_LINK"]],
    ["link and code notices in two paragraphs", "<p>We will email you a confirmation link.</p>\n<p>You can also confirm your email with the code we send.</p>", ["MAGIC_LINK", "OTP"]],
    ["notice words split over two paragraphs", "<p>We will email you</p>\n<p>a confirmation link.</p>", []],
    ["notice words split over list items", "<ul>\n<li>Email</li>\n<li>Confirm</li>\n<li>Link</li>\n</ul>", []],
    ["notice words split by a line break", "<p>We will email you<br>a confirmation link.</p>", []],
    ["notice words split over table cells", "<table><tr><td>Email</td> <td>Verify the link</td></tr></table>", []],
    ["notice words split by a comment", "<p>We will email you<!-- copy --> a confirmation link.</p>", []],
    ["notice words split by an inline control", "<p>Check your email <button type=\"button\">?</button> for a confirmation link.</p>", []],
    ["notice words split by an empty block", "<div>We will email you<hr>a confirmation link.</div>", []],
    ["an inline element inside a word", "<p>We will e<b>mail</b> you a confirmation link.</p>", []],
    ["a notice only in a form label", "<label>We will email you a confirmation link.</label>", []],
    ["a notice only in a button", "<button type=\"button\">Verify your email with a link</button>", []],
    ["a notice only in an ARIA button", "<div role=\"button\" tabindex=\"0\">Verify your email with a link</div>", []],
    ["a notice only in an ARIA checkbox", "<span role=\"checkbox\" aria-checked=\"false\" tabindex=\"0\">Confirm your email with a link</span>", []],
    ["a notice in a note", "<div role=\"note\">We will email you a confirmation link.</div>", ["MAGIC_LINK"]],
  ])("reads %s the same way in the browser and in recorded HTML", async (_name, main, shapes) => {
    const html = shell(main);
    expect(emailVerificationNoticeShapesFromHtml(html)).toEqual(shapes);
    expect((await read(html)).shapes).toEqual(shapes);
  }, 30_000);
});

/**
 * The real L1 observer (observe()) driven through real Chromium against a loopback HTTP server this test owns. The
 * site is an https origin on a reserved test name; Chromium resolves no host at all (every name maps to NOTFOUND) and
 * every request the observer's own route guard lets through is fulfilled from 127.0.0.1. Nothing leaves the machine.
 */
// The L1 extraction stage budgets are wall-clock (65-200 ms per stage): under host CPU load a stage can time out and
// the page then carries less evidence. A retry observes the page again; every assertion stays as strict (P9R0-F6).
describe("anonymous browser observation on a loopback registration site", { retry: 2 }, () => {
  const loopback = new LoopbackSite(LOOPBACK_PAGES);
  let artifacts: string;

  beforeAll(async () => { await loopback.start(); artifacts = await mkdtemp(join(tmpdir(), "p9-browser-observation-")); });
  afterAll(async () => { await loopback.stop(); if (artifacts) await rm(artifacts, { recursive: true, force: true }); });

  it("persists the same page evidence and observation hashes for a registration page without a notice", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, "/register-plain");

    expect(observed.page.completedStages).toEqual(["PAGE_METADATA", "LINKS", "FORMS", "INPUTS", "BUTTONS", "ACCESSIBILITY_LABELS", "ASSERTION_MARKER_CANDIDATES", "FRAMEWORK_HINTS"]);
    expect({
      typedEvidenceDigest: sha256Json(observed.page.typedEvidence), evidenceHash: observed.page.evidenceHash, pageContentHash: observed.page.pageContentHash,
      contentHash: observed.parent.contentHash, evidenceDigest: sha256Json(observed.parent.evidence),
    }).toEqual(LOOPBACK_NOTICE_FREE_GOLDEN);
    expect(loopback.hits.get("/register-plain")).toBe(1);
  }, 30_000);

  it("captures a notice that JavaScript renders once the document is parsed, and the real generator declares MAGIC_LINK from it", async () => {
    expect(emailVerificationNoticeShapesFromHtml(LOOPBACK_PAGES["/register-notice-js"]!)).toEqual([]);
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-js");
    expect(noticeItems(observed.page)).toEqual(["MAGIC_LINK"]);
    expect(storedText(observed)).not.toContain("confirmation link to activate");
    const generated = await generateFromObservation(observed);
    expect(generated.draft.status).toBe("STATIC_VALIDATED");
    expect(generated.parsed?.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(generated.draft.contract.entrypoints.register).toBe(`https://${LOOPBACK_HOST}/register-notice-js`);
    expect(generated.prompt).not.toMatch(/EMAIL_VERIFICATION_NOTICE|MAGIC_LINK|\bOTP\b|confirmation link/u);
  }, 30_000);

  it("keeps the visible body copy inside the page: the persisted trace records the notice shapes, never the text (P9R0-F3)", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-mixed");
    expect(noticeItems(observed.page)).toEqual(["MAGIC_LINK", "OTP"]);
    expect(observed.parent.traceStatus).toBe("saved");
    const trace = await traceApiCalls(String(observed.parent.tracePath), [NOTICE_LINK, NOTICE_CODE]);
    expect(trace.calls.length).toBeGreaterThan(10);
    expect(trace.carrying).toEqual([]);
    expect(trace.calls.some((event) => event.type === "after" && JSON.stringify(event.result ?? null).includes("MAGIC_LINK"))).toBe(true);
  }, 30_000);

  it("ignores notices that CSS hides, that sit off-screen or that are marked aria-hidden", async () => {
    expect(emailVerificationNoticeShapesFromHtml(LOOPBACK_PAGES["/register-notice-hidden"]!)).toEqual(["MAGIC_LINK"]);
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-hidden");
    expect(noticeItems(observed.page)).toEqual([]);
    expect(observed.page.completedStages).toHaveLength(8);
    const generated = await generateFromObservation(observed);
    expect(generated.draft.status).toBe("STATIC_VALIDATED");
    expect(generated.parsed?.emailVerification).toBeUndefined();
  }, 30_000);

  it("ignores a notice inside a form label", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-label");
    expect(noticeItems(observed.page)).toEqual([]);
    const generated = await generateFromObservation(observed);
    expect(generated.parsed?.emailVerification).toBeUndefined();
  }, 30_000);

  it("ignores notices that sit only in the title, script, style, noscript, template, svg, a comment or form controls", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-excluded");
    expect(noticeItems(observed.page)).toEqual([]);
    const generated = await generateFromObservation(observed);
    expect(generated.draft.status).toBe("STATIC_VALIDATED");
    expect(generated.parsed?.emailVerification).toBeUndefined();
  }, 30_000);

  it("records both shapes for mixed link and code notices, and the generator declares nothing but the diagnostic", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, "/register-notice-mixed");
    expect(noticeItems(observed.page)).toEqual(["MAGIC_LINK", "OTP"]);
    const generated = await generateFromObservation(observed);
    expect(generated.draft.status).toBe("STATIC_VALIDATED");
    expect(generated.parsed?.emailVerification).toBeUndefined();
    expect(generated.draft.validation).toMatchObject({ valid: true, emailVerificationDiagnostics: ["email_verification_notice_ambiguous"] });
  }, 30_000);

  it("ignores a notice on another page of the site and inside a frame of another host", async () => {
    const observed = await observeOnLoopback(loopback, artifacts, ["/welcome-notice", "/register-frame"]);
    expect(observed.pages.map(noticeItems)).toEqual([["MAGIC_LINK"], []]);
    expect(loopback.hits.has("/other-host-notice")).toBe(false);
    const generated = await generateFromObservation(observed);
    expect(generated.draft.contract.entrypoints.register).toBe(`https://${LOOPBACK_HOST}/register-frame`);
    expect(generated.draft.status).toBe("STATIC_VALIDATED");
    expect(generated.parsed?.emailVerification).toBeUndefined();
  }, 30_000);
});

/** Captured on the interface base b151980 with real Chromium before any P9 product change. */
const LOOPBACK_NOTICE_FREE_GOLDEN = {
  typedEvidenceDigest: "a9fc31a5b44bb90eba0709b5540d9d29dd0d45c3b120c6ef3c08900268c682c8", evidenceHash: "a9fc31a5b44bb90eba0709b5540d9d29dd0d45c3b120c6ef3c08900268c682c8",
  pageContentHash: "9aa831ab3dc78e105e77974e31e2f85f63deaf89499adcc5c086e964345cc203",
  contentHash: "e4ff92d2ce5717ed46012f83d93177a44b74429fffb951823ce0a3f392d20a00", evidenceDigest: "a9fc31a5b44bb90eba0709b5540d9d29dd0d45c3b120c6ef3c08900268c682c8",
};

const LOOPBACK_HOST = "pnine.ec-producer.example.test";
const REGISTRATION_FORM = `
  <form action="/register" method="post">
    <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
    <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" required>
    <button type="submit">Create account</button>
  </form>`;
const NOTICE_LINK = "After you sign up, we will email you a confirmation link to activate your account.";
const NOTICE_CODE = "You can also confirm your email with the code we send.";
const page = (main: string, head = "") => `<!doctype html><html><head><title>Create account</title>${head}</head><body><main id="main"><h1>Create account</h1>${main}</main></body></html>`;
const LOOPBACK_PAGES: Record<string, string> = {
  "/register-plain": `<!doctype html><html><head><title>Create account</title></head><body>
    <main><h1>Create account</h1><p>Join the community today.</p>${REGISTRATION_FORM}<p><a href="/login">Sign in</a></p></main>
  </body></html>`,
  // Rendered by script once the document is parsed: absent from the HTML, present before navigation resolves.
  "/register-notice-js": page(`${REGISTRATION_FORM}<script>document.addEventListener("DOMContentLoaded", () => {
      const notice = document.createElement("p"); notice.textContent = ${JSON.stringify(NOTICE_LINK)};
      document.getElementById("main").insertBefore(notice, document.querySelector("form"));
    });</script>`),
  "/register-notice-hidden": page(`<p style="display:none">${NOTICE_LINK}</p><p style="visibility:hidden">${NOTICE_LINK}</p><div hidden><p>${NOTICE_LINK}</p></div>
    <p style="opacity:0">${NOTICE_LINK}</p><p style="position:absolute;left:-10000px;width:600px">${NOTICE_LINK}</p><p aria-hidden="true">${NOTICE_LINK}</p>${REGISTRATION_FORM}`),
  "/register-notice-label": page(`<form action="/register" method="post">
      <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
      <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" required>
      <label class="hint">${NOTICE_LINK}</label>
      <button type="submit">Create account</button>
    </form>`),
  "/register-notice-excluded": page(`${REGISTRATION_FORM}<!-- ${NOTICE_LINK} --><script>const copy = ${JSON.stringify(NOTICE_LINK)};</script><style>/* ${NOTICE_LINK} */</style>
    <noscript>${NOTICE_LINK}</noscript><template><p>${NOTICE_LINK}</p></template><svg width="400" height="40"><text x="0" y="20">${NOTICE_LINK}</text></svg>
    <aside><select><option>${NOTICE_LINK}</option></select><textarea>${NOTICE_LINK}</textarea><button type="button">Verify your email with a link</button></aside>`, `<meta name="description" content="${NOTICE_LINK}"><title>${NOTICE_LINK}</title>`),
  "/register-notice-mixed": page(`<p>${NOTICE_LINK}</p><p>${NOTICE_CODE}</p>${REGISTRATION_FORM}`),
  "/welcome-notice": `<!doctype html><html><head><title>Welcome</title></head><body><main><h1>Welcome</h1><p>${NOTICE_LINK}</p><a href="/register-frame">Sign up</a></main></body></html>`,
  "/register-frame": page(`${REGISTRATION_FORM}<iframe src="https://other.ec-producer.example.test/other-host-notice" width="400" height="80"></iframe>`),
  "/other-host-notice": `<!doctype html><html><body><p>${NOTICE_LINK}</p></body></html>`,
};

async function observeOnLoopback(site: LoopbackSite, artifacts: string, path: string | string[]) {
  const paths = Array.isArray(path) ? path : [path];
  const pages: Array<Record<string, any>> = []; let parent: Record<string, any> = {};
  const prisma = {
    site: { findUnique: async () => ({ id: "site-loopback", domain: LOOPBACK_HOST, url: `https://${LOOPBACK_HOST}/`, status: "candidate", automationAllowed: true, notes: null, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, anonymousEnrichments: [] }) },
    browserSiteObservation: {
      create: async ({ data }: { data: Record<string, unknown> }) => (parent = { id: "observation-loopback", ...data }),
      update: async ({ data }: { data: Record<string, unknown> }) => (parent = { ...parent, ...data }),
    },
    browserPageObservation: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `page-${pages.length}`, ...data }; pages.push(row); return row; },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(pages.find((row) => row.id === where.id)!, data),
      updateMany: async () => ({ count: pages.length }),
    },
    browserPageEvidenceCheckpoint: { create: async ({ data }: { data: unknown }) => data },
  };
  const flags = { enabled: (name: string) => ["BROWSER_EXECUTION_ENABLED", "ANONYMOUS_BROWSER_OBSERVATION", "AI_READONLY_ENRICHMENT"].includes(name) };
  const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: artifacts }), loopbackBrowserFactory(site, LOOPBACK_HOST, () => chromium.launch({ headless: true, args: [...LOOPBACK_CHROMIUM_ARGS] })));
  const result = await service.observe({ siteId: "site-loopback", sourceUrls: paths.map((item) => `https://${LOOPBACK_HOST}${item}`), maxPages: paths.length, maxBrowserSeconds: 20, maxRequests: 8 * paths.length });
  expect(result.blockedReason ?? null).toBeNull();
  expect(pages).toHaveLength(paths.length);
  return { page: pages.at(-1)!, pages, parent, result };
}

type LoopbackObservation = Awaited<ReturnType<typeof observeOnLoopback>>;
function noticeItems(page: Record<string, any>) {
  return (page.typedEvidence as Array<{ type: string; value: string }>).filter((item) => item.type === "EMAIL_VERIFICATION_NOTICE").map((item) => item.value);
}
function storedText(observed: LoopbackObservation) { return JSON.stringify([observed.pages, observed.parent]); }

/** The browser half of the producer, offline: the observer's rows -> research facts -> package -> the real
 * aggregation into a manifest-bound snapshot -> the real generator with a fake model port returning the recorded empty
 * proposal (the generator assembles the evidence-proved registration itself) -> the real contract parser. */
async function generateFromObservation(observed: LoopbackObservation) {
  const parent = observed.parent;
  const source = {
    id: parent.id, sourceUrl: parent.sourceUrl, finalUrl: parent.finalUrl ?? null, observedAt: new Date("2026-10-01T00:00:00.000Z"), title: parent.title ?? null, pageStatus: parent.pageStatus ?? null,
    requestCount: parent.requestCount, browserContexts: parent.browserContexts, frameworkHints: parent.frameworkHints, observedEntrypoints: parent.observedEntrypoints, semanticTargets: parent.semanticTargets,
    forms: parent.forms, inputs: parent.inputs, buttons: parent.buttons, labels: parent.labels, captchaMarkers: parent.captchaMarkers, botWallMarkers: parent.botWallMarkers, blockedReason: parent.blockedReason ?? null,
    pageObservations: observed.pages.map((row) => ({ approvedUrl: row.approvedUrl, finalUrl: row.finalUrl ?? null, httpStatus: row.httpStatus, forms: row.forms, semanticTargets: row.semanticTargets, typedEvidence: row.typedEvidence })),
  } as BrowserObservationEvidenceSource;
  const value = createSiteEvidencePackage({ domain: LOOPBACK_HOST, resultId: null, terminalStatus: "EVIDENCE_READY", ...browserEvidence(source) });
  const row = { id: "package-loopback", resultId: null, domain: value.domain, schemaVersion: value.schemaVersion, terminalStatus: value.terminalStatus, visitedUrls: value.visitedUrls, redirects: value.redirects, facts: value.facts, counters: value.counters, packageHash: value.packageHash, provenance: { sourceIds: [source.id] } };
  const snapshot = await new PlatformEvidenceAggregationService({ siteEvidencePackage: { findMany: async () => [row] } } as never).materialize({ domain: LOOPBACK_HOST, packageIds: [row.id], acceptedEvidenceManifest: { id: "manifest-loopback", manifestHash: "a".repeat(64) } });
  let stored: Record<string, any> | null = null;
  const prisma = {
    site: { findUnique: async () => ({ id: "site-loopback", domain: LOOPBACK_HOST, status: "candidate", automationAllowed: true, accountCredentials: [] }) },
    vNextAdapterCandidateDraft: {
      findUnique: async () => stored, findUniqueOrThrow: async () => stored,
      create: async ({ data }: { data: Record<string, unknown> }) => (stored = { id: "candidate-loopback", ...data }),
      updateMany: async ({ data }: { data: Record<string, unknown> }) => { stored = { ...stored, ...data }; return { count: 1 }; },
    },
  };
  const requests: PlatformModelRequest[] = [];
  const model: PlatformModelPort = { generate: async (request) => { requests.push(request); return { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING"], q: 0 }, model: "p9-fake-model", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 }; } };
  const flags = { enabled: () => true, assertPipelineEnabled: () => undefined };
  await new PlatformAiAdapterCandidateService(prisma as never, flags as never, { materialize: async () => snapshot } as never, model).create({ manifestId: "manifest-loopback", expectedManifestHash: "a".repeat(64) });
  expect(requests).toHaveLength(1);
  const draft = stored! as Record<string, any>;
  return { draft, parsed: parseVNextAdapterCandidateDraft(draft.contract), prompt: `${requests[0]!.system}\n${requests[0]!.input}` };
}
function sha256Json(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
