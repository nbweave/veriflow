import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import {
  ACCOUNT_IDENTITY_DISCOVERY_PURPOSE,
  ACCOUNT_IDENTITY_DISCOVERY_SCHEMA,
  ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS,
  ACCOUNT_PROOF_HTML_MAX_BYTES,
  ACCOUNT_PROOF_HTML_SCHEMA,
  IDENTITY_DISCOVERY_RESULT_RESERVE_MS,
  identityDiscoveryReference,
} from "@veriflow/shared";

const DIAGNOSTIC_REF = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;

type EvidenceScript = "destroyed-once" | "destroyed-then-authenticated" | "unknown" | "none";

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


// Root2365: worker cleanLogin identity-discovery branch. Helpers above are copied verbatim from
// login-post-submit-runtime.behavior.test.ts (synthetic DOM/locators); everything below is new. Synthetic values only.
const ORIGIN = "https://site.test";
const SUBJECT = "user@example.test";
const LOGIN = "user_name";
const SCOPE = { origin: ORIGIN, subject: SUBJECT, loginIdentifier: LOGIN, binding: "synthetic-api-bound-discovery", expiresAt: "", schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA,
  purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, entrypointPath: "/welcome" };
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const LANDING = page(`<a href="/settings">Settings</a><a href="/profile/edit">Edit profile</a><a href="/logout">Log out</a>`);
const SETTINGS = page(`<form method="post" action="/save"><input type="email" name="email" value="${SUBJECT}"><button>Save</button></form>`);

function runDiscovery(options: { laterHasCaptcha?: boolean; otpPresent?: boolean; observeThrowsAfterSubmit?: boolean; domSaysLoggedIn?: boolean; challengeAtObservation?: number; artifactsDir?: string; landingBody?: string; settingsBody?: string } = {}) {
  const repository = {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(),
    admit: vi.fn(async () => ({ mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" as const })),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_pre_dispatch"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
    vi.fn(async () => ({ loginIdentifier: LOGIN, password: "runtime-only-secret", email: SUBJECT })) as never, authStates as never,
    undefined, undefined, options.artifactsDir ? { artifactsDir: options.artifactsDir } : undefined);
  const preSubmit = loginState();
  const laterRead = { ...preSubmit, observationId: "post-submit-read", blockers: options.laterHasCaptcha ? [{ code: "CAPTCHA" }] : [] };
  const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
  const routes: Record<string, string> = { [`${ORIGIN}/home`]: options.landingBody ?? LANDING, [`${ORIGIN}/settings`]: options.settingsBody ?? SETTINGS, [`${ORIGIN}/profile/edit`]: page("<p>none</p>") };
  let current = `${ORIGIN}/welcome`;
  const browserPage = {
    goto: vi.fn(async (url: string) => {
      if (!(url in routes)) throw new Error(`unexpected GET ${url}`);
      current = url; const body = Buffer.from(routes[url]!);
      return { url: () => url, status: () => 200, fromServiceWorker: () => false, request: () => ({ url: () => url, redirectedFrom: () => null }),
        allHeaders: async () => ({ "content-type": "text/html; charset=utf-8" }), body: async () => body };
    }),
    evaluate: vi.fn(async (fn: unknown) => {
      const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
      if (source.includes("VERIFICATION_SELECTOR")) return options.otpPresent === true ? "VERIFICATION_SELECTOR" : null;
      if (source.includes("one-time-code")) return options.otpPresent === true;
      if (source.includes("passwordVisible")) return options.domSaysLoggedIn ? { passwordVisible: false, logoutVisible: true, path: "/home" } : { passwordVisible: false, logoutVisible: false, path: "/home" };
      return undefined;
    }),
    locator: observedControlLocators(preSubmit, () => locator),
    waitForTimeout: vi.fn(async () => undefined), waitForLoadState: vi.fn(async () => undefined), on: vi.fn(), off: vi.fn(),
    url: vi.fn(() => current), mainFrame: vi.fn(() => ({})),
  };
  locator.click.mockImplementation(async () => { current = `${ORIGIN}/home`; });
  const context = { cookies: vi.fn(async () => []), storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](browserPage, context)) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  let observations = 0;
  vi.spyOn(runtime as any, "observe").mockImplementation((async () => {
    observations += 1;
    if (observations >= 3 && options.observeThrowsAfterSubmit) throw new Error("post-submit observe failed");
    if (options.challengeAtObservation === observations) return { ...laterRead, observationId: "linked-page-challenge", blockers: [{ code: "CAPTCHA" }] };
    return observations < 3 ? preSubmit : laterRead;
  }) as never);
  vi.spyOn(runtime as any, "plannedActions")
    .mockResolvedValueOnce(preSubmit.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT"))
    .mockResolvedValueOnce(preSubmit.actions);
  const loaded = cleanLoginClaim();
  (loaded.execution as any).accountProof = { ...SCOPE, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  return { runtime, repository, authStates, locator, browserPage, loaded };
}

describe("cleanLogin identity discovery (Root2365)", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("logs in once with no oracle baseline, then reports value-free candidates and never proves or saves the session", async () => {
    const h = runDiscovery();
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result.kind).toBe("IDENTITY_DISCOVERY_OBSERVED");
    expect(h.locator.click).toHaveBeenCalledTimes(1);
    expect(h.browserPage.goto.mock.invocationCallOrder[0]).toBeGreaterThan(h.locator.click.mock.invocationCallOrder[0]!);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`, `${ORIGIN}/profile/edit`]);
    expect(h.authStates.save).not.toHaveBeenCalled();   // Root2374 r2: no auth-state/session save, not even a pre-dispatch snapshot
    expect(result).toMatchObject({ outcome: "CANDIDATES", credentialRef: "credential-1", mutationIntentRef: "login-mutation-1", freshContextGeneration: 2,
      discoveryRef: identityDiscoveryReference((h.loaded.execution as any).accountProof, "login-mutation-1") });
    expect(result.pages.map((p: any) => [p.path, p.eligibleField])).toEqual([["/home", null], ["/settings", "email"], ["/profile/edit", null]]);
    expect(JSON.stringify(result.pages)).not.toContain(SUBJECT);
    expect(result).not.toHaveProperty("accountProofRef");
    expect(result).not.toHaveProperty("authStateRef");
  });
  it("ignores a DOM heuristic that would report a logged-in page (never CLEAN_LOGIN_COMPLETED)", async () => {
    const h = runDiscovery({ domSaysLoggedIn: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result.kind).toBe("IDENTITY_DISCOVERY_OBSERVED");
  });
  it.each([["a CAPTCHA blocker", { laterHasCaptcha: true }], ["a one-time-code challenge", { otpPresent: true }]] as const)("stops on %s without any further navigation", async (_label, options) => {
    const h = runDiscovery(options);
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    expect(h.authStates.save).not.toHaveBeenCalled();
  });
  it("Root2374 F1: a CAPTCHA on a LATER linked page stops at once (no further GET, no eligible page, no session save, not uncertain)", async () => {
    // observe calls: 1 entry, 2 after fill, 3-5 the Root3498 post-login reads (this double's states carry no hash, so all
    // three run), 6 after the landing GET, 7 after the first linked GET (/settings)
    const h = runDiscovery({ challengeAtObservation: 7 });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP" });
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
    expect(result.pages.map((p: any) => [p.path, p.eligibleField])).toEqual([["/home", null], ["/settings", null]]);
    expect(h.authStates.save).not.toHaveBeenCalled();   // Root2374 r2: no auth-state/session save, not even a pre-dispatch snapshot
    expect(h.locator.click).toHaveBeenCalledTimes(1);
  });
  it("a failure after the submit stays an uncertain (held) login and never saves the post-login session", async () => {
    const h = runDiscovery({ observeThrowsAfterSubmit: true });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result.kind).toBe("MUTATION_DISPATCH_UNCERTAIN");
    expect(result.operation).toBe("LOGIN_SUBMIT");
    expect(result).toMatchObject({ mutationIntentRef: "login-mutation-1", authStateRef: null });   // held, with no saved session
    expect(h.authStates.save).not.toHaveBeenCalled();   // Root2374 r2: no auth-state/session save, not even a pre-dispatch snapshot
  });
});

// Root2616: the stop evidence wrapper on this same discovery login. The page double has no screenshot or isClosed, so
// the bundle records a finite unavailable reason; real Chromium is covered by browser-stop-evidence.browser.test.ts.
describe("cleanLogin discovery stop evidence (Root2616)", () => {
  const dirs: string[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const artifacts = () => { const dir = mkdtempSync(join(tmpdir(), "root2616-runtime-")); dirs.push(dir); return dir; };
  const manifest = (dir: string) => JSON.parse(readFileSync(join(dir, "browser-stop-attempt-1", "manifest.json"), "utf8"));
  const business = (result: any) => ({ kind: result.kind, outcome: result.outcome, pages: result.pages, credentialRef: result.credentialRef, mutationIntentRef: result.mutationIntentRef,
    freshContextGeneration: result.freshContextGeneration, pageState: result.pageState, diagnosticRef: result.diagnosticRef, authStateRef: result.authStateRef,
    hasChallengeDiagnostic: Object.prototype.hasOwnProperty.call(result, "challengeDiagnostic") });

  it("a verification-evidence stop: the same business result as without capture, and one bundle with the exact decision inputs", async () => {
    const plainRun = runDiscovery({ otpPresent: true });
    const plain = await plainRun.runtime.execute(plainRun.loaded, "worker-1") as any;
    vi.restoreAllMocks();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const dir = artifacts();
    const h = runDiscovery({ otpPresent: true, artifactsDir: dir });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(business(result)).toEqual(business(plain));
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(h.locator.click).toHaveBeenCalledTimes(1);
    expect(h.browserPage.goto).not.toHaveBeenCalled();
    expect(h.authStates.save).not.toHaveBeenCalled();
    const bundle = manifest(dir);
    expect(bundle.stop).toMatchObject({ trigger: "IDENTITY_DISCOVERY_STOP", resultKind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", stage: "observe" });
    expect(bundle.subject).toMatchObject({ runId: "run-1", conveyorAttemptId: "attempt-1", workRef: "work_123", mutationIntentRef: "login-mutation-1" });
    expect(bundle.decision).toEqual({ point: "POST_SUBMIT", blockerCount: 0, blockerCodes: [], blockerScopes: [], verificationEvidencePresent: true });
    expect(bundle.screenshot).toEqual({ status: "PAGE_UNAVAILABLE", file: null });
    expect(readdirSync(join(dir, "browser-stop-attempt-1"))).toEqual(["manifest.json"]);
    expect(JSON.stringify(bundle)).not.toContain("runtime-only-secret");
    expect(info.mock.calls.filter(([line]) => String(line).includes("browser_stop_evidence"))).toHaveLength(1);
  });

  it("a blocker stop records BLOCKERS with verification NOT_EVALUATED, and the verification read still never runs", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const dir = artifacts();
    const h = runDiscovery({ laterHasCaptcha: true, artifactsDir: dir });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CHALLENGE_STOP", pages: [] });
    expect(h.browserPage.evaluate.mock.calls.filter(([fn]) => String(fn).includes("one-time-code"))).toHaveLength(0);
    expect(manifest(dir).decision).toEqual({ point: "POST_SUBMIT", blockerCount: 1, blockerCodes: ["CAPTCHA"], blockerScopes: ["OTHER"], verificationEvidencePresent: "NOT_EVALUATED" });
  });

  // The shared double answers every "one-time-code" read with a boolean, but the Root2476 discoveryVerificationPredicate
  // returns a term or null, so false !== null stops discovery at the landing page (pre-existing baseline RED of the two
  // Root2365 cases above, left unchanged). These cases answer that predicate's read with null, as a page without
  // evidence would.
  const termAware = (h: ReturnType<typeof runDiscovery>) => {
    const original = h.browserPage.evaluate.getMockImplementation()!;
    h.browserPage.evaluate.mockImplementation((async (fn: unknown) => String(fn).includes("VERIFICATION_SELECTOR") ? null : original(fn)) as never);
    return h;
  };

  it("a later linked-page stop records the discovery GET decision; candidates write nothing", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const dir = artifacts();
    // Root3498: observation 7 is the first linked GET (3-5 are the post-login reads; see the Root2374 F1 case above).
    const h = termAware(runDiscovery({ challengeAtObservation: 7, artifactsDir: dir }));
    expect(await h.runtime.execute(h.loaded, "worker-1")).toMatchObject({ outcome: "CHALLENGE_STOP" });
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`, `${ORIGIN}/settings`]);
    expect(manifest(dir).decision).toEqual({ point: "DISCOVERY_GET", blockerCount: 1, blockerCodes: ["CAPTCHA"], blockerScopes: ["OTHER"], verificationEvidencePresent: "NOT_EVALUATED" });
    const none = artifacts();
    const candidates = termAware(runDiscovery({ artifactsDir: none }));
    expect(await candidates.runtime.execute(candidates.loaded, "worker-1")).toMatchObject({ outcome: "CANDIDATES" });
    expect(readdirSync(none)).toEqual([]);
  });

  it("Root3470: a typed discovery NONE writes the bundle with the validated admission diagnostics; the business result is unchanged", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    // Root3498 M5: an oversized landing WITH account links now yields them (anchors-only harvest); this one has none.
    const oversized = page(`<p>feed</p>${"x".repeat(ACCOUNT_PROOF_HTML_MAX_BYTES)}`);
    const plainRun = termAware(runDiscovery({ landingBody: oversized }));
    const plain = await plainRun.runtime.execute(plainRun.loaded, "worker-1") as any;
    const dir = artifacts();
    const h = termAware(runDiscovery({ landingBody: oversized, artifactsDir: dir }));
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE" });
    expect(business(result)).toEqual(business(plain));
    expect(result.pages).toEqual([expect.objectContaining({ role: "LANDING", status: 200, htmlUtf8: false, path: "/home" })]);
    expect(h.browserPage.goto.mock.calls.map((call) => call[0])).toEqual([`${ORIGIN}/home`]);   // no extra navigation for the evidence
    const bundle = manifest(dir);
    expect(bundle.stop).toMatchObject({ trigger: "IDENTITY_DISCOVERY_STOP", outcome: "NONE" });
    expect(bundle.discoveryAdmissionStatus).toBe("RECORDED");
    expect(bundle.discoveryAdmission).toMatchObject({
      schema: "identity-discovery-admission-diagnostics/v7",
      remainingMsAtStart: expect.any(Number),
      landing: { route: "DIRECT", queryPresent: false, hashPresent: false },
      outcome: "NONE",
      pages: [{
        role: "LANDING", result: "BODY_OVER_CAP", bodyWithinCap: false, contentTypeAccepted: true, charsetAccepted: true,
        utf8Valid: true, utf8Scope: "WHOLE_BODY", anchorsOnlyHarvest: true, timeoutMs: 15_000, elapsedMs: expect.any(Number), responseCommitted: true,
        proofFieldDiagnostics: null,
      }],
    });
    expect(JSON.stringify(bundle)).not.toContain(SUBJECT);

    // Also verify an ADMITTED LINK page where email matches subject but fails accountProofHtmlFieldAccepts (e.g. duplicate name="email"):
    const dirDup = artifacts();
    const hDup = termAware(runDiscovery({
      settingsBody: page(`<form><input type="email" name="email" value="${SUBJECT}"><input name="email" value="other@example.test"></form>`),
      artifactsDir: dirDup,
    }));
    const resDup = await hDup.runtime.execute(hDup.loaded, "worker-1") as any;
    expect(resDup).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE" });
    const bundleDup = manifest(dirDup);
    expect(bundleDup.discoveryAdmissionStatus).toBe("RECORDED");
    expect(bundleDup.discoveryAdmission.pages[1]).toMatchObject({
      role: "LINK",
      result: "ADMITTED",
      proofFieldDiagnostics: [{
        accepted: false,
        elementCount: 2,
        matchingLiveInputCount: 1,
        rawNameHitCount: 2,
        rawNameOutsideField: false,
        fieldInBrowserRawText: false,
        otherNamedValueCount: 1,
        otherNamedSubjectValueCount: 0,
        rawNameHitsOutsideElements: 0,
        rawNameHitsInBrowserRawText: 0,
      }],
    });
    expect(JSON.stringify(bundleDup)).not.toContain(SUBJECT);
  });

  it("D1/D2 runtime reserves: passes claimDeadline() - 8_000 to discovery and claimDeadline() - 10_000 to authenticated HTML proof (leaving anonymous baseline unchanged)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    expect(IDENTITY_DISCOVERY_RESULT_RESERVE_MS).toBe(8_000);
    expect(ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS).toBe(10_000);
    const fixedNow = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fixedNow);

    // 1. Discovery with 20_000 ms left on claimDeadline: 20_000 - 8_000 = 12_000 ms passed to observeIdentityDiscovery.
    const dir = artifacts();
    const d1 = termAware(runDiscovery({ landingBody: page("<p>feed</p>"), artifactsDir: dir }));
    d1.loaded.claim.claimExpiresAt = new Date(fixedNow + 20_000).toISOString();
    (d1.loaded.execution as any).accountProof.expiresAt = new Date(fixedNow + 20_000).toISOString();
    const res1 = await d1.runtime.execute(d1.loaded, "worker-1") as any;
    expect(res1).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE" });
    expect(d1.browserPage.goto).toHaveBeenCalledWith(`${ORIGIN}/home`, { waitUntil: "domcontentloaded", timeout: 12_000 });
    expect(manifest(dir).discoveryAdmission).toMatchObject({
      schema: "identity-discovery-admission-diagnostics/v7",
      remainingMsAtStart: 12_000,
      pages: [{ role: "LANDING", result: "ADMITTED", timeoutMs: 12_000, elapsedMs: 0, responseCommitted: true, proofFieldDiagnostics: [] }],
    });

    // 2. Discovery with 10_500 ms left on claimDeadline: 10_500 - 8_000 = 2_500 ms (< 3_000 ms min) -> NOT_REQUESTED_DEADLINE, no goto.
    const dir2 = artifacts();
    const d2 = termAware(runDiscovery({ artifactsDir: dir2 }));
    d2.loaded.claim.claimExpiresAt = new Date(fixedNow + 10_500).toISOString();
    (d2.loaded.execution as any).accountProof.expiresAt = new Date(fixedNow + 10_500).toISOString();
    const res2 = await d2.runtime.execute(d2.loaded, "worker-1") as any;
    expect(res2).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "NONE" });
    expect(d2.browserPage.goto).not.toHaveBeenCalled();
    expect(manifest(dir2).discoveryAdmission).toMatchObject({
      remainingMsAtStart: 2_500,
      pages: [{ role: "LANDING", result: "NOT_REQUESTED_DEADLINE", timeoutMs: null, elapsedMs: 0, responseCommitted: false }],
    });

    // 3. HTML proof (non-discovery): anonymous baseline uses full claimExpiresAt (18_000 ms -> timeout 18_000),
    //    authenticated proof uses claimDeadline() - 10_000 (18_000 - 10_000 = 8_000 ms -> timeout 8_000).
    const p1 = runDiscovery();
    p1.loaded.claim.claimExpiresAt = new Date(fixedNow + 18_000).toISOString();
    (p1.loaded.execution as any).accountProof = {
      origin: ORIGIN, path: "/settings", subject: SUBJECT, binding: "synthetic-proof-binding",
      expiresAt: new Date(fixedNow + 18_000).toISOString(), schema: ACCOUNT_PROOF_HTML_SCHEMA, field: "email",
    };
    let proofCall = 0;
    p1.browserPage.goto.mockImplementation((async (url: string) => {
      proofCall += 1;
      const body = Buffer.from(proofCall === 1 ? page("<p>anonymous</p>") : SETTINGS);
      p1.browserPage.url.mockReturnValue(url);
      return {
        url: () => url, status: () => 200, fromServiceWorker: () => false,
        request: () => ({ url: () => url, redirectedFrom: () => null }),
        allHeaders: async () => ({ "content-type": "text/html; charset=utf-8" }),
        body: async () => body,
      };
    }) as never);
    const proofRes = await p1.runtime.execute(p1.loaded, "worker-1") as any;
    expect(proofRes.kind).toBe("CLEAN_LOGIN_COMPLETED");
    expect(p1.browserPage.goto.mock.calls.map((c: any[]) => [c[0], c[1].timeout])).toEqual([
      [`${ORIGIN}/settings`, 18_000],
      [`${ORIGIN}/settings`, 8_000],
    ]);
  });

  it("a post-submit failure keeps its uncertain result and records stage and the passive reply counts", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const dir = artifacts();
    const h = runDiscovery({ observeThrowsAfterSubmit: true, artifactsDir: dir });
    const result = await h.runtime.execute(h.loaded, "worker-1") as any;
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "login-mutation-1", authStateRef: null });
    const bundle = manifest(dir);
    expect(bundle.stop).toMatchObject({ trigger: "MUTATION_DISPATCH_UNCERTAIN", stage: "observe", diagnosticRef: result.diagnosticRef });
    expect(bundle.decision).toBeNull();
    expect(bundle.requests.loginReply).toEqual({ login: { requests: 0, finished: 0, failed: 0, pending: 0, statusClass: "NONE" },
      other: { requests: 0, finished: 0, failed: 0, pending: 0, statusClass: "NONE" }, navigations: 0 });
    expect(h.authStates.save).not.toHaveBeenCalled();
  });
});
