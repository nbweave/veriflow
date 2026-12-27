import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { PlacementFulfillmentApiError } from "./placement-fulfillment-api-repository";
import { ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA } from "@veriflow/shared";

// Root2692: the worker side of ONE login e-mail-code confirmation on the same live page. Helpers below are copied
// verbatim from identity-discovery-runtime.behavior.test.ts (itself copied from login-post-submit-runtime); the API is a
// double. Synthetic values only: no mailbox, site, browser or network.

function loginState() {
  const surfaceId = "login-surface";
  const identifier = { actionId: "identifier-action", controlId: "identifier-control", tool: "FILL", valueRef: "LOGIN_IDENTIFIER", derivedIntent: "FIELD_INPUT" };
  const password = { actionId: "password-action", controlId: "password-control", tool: "FILL", valueRef: "PASSWORD", derivedIntent: "FIELD_INPUT" };
  const commit = { actionId: "login-commit", controlId: "commit-control", tool: "CLICK", derivedIntent: "LOGIN_SUBMIT" };
  return {
    observationId: "pre-submit-login",
    blockers: [] as Array<{ code: string }>,
    page: { kind: "LOGIN" },
    site: { location: { path: "/login" } },
    session: { credentialPath: "EXISTING_ACCOUNT" },
    surfaces: [{ surfaceId, active: true, role: "LOGIN", commit: { kind: "SUBMIT" }, blockers: [] as string[] }],
    controls: [
      { controlId: "identifier-control", surfaceId, kind: "INPUT", accessibleName: null },
      { controlId: "password-control", surfaceId, kind: "INPUT", accessibleName: null },
      { controlId: "commit-control", surfaceId, kind: "BUTTON", accessibleName: null },
    ],
    actions: [identifier, password, commit],
  };
}

function cleanLoginClaim(claimExpiresAt = new Date(Date.now() + 60_000).toISOString()) {
  return {
    claim: {
      workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "CLEAN_LOGIN", generation: 1,
      claimAttempt: 1, claimExpiresAt, allowedEffects: "LIVE",
    },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1",
      leaseOwner: "owner-1",
      leaseGeneration: 1,
      entryPath: "/",
      accountRouteKind: null,
      existingCredentialRef: "credential-1",
      targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
      credential: {
        kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
        email: "user@example.test", credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref",
      },
    },
    current: {},
  };
}

type ObservedControls = {
  surfaces: ReadonlyArray<{ surfaceId: string }>;
  controls: ReadonlyArray<{ surfaceId: string | null; kind?: string; accessibleName?: string | null }>;
};
type SyntheticElement = {
  tagName: string; type?: string; hidden: boolean; textContent: string; form: SyntheticElement | null; children: SyntheticElement[];
  getAttribute(name: string): string | null; getClientRects(): unknown[]; closest(selector: string): SyntheticElement | null; querySelectorAll(selector: string): SyntheticElement[];
};

/** A synthetic page that still matches the observed state: one visible form per surface and one visible control per
 * snapshot control, in snapshot order, with tag/type from the control kind and aria-label from its accessible name. */
function observedSyntheticDom(state: ObservedControls) {
  const element = (tagName: string, label: string | null | undefined, type?: string) => {
    const node: SyntheticElement = {
      tagName, type, hidden: false, textContent: "", form: null, children: [],
      getAttribute: (name) => name === "aria-label" && typeof label === "string" ? label : null,
      getClientRects: () => [{ width: 1, height: 1 }],
      closest: (selector) => selector !== "form" ? null : tagName === "FORM" ? node : node.form,
      querySelectorAll: () => node.children,
    };
    return node;
  };
  const control = (observed: ObservedControls["controls"][number]) => observed.kind === "BUTTON" ? element("BUTTON", observed.accessibleName, "submit")
    : observed.kind === "CHECKBOX" ? element("INPUT", observed.accessibleName, "checkbox")
      : observed.kind === "SELECT" ? element("SELECT", observed.accessibleName, "select-one")
        : observed.kind === "LINK" ? element("A", observed.accessibleName, "") : element("INPUT", observed.accessibleName, "text");
  const forms = state.surfaces.map((surface) => {
    const form = element("FORM", null);
    form.children = state.controls.filter((observed) => observed.surfaceId === surface.surfaceId).map((observed) => Object.assign(control(observed), { form }));
    return form;
  });
  const loose = state.controls.filter((observed) => !observed.surfaceId).map(control);
  const all = [...forms.flatMap((form) => [form, ...form.children]), ...loose];
  const document = {
    querySelectorAll: (selector: string) => {
      const parts = selector.split(",").map((part) => part.trim());
      return all.filter((node) => parts.includes(node.tagName === "FORM" ? "form" : "input"));
    },
  };
  return { forms, loose, document, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) };
}

/**
 * Fake `page.locator` for `form:visible >> nth(s) >> controls >> nth(c)` and `loose >> nth(c)`. Each resolved target
 * keeps the test's own mocks and gains a per-target evaluate: the serialized current-control identity read runs in a
 * fresh realm (only the synthetic DOM in scope) against the element at that target's own nth position. Every other
 * callback keeps the fake's prior behavior: the target's own evaluate, or `otherwise`, else the TypeError of a
 * locator that has no evaluate (the bound login name read then stays unread, as before).
 */
function observedControlLocators(state: ObservedControls, target: (controlIndex: number, surfaceIndex: number | null) => object, otherwise?: (pageFunction: unknown, arg: unknown) => unknown) {
  const dom = observedSyntheticDom(state);
  const resolved = (surfaceIndex: number | null, controlIndex: number) => {
    const base = target(controlIndex, surfaceIndex) as { evaluate?: (pageFunction: unknown, arg: unknown) => unknown };
    return {
      ...base,
      evaluate: vi.fn(async (pageFunction: unknown, arg?: unknown) => {
        const source = typeof pageFunction === "function" ? Function.prototype.toString.call(pageFunction) : "";
        if (source.includes("readCurrentControlIdentity")) {
          const node = surfaceIndex === null ? dom.loose[controlIndex] : dom.forms[surfaceIndex]?.children[controlIndex];
          if (!node) throw new Error("synthetic locator resolved no element");
          return JSON.parse(JSON.stringify(runInNewContext(`(${source})(node, arg)`, { node, arg, document: dom.document, getComputedStyle: dom.getComputedStyle }, { timeout: 1_000 })));
        }
        if (typeof base.evaluate === "function") return base.evaluate(pageFunction, arg);
        if (otherwise) return otherwise(pageFunction, arg);
        throw new TypeError("locator.evaluate is not a function");
      }),
    };
  };
  return vi.fn((selector: string) => ({
    nth: vi.fn((first: number) => selector.startsWith("form") ? { locator: vi.fn(() => ({ nth: vi.fn((controlIndex: number) => resolved(first, controlIndex)) })) } : resolved(null, first)),
  }));
}

const ORIGIN = "https://site.test";
const SUBJECT = "user@example.test";
const LOGIN = "user_name";
const CODE = "482913";
const ARTIFACT = "0123456789abcdef01234567";
const SCOPE = { origin: ORIGIN, subject: SUBJECT, loginIdentifier: LOGIN, binding: "synthetic-api-bound-discovery", expiresAt: "", schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA,
  purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, entrypointPath: "/welcome" };
const html = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const LANDING = html(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/logout">Log out</a>`);
const SETTINGS = html(`<form method="post" action="/save"><input type="email" name="email" value="${SUBJECT}"><button>Save</button></form>`);

function capability(overrides: Record<string, unknown> = {}) {
  return { schema: LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA, credentialRef: "credential-1", siteHost: "site.test", mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
    maxConfirmationSubmits: 1, expiresAt: new Date(Date.now() + 600_000).toISOString(), ...overrides };
}

/** The page a site shows after the login: one VERIFICATION form with one code field and one submit. */
function codeState(options: { submits?: number; observationId?: string } = {}) {
  const surfaceId = "code-surface";
  const submits = Array.from({ length: options.submits ?? 1 }, (_, index) => ({ actionId: `code-submit-${index}`, controlId: `code-submit-control-${index}`, tool: "CLICK", derivedIntent: "EMAIL_VERIFICATION_SUBMIT" }));
  return {
    observationId: options.observationId ?? "post-submit-code-page",
    blockers: [] as Array<{ code: string }>,
    page: { kind: "UNKNOWN" },
    site: { location: { path: "/login/confirm" } },
    session: { credentialPath: "EXISTING_ACCOUNT" },
    surfaces: [{ surfaceId, active: true, role: "VERIFICATION", formFingerprint: "sha256:code-form", commit: { kind: "NATIVE_FORM" }, blockers: [] as string[] }],
    controls: [
      { controlId: "code-control", surfaceId, kind: "INPUT", accessibleName: null, semanticRole: "EMAIL_VERIFICATION_CODE", disabled: false, capabilities: ["FILL"] },
      ...submits.map((submit) => ({ controlId: submit.controlId, surfaceId, kind: "BUTTON", accessibleName: null, semanticRole: "UNKNOWN", disabled: false, capabilities: ["CLICK"] })),
    ],
    actions: [{ actionId: "code-action", controlId: "code-control", tool: "FILL", valueRef: "EMAIL_VERIFICATION_CODE", derivedIntent: "FIELD_INPUT" }, ...submits],
  };
}

/** Root3498 review: synthetic post-login or discovery-GET pages. "twoFactorLink": a loose code-worded LINK; "verificationCheckbox": a
 * code-worded CHECKBOX in a VERIFICATION form (both recognised as CODE_PAGE, neither a fillable code input). */
type LateKind = "interstitial" | "changing" | "twoFactorLink" | "verificationCheckbox";
function lateState(base: ReturnType<typeof loginState>, kind: LateKind, serial: number) {
  const plain = { ...base, observationId: `post-login-${kind}`, surfaces: [] as any[], controls: [] as any[], actions: [] as any[],
    hashes: { executionStateHash: kind === "changing" ? `sha256:changing-${serial}` : `sha256:${kind}` } };
  if (kind === "twoFactorLink") {
    return { ...plain, controls: [{ controlId: "tfa-link", surfaceId: null, kind: "LINK", accessibleName: "Two-factor authentication", semanticRole: "EMAIL_VERIFICATION_CODE", disabled: false, capabilities: ["CLICK"] }],
      actions: [{ actionId: "tfa-link-action", controlId: "tfa-link", tool: "CLICK", derivedIntent: "NAVIGATE" }] };
  }
  if (kind === "verificationCheckbox") {
    return { ...plain, surfaces: [{ surfaceId: "prefs", active: true, role: "VERIFICATION", formFingerprint: "sha256:prefs", commit: { kind: "NATIVE_FORM" }, blockers: [] as string[] }],
      controls: [{ controlId: "verify-box", surfaceId: "prefs", kind: "CHECKBOX", accessibleName: "Email verification", semanticRole: "EMAIL_VERIFICATION_CODE", disabled: false, capabilities: ["CHECK"] },
        { controlId: "prefs-save", surfaceId: "prefs", kind: "BUTTON", accessibleName: "Save", semanticRole: "UNKNOWN", disabled: false, capabilities: ["CLICK"] }],
      actions: [{ actionId: "verify-box-action", controlId: "verify-box", tool: "CHECK", derivedIntent: "FIELD_INPUT" }] };
  }
  return plain;
}

type RunOptions = {
  discovery?: boolean; capability?: Record<string, unknown> | null; wait?: unknown; waitThrows?: boolean; consumeThrows?: boolean;
  codeFormRemains?: boolean; submits?: number; claimMs?: number; pageMovesDuringWait?: boolean; confirmationClickThrows?: boolean; loggedInAfter?: boolean;
  noCodePage?: boolean; lease?: unknown; leaseThrows?: boolean; leaseMs?: number;
  leaseError?: unknown; waitError?: unknown; confirmationAdmitError?: unknown;
  /** Root3302: the confirmation click sends one same-origin POST; its reply arrives `atMs` simulated ms later (never when
   * null) and then clears the code form or leaves it. Simulated time: Date.now advances only through page.waitForTimeout. */
  reply?: { atMs: number | null; clears: boolean; status?: number };
  /** Root3302: simulated ms the mail wait leaves before the claim end (the wait consumes the rest). */
  remainingAfterWaitMs?: number;
  /** Root3302: a page without the event API (no reply watch: the fixed settle applies). */
  noEventApi?: boolean;
  /** Root3498 M3: simulated ms after the confirmation click when the site moves on by itself (a new document without the
   * code form), independent of the reply. */
  formClearsAtMs?: number;
  /** Root3498 M3: simulated ms after the confirmation click when a new document still showing the code form loads. */
  formReloadsAtMs?: number;
  /** Root3498 M4: what the first post-login reads show, in order, before the page settles on its usual state. */
  postLoginReads?: ReadonlyArray<LateKind>;
  /** Root3498 review: post-login reads (1-based, counted after the LOGIN click and before any GET) that throw. */
  postLoginReadThrows?: readonly number[];
  /** Root3498 review: a discovery GET to this path lands on one of the non-code pages below (read only by the challenge check). */
  pageOnGet?: { path: string; kind: Exclude<LateKind, "interstitial" | "changing"> };
  /** Root3498 review M3: between these simulated ms after the confirmation click the code form is hidden on the same document. */
  formHiddenBetweenMs?: readonly [number, number];
  /** Root3498 M4: a discovery GET to this path lands on an e-mail-code page. */
  codePageOnGet?: string;
  /** Root3498 M4: the private stop-evidence directory (as in identity-discovery-runtime.behavior.test.ts). */
  artifactsDir?: string;
};

function run(options: RunOptions = {}) {
  const discovery = options.discovery !== false;
  const repository = {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(),
    admit: vi.fn(async (_workRef: string, body: any) => {
      if (body.verificationArtifactRef && options.confirmationAdmitError) throw options.confirmationAdmitError;
      return body.verificationArtifactRef
        ? { mutationIntentRef: "confirm-mutation-1", operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT" }
        : { mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" };
    }),
    leaseLoginEmailConfirmation: vi.fn(async () => {
      if (options.leaseThrows) throw new Error("API_409:LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE");
      if (options.leaseError) throw options.leaseError;
      sim.leaseEnd = Date.now() + (options.leaseMs ?? 180_000);
      return options.lease ?? { kind: "READY", claimExpiresAt: new Date(sim.leaseEnd).toISOString() };
    }),
    waitForLoginEmailConfirmation: vi.fn(async () => {
      if (options.remainingAfterWaitMs !== undefined) sim.offset += Math.max(0, sim.leaseEnd - Date.now() - options.remainingAfterWaitMs);
      if (options.pageMovesDuringWait) current = `${ORIGIN}/elsewhere`;
      if (options.waitThrows) throw new Error("API_503:synthetic");
      if (options.waitError) throw options.waitError;
      return options.wait ?? { kind: "CODE", artifactRef: ARTIFACT, code: CODE };
    }),
    consumeLoginEmailConfirmation: vi.fn(async () => {
      if (options.consumeThrows) throw new Error("API_409:LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
      return { artifactRef: ARTIFACT, claimed: true };
    }),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_pre_dispatch"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
    vi.fn(async () => ({ loginIdentifier: LOGIN, password: "runtime-only-secret", email: SUBJECT })) as never, authStates as never,
    undefined, undefined, options.artifactsDir ? { artifactsDir: options.artifactsDir } : undefined);
  const preSubmit = loginState();
  const code = codeState({ submits: options.submits });
  // The completed login's reference digests the state's execution hash; the double carries a fixed one.
  const after = { ...preSubmit, observationId: "post-confirmation-read", hashes: { executionStateHash: "sha256:synthetic-post-confirmation" } };
  let phase: "login" | "code" | "after" = "login";
  const hiddenNow = () => {
    const window = options.formHiddenBetweenMs;
    if (!window || sim.clickAt === null) return false;
    const since = sim.offset - sim.clickAt;
    return since >= window[0] && since < window[1];
  };
  const stateNow = () => phase === "login" ? preSubmit : phase === "code" && !options.noCodePage ? (hiddenNow() ? { ...after, observationId: "code-form-hidden" } : code) : after;
  const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
  const routes: Record<string, string> = { [`${ORIGIN}/home`]: LANDING, [`${ORIGIN}/settings`]: SETTINGS, [`${ORIGIN}/profile/edit`]: html("<p>none</p>") };
  let current = `${ORIGIN}/welcome`;
  // Root3302: page events and a simulated clock, only for the reply cases (other cases keep the plain fakes' behavior).
  // offset/clickAt/postClickObserveAt are simulated offsets; leaseEnd/postClickObserveNow are absolute times on the same simulated Date.now.
  const sim = { offset: 0, leaseEnd: 0, clickAt: null as number | null, postClickObserveAt: null as number | null, postClickObserveNow: null as number | null, delivered: false, cleared: false, reloaded: false };
  const simulated = Boolean(options.reply || options.remainingAfterWaitMs !== undefined || options.formClearsAtMs !== undefined || options.formReloadsAtMs !== undefined || options.formHiddenBetweenMs);
  if (simulated) { const realNow = Date.now.bind(Date); vi.spyOn(Date, "now").mockImplementation(() => realNow() + sim.offset); }
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  const emit = (event: string, value: unknown) => { for (const handler of [...(handlers.get(event) ?? [])]) handler(value); };
  const mainFrame = {};
  const confirmRequest = { isNavigationRequest: () => false, frame: () => mainFrame, url: () => `${ORIGIN}/login/confirm`, method: () => "POST",
    postDataBuffer: () => Buffer.from("confirmation=1"), headers: () => ({ "content-type": "application/x-www-form-urlencoded" }),
    response: async () => ({ status: () => options.reply?.status ?? 200 }) };
  const deliver = () => {
    const reply = options.reply;
    if (!reply || sim.clickAt === null || sim.delivered || reply.atMs === null || sim.offset - sim.clickAt < reply.atMs) return;
    sim.delivered = true;
    if (reply.clears) { phase = "after"; current = `${ORIGIN}/home`; }
    emit("requestfinished", confirmRequest);
  };
  // Root3498 M3: the site's own later moves after the confirmation click (never caused by the worker).
  const later = () => {
    if (sim.clickAt === null) return;
    const since = sim.offset - sim.clickAt;
    if (options.formClearsAtMs !== undefined && !sim.cleared && since >= options.formClearsAtMs) {
      sim.cleared = true; phase = "after"; current = `${ORIGIN}/home`; emit("domcontentloaded", undefined);
    }
    if (options.formReloadsAtMs !== undefined && !sim.reloaded && since >= options.formReloadsAtMs) { sim.reloaded = true; emit("domcontentloaded", undefined); }
  };
  const browserPage = {
    goto: vi.fn(async (url: string) => {
      if (!(url in routes)) throw new Error(`unexpected GET ${url}`);
      current = url; const body = Buffer.from(routes[url]!);
      return { url: () => url, status: () => 200, fromServiceWorker: () => false, request: () => ({ url: () => url, redirectedFrom: () => null }),
        allHeaders: async () => ({ "content-type": "text/html; charset=utf-8" }), body: async () => body };
    }),
    evaluate: vi.fn(async (fn: unknown) => {
      const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
      if (source.includes("VERIFICATION_SELECTOR")) return null;
      if (source.includes("one-time-code")) return false;
      if (source.includes("passwordVisible")) return options.loggedInAfter && phase === "after" ? { passwordVisible: false, logoutVisible: true, path: "/home" } : { passwordVisible: false, logoutVisible: false, path: "/login/confirm" };
      return undefined;
    }),
    locator: vi.fn((selector: string) => observedControlLocators(stateNow() as never, () => locator)(selector)),
    waitForTimeout: vi.fn(async (ms: number) => { if (simulated) { sim.offset += ms; deliver(); later(); } }),
    waitForLoadState: vi.fn(async () => undefined),
    on: options.noEventApi ? undefined : vi.fn((event: string, handler: (value: unknown) => void) => { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event)!.add(handler); }),
    off: options.noEventApi ? undefined : vi.fn((event: string, handler: (value: unknown) => void) => { handlers.get(event)?.delete(handler); }),
    url: vi.fn(() => current), mainFrame: vi.fn(() => mainFrame),
  };
  let clicks = 0;
  locator.click.mockImplementation(async () => {
    clicks += 1;
    if (clicks === 1) { phase = "code"; current = options.noCodePage ? `${ORIGIN}/home` : `${ORIGIN}/login/confirm`; return; }
    if (options.confirmationClickThrows) throw new Error("synthetic click failure");
    if (options.reply) { sim.clickAt = sim.offset; emit("request", confirmRequest); deliver(); return; }
    if (simulated) { sim.clickAt = sim.offset; return; }
    if (!options.codeFormRemains) { phase = "after"; current = `${ORIGIN}/home`; }
  });
  const context = { cookies: vi.fn(async () => []), storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](browserPage, context)) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  // Root3498: every read, with the click count, the discovery GETs so far and the simulated time, for the bounded-read cases.
  const reads: Array<{ clicks: number; gets: number; offset: number; now: number; observationId: string }> = [];
  const postLogin = [...(options.postLoginReads ?? [])];
  let changing = 0;
  const lateRead = () => {
    const kind = clicks === 1 ? postLogin.shift() : undefined;
    if (!kind) return null;
    changing += 1;
    // A page with no fillable code form yet; "changing" reads never repeat their hash, the others do.
    return lateState(preSubmit, kind, changing);
  };
  let postLoginReadCount = 0;
  const observe = vi.spyOn(runtime as any, "observe").mockImplementation((async () => {
    if (clicks >= 2 && sim.postClickObserveAt === null) { sim.postClickObserveAt = sim.offset; sim.postClickObserveNow = Date.now(); }
    const gets = browserPage.goto.mock.calls.length;
    if (clicks === 1 && gets === 0 && options.postLoginReadThrows) {
      postLoginReadCount += 1;
      if (options.postLoginReadThrows.includes(postLoginReadCount)) {
        reads.push({ clicks, gets, offset: sim.offset, now: Date.now(), observationId: "THROWN" });
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
    }
    const onGet = options.pageOnGet && gets > 0 && current === `${ORIGIN}${options.pageOnGet.path}` ? { ...lateState(preSubmit, options.pageOnGet.kind, 0), observationId: `discovery-get-${options.pageOnGet.kind}` } : null;
    const state = onGet ?? lateRead() ?? (options.codePageOnGet && gets > 0 && current === `${ORIGIN}${options.codePageOnGet}` ? codeState({ observationId: "discovery-get-code-page" }) : stateNow());
    reads.push({ clicks, gets, offset: sim.offset, now: Date.now(), observationId: state.observationId });
    return state;
  }) as never);
  vi.spyOn(runtime as any, "plannedActions")
    .mockResolvedValueOnce(preSubmit.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT"))
    .mockResolvedValueOnce(preSubmit.actions);
  const loaded = cleanLoginClaim(new Date(Date.now() + (options.claimMs ?? 300_000)).toISOString()) as any;
  if (discovery) loaded.execution.accountProof = { ...SCOPE, expiresAt: new Date(Date.now() + 300_000).toISOString() };
  if (options.capability !== null) loaded.execution.loginEmailConfirmation = options.capability ?? capability();
  return { runtime, repository, authStates, locator, browserPage, loaded, observe, sim, handlers, reads };
}

const noCodeIn = (value: unknown) => expect(JSON.stringify(value)).not.toContain(CODE);
const codeFills = (h: ReturnType<typeof run>) => h.locator.fill.mock.calls.filter((call) => (call as unknown[])[0] === CODE);

describe("login e-mail-code confirmation in identity discovery (Root2692)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("default discovery (no capability) stops typed on the code page: no mailbox wait, no fill, no second admit, no GET", async () => {
    const h = run({ capability: null });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [], mutationIntentRef: "login-mutation-1",
      loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } });
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
    expect(h.repository.admit).toHaveBeenCalledTimes(1);
    expect(h.locator.click).toHaveBeenCalledTimes(1);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    expect(h.authStates.save).not.toHaveBeenCalled();
  });

  it("with the capability: one wait, one fill, one admitted submit, one consume, one click on the same page, then discovery only observes", async () => {
    const h = run();
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(h.repository.waitForLoginEmailConfirmation).toHaveBeenCalledTimes(1);
    const [workRef, waitBody] = h.repository.waitForLoginEmailConfirmation.mock.calls[0] as unknown as [string, any];
    expect(workRef).toBe("work_123");
    expect(waitBody).toEqual({ workerId: "worker-1", loginMutationIntentRef: "login-mutation-1", timeoutMs: expect.any(Number) });
    expect(waitBody.timeoutMs).toBeGreaterThanOrEqual(5_000);
    expect(waitBody.timeoutMs).toBeLessThanOrEqual(120_000);
    expect(codeFills(h)).toHaveLength(1);
    expect(h.repository.admit).toHaveBeenCalledTimes(2);
    const confirmAdmit = h.repository.admit.mock.calls[1]![1];
    expect(confirmAdmit).toMatchObject({ workerId: "worker-1", selectedActionId: "code-submit-0", verificationArtifactRef: ARTIFACT, verificationValue: CODE });
    expect(confirmAdmit.pageState.observationId).toBe("post-submit-code-page");
    expect(h.repository.consumeLoginEmailConfirmation).toHaveBeenCalledWith("work_123", { workerId: "worker-1", artifactRef: ARTIFACT });
    expect(h.locator.click).toHaveBeenCalledTimes(2);
    const order = (mock: { mock: { invocationCallOrder: number[] } }, index = 0) => mock.mock.invocationCallOrder[index]!;
    expect(order(h.repository.waitForLoginEmailConfirmation)).toBeLessThan(order(h.locator.fill, 2));
    expect(order(h.locator.fill, 2)).toBeLessThan(order(h.repository.admit, 1));
    expect(order(h.repository.admit, 1)).toBeLessThan(order(h.repository.consumeLoginEmailConfirmation));
    expect(order(h.repository.consumeLoginEmailConfirmation)).toBeLessThan(order(h.locator.click, 1));
    // Discovery then only observes, exactly as before; the result is an observation, never a proof or a saved session.
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES", mutationIntentRef: "login-mutation-1",
      loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true } });
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    expect(result).not.toHaveProperty("accountProofRef");
    expect(result).not.toHaveProperty("authStateRef");
    expect(h.authStates.save).not.toHaveBeenCalled();
    noCodeIn(result);
  });

  it.each(["MAILBOX_UNBOUND", "MAILBOX_UNAVAILABLE", "MAIL_AUTH_FAILED", "NO_FRESH_CODE", "AMBIGUOUS_CODE", "LOGIN_INTENT_UNBOUND", "CAPABILITY_INVALID"] as const)(
    "an API answer %s stops typed without any fill, admission or submit", async (reason) => {
      const h = run({ wait: { kind: "UNAVAILABLE", reason } });
      const result = await h.runtime.execute(h.loaded, "worker-1") as any;
      expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "UNAVAILABLE", reason } });
      expect(codeFills(h)).toHaveLength(0);
      expect(h.repository.admit).toHaveBeenCalledTimes(1);
      expect(h.repository.consumeLoginEmailConfirmation).not.toHaveBeenCalled();
      expect(h.locator.click).toHaveBeenCalledTimes(1);
      expect(h.browserPage.goto).not.toHaveBeenCalled();
    });

  it("a failed wait callback is CALLBACK_FAILED, with nothing filled or submitted", async () => {
    const h = run({ waitThrows: true });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "CALLBACK_FAILED" } });
    expect(codeFills(h)).toHaveLength(0);
    expect(h.repository.admit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an expired capability", { expiresAt: new Date(Date.now() - 1_000).toISOString() }],
    ["another credential's capability", { credentialRef: "credential-2" }],
    ["another site's capability", { siteHost: "other.test" }],
    ["a capability with an extra key", { extra: true }],
  ] as const)("%s is no capability: typed stop, the mailbox is never asked", async (_label, overrides) => {
    const h = run({ capability: capability(overrides) });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } });
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
  });

  it("an ordinary 45 s login claim is renewed by the lease BEFORE the wait, and the worker's claim follows the renewed end", async () => {
    const h = run({ claimMs: 45_000 });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED" } });
    expect(h.repository.leaseLoginEmailConfirmation).toHaveBeenCalledWith("work_123", { workerId: "worker-1", loginMutationIntentRef: "login-mutation-1" });
    expect(h.repository.leaseLoginEmailConfirmation.mock.invocationCallOrder[0]!).toBeLessThan(h.repository.waitForLoginEmailConfirmation.mock.invocationCallOrder[0]!);
    const leased = Date.parse((await h.repository.leaseLoginEmailConfirmation.mock.results[0]!.value as any).claimExpiresAt);
    expect(Date.parse(h.loaded.claim.claimExpiresAt)).toBe(leased);
    expect((h.repository.waitForLoginEmailConfirmation.mock.calls[0] as unknown as [string, any])[1].timeoutMs).toBeGreaterThanOrEqual(100_000);
  });

  it("a renewed claim still too short is CLAIM_DEADLINE before any mailbox wait", async () => {
    const h = run({ claimMs: 20_000, leaseMs: 20_000 });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "CLAIM_DEADLINE" } });
    expect(h.repository.leaseLoginEmailConfirmation).toHaveBeenCalledTimes(1);
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
  });

  it("a lease refusal stops typed (its reason) and a failed lease callback is CALLBACK_FAILED, both before any mailbox wait", async () => {
    const refused = run({ lease: { kind: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" } });
    expect(await refused.runtime.execute(refused.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" } });
    expect(refused.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const failed = run({ leaseThrows: true });
    expect(await failed.runtime.execute(failed.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "CALLBACK_FAILED" } });
    expect(failed.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
  });

  it("Root2966: a failed callback keeps only its stage and failure kind as one closed token", async () => {
    const apiError = (operation: string, failureClass: "TRANSIENT" | "DETERMINISTIC", code: string, status: number | null) =>
      new PlacementFulfillmentApiError(operation as never, failureClass, code, status);
    const cases: Array<[RunOptions, string]> = [
      [{ leaseError: apiError("login-email-confirmation-lease", "DETERMINISTIC", "API_409:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_LEASE_FAILED", 409) }, "LEASE_HTTP_4XX"],
      [{ waitError: apiError("login-email-confirmation-wait", "TRANSIENT", "API_TIMEOUT:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_WAIT_TIMED_OUT", null) }, "WAIT_TIMEOUT"],
      [{ waitError: apiError("login-email-confirmation-wait", "TRANSIENT", "API_TRANSPORT:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_WAIT_FAILED", null) }, "WAIT_TRANSPORT"],
      [{ waitError: apiError("login-email-confirmation-wait", "DETERMINISTIC", "LOGIN_EMAIL_CONFIRMATION_ANSWER_INVALID", null) }, "WAIT_ANSWER_INVALID"],
      [{ confirmationAdmitError: apiError("admit", "TRANSIENT", "API_500:PLACEMENT_FULFILLMENT_ADMIT_FAILED", 500) }, "ADMIT_HTTP_5XX"],
      [{ leaseThrows: true }, "LEASE_UNKNOWN"],
      [{ waitThrows: true }, "WAIT_UNKNOWN"],
    ];
    for (const [options, token] of cases) {
      vi.restoreAllMocks();
      const h = run(options);
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ outcome: "CHALLENGE_STOP" });
      expect((result as { loginEmailConfirmation?: unknown }).loginEmailConfirmation).toEqual({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: token });
      const serialized = JSON.stringify(result);
      for (const secret of [CODE, "CLAIM_STALE", "PLACEMENT_FULFILLMENT", "synthetic", "409", "500"]) expect(serialized).not.toContain(secret);
      expect(h.repository.consumeLoginEmailConfirmation).not.toHaveBeenCalled();
      if (token.startsWith("LEASE_")) expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
      if (!token.startsWith("ADMIT_")) expect(codeFills(h)).toHaveLength(0);
    }
  });

  it("Root2997: a listed refusal rides beside an HTTP-class token only; unlisted or non-HTTP refusals stay absent", async () => {
    const refused = (status: number | null, code: string, refusal: unknown) => new PlacementFulfillmentApiError("admit", "DETERMINISTIC", code, status, undefined, refusal as never);
    const cases: Array<[RunOptions, Record<string, unknown>]> = [
      [{ confirmationAdmitError: refused(409, "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING") },
        { callbackFailure: "ADMIT_HTTP_4XX", callbackRefusal: "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING" }],
      [{ leaseError: refused(500, "API_500:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_LEASE_FAILED", "TASK_CALLBACK_FAILED") }, { callbackFailure: "LEASE_HTTP_5XX", callbackRefusal: "TASK_CALLBACK_FAILED" }],
      [{ confirmationAdmitError: refused(409, "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED", "NOT_LISTED") }, { callbackFailure: "ADMIT_HTTP_4XX" }],
      [{ waitError: refused(null, "API_TIMEOUT:PLACEMENT_FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_WAIT_TIMED_OUT", "LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE") }, { callbackFailure: "WAIT_TIMEOUT" }],
      [{ leaseThrows: true }, { callbackFailure: "LEASE_UNKNOWN" }],
    ];
    for (const [options, extra] of cases) {
      vi.restoreAllMocks();
      const h = run(options);
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect((result as { loginEmailConfirmation?: unknown }).loginEmailConfirmation).toEqual({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED", ...extra });
      const serialized = JSON.stringify(result);
      for (const secret of [CODE, "NOT_LISTED", "PLACEMENT_FULFILLMENT"]) expect(serialized).not.toContain(secret);
      expect(h.repository.consumeLoginEmailConfirmation).not.toHaveBeenCalled();
    }
  });

  it("a code page with two submits is PAGE_AMBIGUOUS before any mailbox wait", async () => {
    const h = run({ submits: 2 });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "PAGE_AMBIGUOUS" } });
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
  });

  it("a page that moved during the wait is PAGE_CHANGED: the code is never typed", async () => {
    const h = run({ pageMovesDuringWait: true });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "PAGE_CHANGED" } });
    expect(codeFills(h)).toHaveLength(0);
    expect(h.repository.admit).toHaveBeenCalledTimes(1);
  });

  it("a refused consume is NOT_DISPATCHED: admitted, never clicked", async () => {
    const h = run({ consumeThrows: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "NOT_DISPATCHED", mutationIntentRef: "confirm-mutation-1", reason: "CONSUME_REFUSED" } });
    expect(h.locator.click).toHaveBeenCalledTimes(1);
    noCodeIn(result);
  });

  it("a code form still shown after the one submit stops: no second wait, admission or click, no discovery GET", async () => {
    const h = run({ codeFormRemains: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    expect(h.repository.waitForLoginEmailConfirmation).toHaveBeenCalledTimes(1);
    expect(h.repository.admit).toHaveBeenCalledTimes(2);
    expect(h.locator.click).toHaveBeenCalledTimes(2);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
  });

  it("a confirmation click that throws is SUBMITTED/UNCERTAIN and stops: never retried, no discovery GET", async () => {
    const h = run({ confirmationClickThrows: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "UNCERTAIN", codeFormCleared: false } });
    expect(h.locator.click).toHaveBeenCalledTimes(2);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    expect(h.authStates.save).not.toHaveBeenCalled();
  });

  it("an ordinary discovery login with no code page is unchanged by the capability: no confirmation call, no report", async () => {
    const h = run({ noCodePage: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    expect(result).not.toHaveProperty("loginEmailConfirmation");
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
    expect(h.repository.admit).toHaveBeenCalledTimes(1);
  });
});

describe("login e-mail-code confirmation in an ordinary existing-account login (Root2692)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("with the capability, the confirmation runs before the authentication read and the login completes only on the usual evidence", async () => {
    const h = run({ discovery: false, loggedInAfter: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED", mutationIntentRef: "login-mutation-1",
      loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true } });
    expect(h.repository.admit).toHaveBeenCalledTimes(2);
    noCodeIn(result);
  });

  it("a cleared code form is not authentication: without the usual evidence the login stays uncertain and carries the report", async () => {
    const h = run({ discovery: false, loggedInAfter: false });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "login-mutation-1",
      loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: true } });
    noCodeIn(result);
  });

  it("without a capability the code page is reported, the outcome is today's uncertain login, and no new call is made", async () => {
    const h = run({ discovery: false, capability: null });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } });
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
    expect(h.repository.admit).toHaveBeenCalledTimes(1);
    expect(h.observe).toHaveBeenCalledTimes(3);   // entry, after fill, after submit: the ordinary sequence, no extra read
  });

  it("an unavailable code keeps the login uncertain with nothing typed or submitted", async () => {
    const h = run({ discovery: false, wait: { kind: "UNAVAILABLE", reason: "NO_FRESH_CODE" } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", loginEmailConfirmation: { state: "UNAVAILABLE", reason: "NO_FRESH_CODE" } });
    expect(codeFills(h)).toHaveLength(0);
    expect(h.locator.click).toHaveBeenCalledTimes(1);
  });
});

describe("Root3302: the one confirmation submit's reply is awaited (bounded) before its one read", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  // Exactly one confirmation: one admitted confirmation intent, one consume, one confirmation click (the other is the login).
  const oneConfirmation = (h: ReturnType<typeof run>) => {
    expect(h.repository.admit.mock.calls.filter((call) => (call as unknown as [string, any])[1].verificationArtifactRef)).toHaveLength(1);
    expect(h.repository.consumeLoginEmailConfirmation).toHaveBeenCalledTimes(1);
    expect(codeFills(h)).toHaveLength(1);
    expect(h.locator.click).toHaveBeenCalledTimes(2);
    expect(h.repository.waitForLoginEmailConfirmation).toHaveBeenCalledTimes(1);
  };
  // Both passive watches (login and confirmation) are stopped: no page listener is left behind.
  const noListenerLeft = (h: ReturnType<typeof run>) => expect([...h.handlers.values()].every((set) => set.size === 0)).toBe(true);
  const waited = (h: ReturnType<typeof run>) => h.sim.postClickObserveAt! - h.sim.clickAt!;

  it("a reply that arrives after the old fixed 500 ms and clears the code form is waited for: the one read sees it cleared", async () => {
    const h = run({ reply: { atMs: 1_500, clears: true } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES",
      loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true } });
    expect(waited(h)).toBeGreaterThanOrEqual(1_500);
    expect(waited(h)).toBeLessThanOrEqual(10_000);
    oneConfirmation(h);
    noListenerLeft(h);
    noCodeIn(result);
  });

  it("a reply that leaves the code form (a rejection) is still one submit: CHALLENGE_STOP, codeFormCleared false, no discovery GET", async () => {
    const h = run({ reply: { atMs: 800, clears: false, status: 400 } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    expect(waited(h)).toBeGreaterThanOrEqual(800);
    expect(waited(h)).toBeLessThanOrEqual(10_000);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    oneConfirmation(h);
    noListenerLeft(h);
  });

  it("no reply: the wait ends at LOGIN_REPLY_MAX_WAIT_MS, the form still shown stops typed, never a second submit", async () => {
    const h = run({ reply: { atMs: null, clears: true } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    expect(waited(h)).toBeGreaterThanOrEqual(9_900);
    expect(waited(h)).toBeLessThanOrEqual(10_100);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    oneConfirmation(h);
    noListenerLeft(h);
  });

  it("no reply near the claim end: the wait ends LOGIN_REPLY_CLAIM_MARGIN_MS before the claim, still one submit", async () => {
    const h = run({ reply: { atMs: null, clears: true }, remainingAfterWaitMs: 12_000, claimMs: 45_000 });  // the renewed lease end is the claim end
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    // About 12 s were left at the click: the settle stops 5 s before the claim end, well short of the 10 s cap.
    expect(waited(h)).toBeGreaterThanOrEqual(6_500);
    expect(waited(h)).toBeLessThanOrEqual(7_100);
    // Root3310: the margin on ONE clock basis: the claim end (the renewed lease end) minus the absolute simulated time of the read.
    expect(h.sim.leaseEnd - h.sim.postClickObserveNow!).toBeGreaterThanOrEqual(4_900);
    expect(h.sim.leaseEnd - h.sim.postClickObserveNow!).toBeLessThanOrEqual(5_100);
    oneConfirmation(h);
    noListenerLeft(h);
  });

  it("a confirmation click that throws still stops the watch: SUBMITTED/UNCERTAIN, no read wait, no second submit", async () => {
    const h = run({ reply: { atMs: null, clears: true }, confirmationClickThrows: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "UNCERTAIN", codeFormCleared: false } });
    expect(h.sim.clickAt).toBeNull();
    oneConfirmation(h);
    noListenerLeft(h);
  });

  it("a page without the event API keeps the fixed settle (no watch) and the ordinary cleared confirmation", async () => {
    const h = run({ noEventApi: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CANDIDATES", loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: true } });
    expect(h.handlers.size).toBe(0);
    oneConfirmation(h);
  });
});

// Exactly one confirmation in every path: one admitted confirmation intent, one consume, one code fill, one wait, and two
// clicks in all (the login's and the confirmation's). Shared by the Root3498 cases below.
const exactlyOneConfirmation = (h: ReturnType<typeof run>) => {
  expect(h.repository.admit.mock.calls.filter((call) => (call as unknown as [string, any])[1].verificationArtifactRef)).toHaveLength(1);
  expect(h.repository.consumeLoginEmailConfirmation).toHaveBeenCalledTimes(1);
  expect(h.repository.waitForLoginEmailConfirmation).toHaveBeenCalledTimes(1);
  expect(codeFills(h)).toHaveLength(1);
  expect(h.locator.click).toHaveBeenCalledTimes(2);
};
const noConfirmation = (h: ReturnType<typeof run>) => {
  expect(h.repository.admit).toHaveBeenCalledTimes(1);
  expect(h.repository.consumeLoginEmailConfirmation).not.toHaveBeenCalled();
  expect(codeFills(h)).toHaveLength(0);
  expect(h.locator.click).toHaveBeenCalledTimes(1);
};
const listenersLeft = (h: ReturnType<typeof run>) => [...h.handlers.values()].reduce((sum, set) => sum + set.size, 0);

describe("Root3498 M3: bounded re-reads after the one confirmation click (never a second click)", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const postClickReads = (h: ReturnType<typeof run>) => h.reads.filter((read) => read.clicks >= 2 && read.gets === 0);
  const sinceClick = (h: ReturnType<typeof run>, read: { offset: number }) => read.offset - h.sim.clickAt!;

  it("a site that redirects a moment after the settle read is seen cleared within the window: one click, discovery observes", async () => {
    const h = run({ reply: { atMs: 800, clears: false }, formClearsAtMs: 4_000 });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES",
      loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true } });
    const reads = postClickReads(h);
    // The settle read still showed the form (the old single read would have stopped here) ...
    expect(reads[0]!.observationId).toBe("post-submit-code-page");
    expect(sinceClick(h, reads[0]!)).toBeLessThan(4_000);
    // ... and the re-reads ended at the first read without it, about 500 ms apart, well inside 8 s.
    expect(reads.at(-1)!.observationId).toBe("post-confirmation-read");
    expect(sinceClick(h, reads.at(-1)!)).toBeGreaterThanOrEqual(4_000);
    expect(sinceClick(h, reads.at(-1)!)).toBeLessThanOrEqual(4_600);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    exactlyOneConfirmation(h);
    expect(listenersLeft(h)).toBe(0);
    expect(h.authStates.save).not.toHaveBeenCalled();
    noCodeIn(result);
  });

  it("the same delayed redirect in an ordinary login: the cleared form is still not authentication, the usual evidence decides", async () => {
    const h = run({ discovery: false, loggedInAfter: true, reply: { atMs: 800, clears: false }, formClearsAtMs: 3_000 });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED", loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: true } });
    exactlyOneConfirmation(h);
    vi.restoreAllMocks();
    const unproven = run({ discovery: false, loggedInAfter: false, reply: { atMs: 800, clears: false }, formClearsAtMs: 3_000 });
    expect(await unproven.runtime.execute(unproven.loaded, "worker-1")).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT",
      loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: true } });
    exactlyOneConfirmation(unproven);
  });

  it("a rejected code (the form stays): the existing stop after at most 8 s of re-reads, one click, no discovery GET", async () => {
    const h = run({ reply: { atMs: 800, clears: false, status: 400 } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    const reads = postClickReads(h);
    expect(reads.every((read) => read.observationId === "post-submit-code-page")).toBe(true);
    expect(reads).toHaveLength(1 + 16);   // the settle read, then 8 s / 500 ms
    expect(reads.at(-1)!.offset - reads[0]!.offset).toBeLessThanOrEqual(8_000);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    exactlyOneConfirmation(h);
    expect(listenersLeft(h)).toBe(0);
  });

  it("a new document that still shows the form ends the window at once: the existing stop, one click", async () => {
    const h = run({ reply: { atMs: 800, clears: false, status: 200 }, formReloadsAtMs: 2_600 });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    const reads = postClickReads(h);
    expect(sinceClick(h, reads.at(-1)!)).toBeGreaterThanOrEqual(2_600);
    expect(sinceClick(h, reads.at(-1)!)).toBeLessThanOrEqual(3_100);
    expect(reads.length).toBeLessThan(1 + 16);
    exactlyOneConfirmation(h);
    expect(listenersLeft(h)).toBe(0);
  });

  it("no reply at all: the 10 s settle, then at most 8 s of re-reads, then the existing stop; one click", async () => {
    const h = run({ reply: { atMs: null, clears: true } });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    const reads = postClickReads(h);
    expect(sinceClick(h, reads[0]!)).toBeGreaterThanOrEqual(9_900);
    expect(sinceClick(h, reads.at(-1)!)).toBeGreaterThanOrEqual(17_900);
    expect(sinceClick(h, reads.at(-1)!)).toBeLessThanOrEqual(18_100);
    expect(reads).toHaveLength(1 + 16);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    exactlyOneConfirmation(h);
    expect(listenersLeft(h)).toBe(0);
  });

  it("near the claim end the window shrinks to keep 10 s of claim, and is skipped when less is left; one click either way", async () => {
    // About 21 s left at the click: the settle ends at its 10 s cap with about 11 s left, so the window is about 1 s.
    const h = run({ reply: { atMs: null, clears: true }, remainingAfterWaitMs: 21_000, claimMs: 45_000 });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { codeFormCleared: false } });
    const reads = postClickReads(h);
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.length).toBeLessThanOrEqual(3);
    expect(h.sim.leaseEnd - reads.at(-1)!.now).toBeGreaterThanOrEqual(9_900);
    exactlyOneConfirmation(h);
    vi.restoreAllMocks();
    // About 12 s left at the click: the settle stops 5 s before the claim end, so no re-read at all.
    const tight = run({ reply: { atMs: null, clears: true }, remainingAfterWaitMs: 12_000, claimMs: 45_000 });
    expect(await tight.runtime.execute(tight.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { codeFormCleared: false } });
    expect(postClickReads(tight)).toHaveLength(1);
    exactlyOneConfirmation(tight);
  });

  it("a code form that stays, on a page whose waits return at once, still reads a bounded number of times", async () => {
    const h = run({ codeFormRemains: true });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { codeFormCleared: false } });
    expect(postClickReads(h).length).toBeLessThanOrEqual(1 + 16);
    exactlyOneConfirmation(h);
  });
});

describe("Root3498 M4: a late post-login code form and a discovery GET onto a code page", () => {
  const dirs: string[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  // Reads after the LOGIN click and before any confirmation or discovery GET.
  const postLoginReads = (h: ReturnType<typeof run>) => h.reads.filter((read) => read.clicks === 1 && read.gets === 0);
  const oneSecondWaits = (h: ReturnType<typeof run>) => h.browserPage.waitForTimeout.mock.calls.filter(([ms]) => ms === 1_000).length;

  it("a code form that appears on the second read is recognised and confirmed once; discovery then only observes", async () => {
    const h = run({ postLoginReads: ["interstitial"] });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES",
      loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true } });
    expect(postLoginReads(h).slice(0, 2).map((read) => read.observationId)).toEqual(["post-login-interstitial", "post-submit-code-page"]);
    expect(oneSecondWaits(h)).toBe(1);
    expect((h.repository.admit.mock.calls[1]![1] as any).pageState.observationId).toBe("post-submit-code-page");
    exactlyOneConfirmation(h);
    expect(h.authStates.save).not.toHaveBeenCalled();
    noCodeIn(result);
  });

  it("the same late code form in an ordinary login with the capability: confirmed once, then the usual evidence decides", async () => {
    const h = run({ discovery: false, loggedInAfter: true, postLoginReads: ["interstitial"] });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED",
      loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: true } });
    exactlyOneConfirmation(h);
  });

  it("a late code form without a capability is now a typed stop before any discovery GET (it only adds a stop)", async () => {
    const h = run({ capability: null, postLoginReads: ["interstitial"] });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [],
      loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } });
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
    noConfirmation(h);
  });

  it("a stable page (same address and state hash on two reads) proceeds exactly as before after one 1 s wait", async () => {
    const h = run({ noCodePage: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    expect(result).not.toHaveProperty("loginEmailConfirmation");
    expect(postLoginReads(h)).toHaveLength(2);
    expect(oneSecondWaits(h)).toBe(1);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    noConfirmation(h);
  });

  it("a page that keeps changing is read at most three times, then proceeds as before", async () => {
    const h = run({ noCodePage: true, postLoginReads: ["changing", "changing", "changing"] });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    expect(postLoginReads(h)).toHaveLength(3);
    expect(oneSecondWaits(h)).toBe(2);
    noConfirmation(h);
  });

  it("verification evidence seen at a post-login read stays a stop even if a later evaluation no longer sees it", async () => {
    const h = run({ noCodePage: true });
    const original = h.browserPage.evaluate.getMockImplementation()!;
    let evidenceReads = 0;
    // verificationEvidencePresent (the post-submit read; not the term-reporting discovery predicate): true once, then false.
    h.browserPage.evaluate.mockImplementation((async (fn: unknown) => {
      const source = String(fn);
      if (source.includes("one-time-code") && !source.includes("VERIFICATION_SELECTOR")) return (evidenceReads += 1) === 1;
      return original(fn);
    }) as never);
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(postLoginReads(h)).toHaveLength(1);   // the evidence ended the reads at once
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    noConfirmation(h);
  });

  it("near the claim end there is no extra post-login read (the single read, as before)", async () => {
    const h = run({ noCodePage: true, claimMs: 5_500 });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED" });
    expect(postLoginReads(h)).toHaveLength(1);
    expect(oneSecondWaits(h)).toBe(0);
    noConfirmation(h);
  });

  it("a discovery GET that lands on an e-mail-code page is a CHALLENGE_STOP: no further GET, no confirmation, no fill or click", async () => {
    for (const cap of [undefined, null] as const) {
      vi.restoreAllMocks();
      const h = run({ noCodePage: true, codePageOnGet: "/settings", capability: cap });
      const result = await h.runtime.execute(h.loaded, "worker-1") as any;
      expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP" });
      expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
      expect(result).not.toHaveProperty("challengeDiagnostic");   // its stopPredicate grammar has no recogniser term
      expect(result).not.toHaveProperty("loginEmailConfirmation");
      expect(h.repository.leaseLoginEmailConfirmation).not.toHaveBeenCalled();
      expect(h.repository.waitForLoginEmailConfirmation).not.toHaveBeenCalled();
      noConfirmation(h);
      expect(h.authStates.save).not.toHaveBeenCalled();
    }
  });

  it("the recogniser-only GET stop records the existing decision inputs truthfully (predicate evaluated, NONE)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), "root3498-runtime-")); dirs.push(dir);
    const h = run({ noCodePage: true, codePageOnGet: "/settings", artifactsDir: dir });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP" });
    const bundle = JSON.parse(readFileSync(join(dir, "browser-stop-attempt-1", "manifest.json"), "utf8"));
    expect(bundle.decision).toEqual({ point: "DISCOVERY_GET", blockerCount: 0, blockerCodes: [], blockerScopes: [], verificationEvidencePresent: false, verificationTerm: "NONE" });
    expect(JSON.stringify(bundle)).not.toContain(CODE);
  });
});

describe("Root3498 review: no misfire on code-worded links or checkboxes, no spent login on a failed later read, no one-sample clear", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const postLoginReads = (h: ReturnType<typeof run>) => h.reads.filter((read) => read.clicks === 1 && read.gets === 0);
  const allGets = [`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`];

  it.each(["twoFactorLink", "verificationCheckbox"] as const)("a discovery GET onto a settings page with a %s is NOT a stop (discovery continues)", async (kind) => {
    for (const cap of [undefined, null] as const) {
      vi.restoreAllMocks();
      const h = run({ noCodePage: true, pageOnGet: { path: "/settings", kind }, capability: cap });
      const result = await h.runtime.execute(h.loaded, "worker-1") as any;
      expect(h.reads.some((read) => read.observationId === `discovery-get-${kind}`)).toBe(true);   // the challenge check did read it
      expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
      expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual(allGets);
      noConfirmation(h);
    }
  });

  it("a real code input on a discovery GET still stops (the fillable INPUT case)", async () => {
    const h = run({ noCodePage: true, codePageOnGet: "/settings" });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP" });
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
    noConfirmation(h);
  });

  it.each(["twoFactorLink", "verificationCheckbox"] as const)("a post-login page with a %s does not end the post-login reads early (it is no fillable code page)", async (kind) => {
    const h = run({ capability: null, noCodePage: true, postLoginReads: [kind, kind] });
    await h.runtime.execute(h.loaded, "worker-1");
    // Read 1 alone would have ended them; reading on until the page is stable shows the new site ignored it.
    expect(postLoginReads(h).map((read) => read.observationId)).toEqual([`post-login-${kind}`, `post-login-${kind}`]);
    noConfirmation(h);
  });

  it("a real code input on a post-login read still ends the reads at once", async () => {
    const h = run({ capability: null });
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP", loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } });
    expect(postLoginReads(h).map((read) => read.observationId)).toEqual(["post-submit-code-page"]);
    noConfirmation(h);
  });

  it("a later post-login read that throws once is recovered by one load wait and one read: the run continues, never uncertain", async () => {
    const h = run({ noCodePage: true, postLoginReads: ["changing", "changing"], postLoginReadThrows: [3] });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    expect(postLoginReads(h).map((read) => read.observationId)).toEqual(["post-login-changing", "post-login-changing", "THROWN", "post-confirmation-read"]);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual(allGets);
    noConfirmation(h);
  });

  it("later post-login reads that keep throwing: the run continues from the last good read (no uncertain result, no session save)", async () => {
    const h = run({ noCodePage: true, postLoginReads: ["changing", "changing"], postLoginReadThrows: [3, 4] });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES", pageState: { observationId: "post-login-changing" } });
    expect(postLoginReads(h).map((read) => read.observationId)).toEqual(["post-login-changing", "post-login-changing", "THROWN", "THROWN"]);   // one recovery read only
    expect(h.authStates.save).not.toHaveBeenCalled();
    noConfirmation(h);
  });

  it("the same in an ordinary login with the capability: the late failure does not become the uncertain failure path", async () => {
    const thrown = run({ discovery: false, noCodePage: true, postLoginReads: ["changing", "changing"], postLoginReadThrows: [3, 4] });
    const failed = await thrown.runtime.execute(thrown.loaded, "worker-1") as any;
    vi.restoreAllMocks();
    const plain = run({ discovery: false, noCodePage: true, postLoginReads: ["changing", "changing", "changing"] });
    const ordinary = await plain.runtime.execute(plain.loaded, "worker-1") as any;
    // Same result as a run whose third read simply succeeded: the authentication read decides, not the thrown read.
    expect({ kind: failed.kind, operation: failed.operation, diagnosticRef: failed.diagnosticRef }).toEqual({ kind: ordinary.kind, operation: ordinary.operation, diagnosticRef: ordinary.diagnosticRef });
    expect(String(failed.diagnosticRef ?? "")).not.toContain("unobserved");
    noConfirmation(thrown);
  });

  it("verification evidence read that throws (stops()) is recovered the same way: one load wait, one read, the run continues", async () => {
    const h = run({ noCodePage: true });
    const original = h.browserPage.evaluate.getMockImplementation()!;
    let evidenceReads = 0;
    h.browserPage.evaluate.mockImplementation((async (fn: unknown) => {
      const source = String(fn);
      if (source.includes("one-time-code") && !source.includes("VERIFICATION_SELECTOR") && (evidenceReads += 1) === 1) throw new Error("Execution context was destroyed");
      return original(fn);
    }) as never);
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    expect(h.browserPage.waitForLoadState.mock.calls.length).toBeGreaterThan(0);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual(allGets);
    noConfirmation(h);
  });

  it("M3: a code form hidden for one sample (a re-render) is NOT cleared; the existing stop, one click", async () => {
    const h = run({ reply: { atMs: 800, clears: false, status: 400 }, formHiddenBetweenMs: [3_000, 3_500] });   // exactly one 500 ms sample falls in it
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ outcome: "CHALLENGE_STOP", pages: [], loginEmailConfirmation: { state: "SUBMITTED", dispatch: "CONFIRMED", codeFormCleared: false } });
    expect(h.reads.filter((read) => read.observationId === "code-form-hidden")).toHaveLength(1);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    exactlyOneConfirmation(h);
  });

  it("M3: a form that disappears on the same document counts as cleared after two consecutive reads without it; one click", async () => {
    const h = run({ reply: { atMs: 800, clears: false }, formHiddenBetweenMs: [3_000, 60_000] });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    // The report alone (this double has no route for the same-document page discovery would read next).
    expect(result.loginEmailConfirmation).toEqual({ state: "SUBMITTED", mutationIntentRef: "confirm-mutation-1", dispatch: "CONFIRMED", codeFormCleared: true });
    const hidden = h.reads.filter((read) => read.clicks >= 2 && read.gets === 0 && read.observationId === "code-form-hidden");
    expect(hidden).toHaveLength(2);
    exactlyOneConfirmation(h);
  });
});
