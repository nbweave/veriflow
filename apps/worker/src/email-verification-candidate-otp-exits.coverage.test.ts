import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { PlacementFulfillmentApiError } from "./placement-fulfillment-api-repository";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P0 worker + Shared row): admission before any code action, and disposal of the
 * ephemeral browser context and OTP window on every exit of the CANDIDATE OTP path.
 *
 * The existing CANDIDATE OTP cases (fulfillment-live-browser-runtime.test.ts "a stubbed CANDIDATE OTP artifact is gated
 * by the strict rule (R7)") replace withPage with a stub, so neither the pooled context lease nor the window's dispose()
 * was observed there. Here the real withPage/withPooledBrowserContext runs over a recording pool; only the main-frame
 * guard (a real CDP session), the page observation and the window itself are doubles. Synthetic code and identities only.
 */
const guardDouble = vi.hoisted(() => ({ guards: new WeakMap<object, { failed: boolean; refusals: number; popupsBlocked: number }>() }));
vi.mock("./fulfillment-main-frame-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fulfillment-main-frame-guard")>();
  return {
    ...actual,
    mainFrameGuardFor: (page: object) => guardDouble.guards.get(page),
    installMainFrameGuard: async (_context: unknown, page: object) => {
      const guard = { failed: false, refusals: 0, popupsBlocked: 0 };
      guardDouble.guards.set(page, guard);
      return guard;
    },
  };
});

// Records only the window's own refusal code (never a value) so the 9/12-digit case below proves the WINDOW's 4-8 digit
// gate refused, not some later install step: with a widened window gate the fake context's missing install methods throw
// a TypeError instead, which maps to the same diagnostic and previously let that case pass for any code.
const windowGate = vi.hoisted(() => ({ errors: [] as string[] }));
vi.mock("./email-verification-otp-window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./email-verification-otp-window")>();
  return {
    ...actual,
    createCandidateOtpWindow: async (...args: Parameters<typeof actual.createCandidateOtpWindow>) => {
      try { return await actual.createCandidateOtpWindow(...args); } catch (error) {
        const message = error instanceof Error ? error.message : "";
        windowGate.errors.push(/^[A-Z_]{1,64}$/u.test(message) ? message : "OTHER");
        throw error;
      }
    },
  };
});

const CODE = "482913";
const ARTIFACT = "a1b2c3d4e5f6a7b8c9d0e1f2";
const ACCOUNT_SURFACE = { text: "Profile settings\nEmail address user@site.test confirmed.\nLogout", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: true, loginForm: false };
const CODE_PAGE = { text: "Enter the code we sent you", codeControl: true, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: false, loginForm: false };

function otpCodePage() {
  const control = (type: string, name: string, label: string, autocomplete = "") => ({ tag: type === "submit" ? "button" : "input", type, role: "", autocomplete, name, label, required: type !== "submit", disabled: false, checked: null, readonly: false, hasValue: false, aria: {} });
  return { frameworkHints: [], dialogs: [], links: [], captchaPresent: false, looseControls: [], forms: [{ method: "post", action: "/verify", controls: [control("text", "verification_code", "Verification code", "one-time-code"), control("submit", "submit", "Verify")] }] };
}

async function otpState(executionRef: string) {
  return extractWorkerStructuredPageState({ url: () => "https://site.test/verify", evaluate: async () => otpCodePage() } as never, {
    schemaVersion: "browser-execution-command/v1", executionRef, operation: "OBSERVE_SAME_ORIGIN",
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 3,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
    target: { canonicalOrigin: "https://site.test", path: "/verify" },
  }, new Date().toISOString());
}

/** The prior durable page state (the post-registration verification page), exactly as the runtime suite builds it. */
function priorState(): StructuredPageState {
  const body = { schemaVersion: "structured-page-state/v1" as const, observationId: "prior-observation", capturedAt: "2026-08-18T05:00:00.000Z", site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https" as const, origin: "https://site.test", path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] } }, stage: "VERIFYING_EMAIL" as const, page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] }, session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "CODE_AVAILABLE" as const }, surfaces: [], controls: [], actions: [], blockers: [], progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION" as const, placementPersistence: "NOT_STARTED" as const }, evidence: [] };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) } as StructuredPageState;
}

function verifyEmailClaim() {
  return {
    claim: { workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "VERIFY_EMAIL", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/", authStateRef: "fulfillment_auth_prior",
      targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
      credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@site.test", credentialSecretRef: "credential-ref", emailSecretRef: "email-ref", loginIdentifier: "user" },
    },
    current: { latestPageState: priorState(), authStateRef: "fulfillment_auth_prior", mailboxLeaseRef: "mailbox-1" },
  };
}

type ObservedControls = { surfaces: ReadonlyArray<{ surfaceId: string }>; controls: ReadonlyArray<{ surfaceId: string | null; kind?: string; accessibleName?: string | null }> };
type SyntheticElement = {
  tagName: string; type?: string; hidden: boolean; textContent: string; form: SyntheticElement | null; children: SyntheticElement[];
  getAttribute(name: string): string | null; getClientRects(): unknown[]; closest(selector: string): SyntheticElement | null; querySelectorAll(selector: string): SyntheticElement[];
};
/** As in fulfillment-live-browser-runtime.test.ts: a synthetic DOM matching the observed controls, so the runtime's
 * real current-control identity read (isObservedControl) runs against it in a fresh realm. */
function observedControlLocators(state: ObservedControls) {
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
  const control = (observed: ObservedControls["controls"][number]) => observed.kind === "BUTTON" ? element("BUTTON", observed.accessibleName, "submit") : element("INPUT", observed.accessibleName, "text");
  const forms = state.surfaces.map((surface) => {
    const form = element("FORM", null);
    form.children = state.controls.filter((observed) => observed.surfaceId === surface.surfaceId).map((observed) => Object.assign(control(observed), { form }));
    return form;
  });
  const all = forms.flatMap((form) => [form, ...form.children]);
  const document = { querySelectorAll: (selector: string) => all.filter((node) => selector.split(",").map((part) => part.trim()).includes(node.tagName === "FORM" ? "form" : "input")) };
  const resolved = (surfaceIndex: number, controlIndex: number) => ({
    count: vi.fn(async () => 1),
    evaluate: vi.fn(async (pageFunction: unknown, arg?: unknown) => {
      const source = typeof pageFunction === "function" ? Function.prototype.toString.call(pageFunction) : "";
      if (!source.includes("readCurrentControlIdentity")) throw new TypeError("unexpected locator evaluate");
      const node = forms[surfaceIndex]?.children[controlIndex];
      return JSON.parse(JSON.stringify(runInNewContext(`(${source})(node, arg)`, { node, arg, document, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) }, { timeout: 1_000 })));
    }),
  });
  return vi.fn((selector: string) => ({ nth: vi.fn((first: number) => ({ locator: vi.fn(() => ({ nth: vi.fn((controlIndex: number) => resolved(first, controlIndex)) })) })), selector }));
}

type Exit = "code-page-unsafe" | "storage-unsafe" | "admission-refused" | "consume-refused" | "dispatch-throws" | "completed";

async function candidateHarness(exit: Exit, artifactCode = CODE, realWindow = false) {
  const order: string[] = [];
  const codeState = await otpState("otp-code-page");
  const resultState = await otpState("otp-result");
  let dispatched = false;
  let current = "https://site.test/";
  const page = {
    addInitScript: vi.fn(async () => undefined), on: vi.fn(), off: vi.fn(), route: vi.fn(async () => undefined), routeWebSocket: vi.fn(async () => undefined),
    url: () => current, mainFrame: vi.fn(() => page),
    evaluate: vi.fn(async () => (dispatched ? ACCOUNT_SURFACE : CODE_PAGE)),
    waitForTimeout: vi.fn(async () => undefined), waitForLoadState: vi.fn(async () => undefined),
    locator: observedControlLocators(codeState),
  };
  const sessionCookie = { name: "site_session", value: "fixture-session-after-otp", domain: "site.test", path: "/" };
  const codeCookie = { name: "otp", value: CODE, domain: "site.test", path: "/" };
  const context = {
    setDefaultTimeout: vi.fn(), setDefaultNavigationTimeout: vi.fn(), cookies: vi.fn(async () => []),
    newPage: vi.fn(async () => page),
    storageState: vi.fn(async () => ({ cookies: exit === "storage-unsafe" ? [codeCookie] : dispatched ? [sessionCookie] : [], origins: [] })),
  };
  const release = vi.fn(async () => { order.push("release"); });
  const pool = { acquireContext: vi.fn(async () => { order.push("acquire"); return { context, browserId: 1, markBrowserError: vi.fn(), release }; }) };
  const repository = {
    waitForVerification: vi.fn(async () => ({ kind: "OTP", artifactId: ARTIFACT, otp: artifactCode, admittedShapes: ["MAGIC_LINK", "OTP"], route: "CANDIDATE" })),
    admit: vi.fn(async () => {
      order.push("admit");
      if (exit === "admission-refused") throw new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", 409);
      return { mutationIntentRef: "verification-mutation-otp", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-otp", selectedActionId: "submit" };
    }),
    consumeVerification: vi.fn(async () => {
      order.push("consume");
      if (exit === "consume-refused") throw new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409);
      return { artifactRef: ARTIFACT, consumed: true };
    }),
  };
  const authStates = {
    load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
    save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
  };
  const runtime = new FulfillmentLiveBrowserRuntime(pool as never, repository as never, { assertAllowed: vi.fn(async () => undefined) } as never, undefined, authStates as never);
  const goto = vi.spyOn(runtime as any, "goto").mockImplementation((async (_page: unknown, url: string) => {
    order.push("goto");
    current = exit === "code-page-unsafe" ? `${url}?code=${CODE}` : url;
    return { status: () => 200 };
  }) as never);
  vi.spyOn(runtime as any, "observe").mockResolvedValueOnce(codeState).mockResolvedValueOnce(resultState);
  const window = {
    prepare: vi.fn(async () => { order.push("prepare"); return true; }),
    dispatch: vi.fn(async () => {
      order.push("dispatch");
      if (exit === "dispatch-throws") throw new Error("OTP_FORM_CHANGED");
      dispatched = true;
    }),
    clean: vi.fn(async () => true), seal: vi.fn(), dispose: vi.fn(() => { order.push("dispose"); }),
  };
  if (!realWindow) vi.spyOn(runtime as any, "prepareCandidateOtpWindow").mockResolvedValue(window);
  return { order, pool, release, repository, runtime, goto, window, loaded: verifyEmailClaim() };
}

describe("CANDIDATE OTP: admission precedes every code action, and every exit releases the context and disposes the window (coverage audit)", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it.each([
    ["the code page itself shows the code", "code-page-unsafe", { kind: "WORK_STOPPED", diagnosticRef: "email_verification_code_page_unsafe" }, ["acquire", "goto", "dispose", "release"]],
    ["the browser storage already holds the code", "storage-unsafe", { kind: "WORK_STOPPED", diagnosticRef: "email_verification_code_storage_unsafe" }, ["acquire", "goto", "prepare", "dispose", "release"]],
    ["admission refuses with a shared terminal code", "admission-refused", { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:email_verification_artifact_value_mismatch" }, ["acquire", "goto", "prepare", "admit", "dispose", "release"]],
    ["consume is refused after admission", "consume-refused", { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-otp", diagnosticRef: "email-verification-consume:email_verification_artifact_not_admitted" }, ["acquire", "goto", "prepare", "admit", "consume", "dispose", "release"]],
    ["the dispatch throws after consume", "dispatch-throws", { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-otp", diagnosticRef: "email_verification:code_submit_failed" }, ["acquire", "goto", "prepare", "admit", "consume", "dispatch", "dispose", "release"]],
    ["the account surface confirms the bound e-mail", "completed", { kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-otp", artifactRef: ARTIFACT }, ["acquire", "goto", "prepare", "admit", "consume", "dispatch", "dispose", "release"]],
  ] as const)("when %s: one lease, one release, one dispose, and no code action before admission and consume", async (_label, exit, expected, order) => {
    const h = await candidateHarness(exit);
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject(expected);
    expect(h.order).toEqual(order);
    expect(h.pool.acquireContext).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.window.dispose).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(CODE);
  });

  // actionableEmailVerificationShape admits 4-12 digits; the candidate window admits 4-8 (email-verification-otp-window.ts).
  it.each(["123456789", "123456789012"])("a %s-long candidate code the worker gate admits but the window refuses stops before navigation or admission, and its context is released", async (code) => {
    windowGate.errors.length = 0;
    const h = await candidateHarness("completed", code, true);
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email_verification_otp_runtime_unsafe" });
    expect(windowGate.errors).toEqual(["OTP_WINDOW_CODE_INVALID"]);
    expect(h.order).toEqual(["acquire", "release"]);
    expect(h.goto).not.toHaveBeenCalled();
    expect(h.repository.admit).not.toHaveBeenCalled();
    expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(code);
  });

  it.each(["482", "1234567890123"])("a malformed %s-character code is refused before any browser context", async (code) => {
    const h = await candidateHarness("completed", code, true);
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_artifact_invalid" });
    expect(h.pool.acquireContext).not.toHaveBeenCalled();
    expect(h.repository.admit).not.toHaveBeenCalled();
  });
});
