import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, parseFulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { PlacementFulfillmentApiRepository } from "./placement-fulfillment-api-repository";
import * as loginEvidence from "./login-post-submit-evidence";

const RECEIPT_DIAGNOSTIC = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;
const SYNTHETIC_PASSWORD = "synthetic-password";
const SYNTHETIC_CALLBACK_TOKEN = "synthetic-callback-token";
const HASH = `sha256:${"ab".repeat(32)}` as `sha256:${string}`;

type EvidenceScript = "throw" | "unknown" | "destroyed-then-authenticated" | "none";

type ReceiptAdmission = {
  canonicalFact: (raw: unknown, workKind: "CLEAN_LOGIN") => {
    kind: string;
    diagnosticRef?: string;
    disposition?: string;
    next?: string;
  };
  rejectedReceiptFact: (diagnosticRef: "fulfillment-receipt-contract-invalid") => {
    kind: "WORK_STOPPED";
    disposition: "POLICY";
    next: "NONE";
    diagnosticRef: "fulfillment-receipt-contract-invalid";
  };
};

async function receiptAdmission(): Promise<ReceiptAdmission> {
  // Static import would compile the API module outside the worker rootDir.
  const specifier: string = "../../api/src/platform/placement-fulfillment-durable-internal";
  return import(specifier);
}

function canonicalLoginState(observationId: string, blockers: StructuredPageState["blockers"] = []): StructuredPageState {
  const surfaceId = "login-surface";
  const aria = { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false };
  const body = {
    schemaVersion: "structured-page-state/v1" as const,
    observationId,
    capturedAt: "2026-08-18T05:00:00.000Z",
    site: {
      siteId: "site-1",
      canonicalHost: "site.test",
      location: { scheme: "https" as const, origin: "https://site.test", path: "/login", pathClass: "LOGIN" as const, queryKeys: [] },
    },
    stage: "LOGGING_IN" as const,
    page: { kind: "LOGIN" as const, frameworkHints: [], dialogs: [] },
    session: {
      contextGeneration: 2,
      mode: "CREDENTIAL_BOUND" as const,
      credentialPath: "EXISTING_ACCOUNT" as const,
      auth: "PENDING" as const,
      emailVerification: "NOT_REQUIRED" as const,
    },
    surfaces: [{
      surfaceId,
      role: "LOGIN" as const,
      formFingerprint: HASH,
      method: "POST" as const,
      actionPath: "/login",
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [] },
    }],
    controls: [
      {
        controlId: "identifier-control", surfaceId, kind: "INPUT" as const, ariaRole: "textbox" as const, accessibleName: null,
        ariaState: aria, semanticRole: "LOGIN_IDENTIFIER" as const, labelHash: HASH, required: false, disabled: false,
        completion: "EMPTY" as const, capabilities: ["FILL" as const], validation: [],
      },
      {
        controlId: "password-control", surfaceId, kind: "INPUT" as const, ariaRole: "textbox" as const, accessibleName: null,
        ariaState: aria, semanticRole: "PASSWORD" as const, labelHash: HASH, required: false, disabled: false,
        completion: "EMPTY" as const, capabilities: ["FILL" as const], validation: [],
      },
      {
        controlId: "commit-control", surfaceId, kind: "BUTTON" as const, ariaRole: "button" as const, accessibleName: null,
        ariaState: aria, semanticRole: "UNKNOWN" as const, labelHash: HASH, required: false, disabled: false,
        completion: "EMPTY" as const, capabilities: ["CLICK" as const], validation: [],
      },
    ],
    actions: [
      {
        actionId: "identifier-action", tool: "FILL" as const, controlId: "identifier-control", navigationRef: null, navigation: null,
        valueRef: "LOGIN_IDENTIFIER" as const, semanticFamily: "login-identifier", derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [],
      },
      {
        actionId: "password-action", tool: "FILL" as const, controlId: "password-control", navigationRef: null, navigation: null,
        valueRef: "PASSWORD" as const, semanticFamily: "login-password", derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [],
      },
      {
        actionId: "login-commit", tool: "CLICK" as const, controlId: "commit-control", navigationRef: null, navigation: null,
        valueRef: null, semanticFamily: "login-submit", derivedIntent: "LOGIN_SUBMIT" as const, evidenceRefs: [],
      },
    ],
    blockers,
    progress: {
      businessCheckpoint: "LOGIN",
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: false,
      registrationSubmitOutcome: "NOT_ATTEMPTED" as const,
      placementPersistence: "NOT_STARTED" as const,
    },
    evidence: [],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function cleanLoginClaim(claimExpiresAt = new Date(Date.now() + 60_000).toISOString()) {
  return {
    claim: {
      workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "CLEAN_LOGIN" as const, generation: 1,
      claimAttempt: 1, claimExpiresAt, allowedEffects: "LIVE" as const,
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

function runLogin(options: { evidence: EvidenceScript; claimExpiresAt?: string; blockers?: StructuredPageState["blockers"] }) {
  const repository = {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(),
    admit: vi.fn(async () => ({ mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" as const })),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_after_login"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(
    {} as never,
    repository as never,
    undefined,
    vi.fn(async () => ({ loginIdentifier: "user@example.test", password: SYNTHETIC_PASSWORD, email: "user@example.test" })) as never,
    authStates as never,
  );
  const preSubmit = canonicalLoginState("pre-submit-login");
  const laterRead = canonicalLoginState("post-submit-login", options.blockers ?? []);
  const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
  const evidence = { thrown: [] as string[] };
  const page = {
    evaluate: vi.fn(async (fn: unknown) => {
      const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
      if (!source.includes("passwordVisible")) return undefined;
      if (options.evidence === "throw") {
        evidence.thrown.push("synthetic-observation-error");
        throw new Error("synthetic-observation-error");
      }
      if (options.evidence === "unknown") {
        evidence.thrown.push("something-else");
        throw new Error("something-else");
      }
      if (options.evidence === "destroyed-then-authenticated") {
        if (evidence.thrown.length === 0) {
          evidence.thrown.push("Execution context was destroyed");
          throw new Error("Execution context was destroyed");
        }
        return { passwordVisible: false, logoutVisible: true, path: "/dashboard" };
      }
      return { passwordVisible: false, logoutVisible: false, path: "/login" };
    }),
    locator: observedControlLocators(preSubmit, () => locator),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    url: vi.fn(() => "https://site.test/login"),
    mainFrame: vi.fn(() => ({})),
  };
  const context = { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as never as { withPage: (...args: unknown[]) => Promise<unknown> }, "withPage").mockImplementation((async (...args: unknown[]) => {
    const visit = args[3] as (page: unknown, context: unknown) => Promise<unknown>;
    return visit(page, context);
  }) as never);
  vi.spyOn(runtime as never as { goto: (...args: unknown[]) => Promise<unknown> }, "goto").mockResolvedValue({ status: () => 200 });
  let observations = 0;
  vi.spyOn(runtime as never as { observe: () => Promise<StructuredPageState> }, "observe").mockImplementation((async () => {
    observations += 1;
    return observations < 3 ? preSubmit : laterRead;
  }) as never);
  vi.spyOn(runtime as never as { plannedActions: () => Promise<StructuredPageState["actions"]> }, "plannedActions")
    .mockResolvedValueOnce(preSubmit.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT"))
    .mockResolvedValueOnce(preSubmit.actions);
  return { runtime, locator, evidence, loaded: cleanLoginClaim(options.claimExpiresAt) };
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

async function settleExecutedFact(workRef: string, generation: number, fact: unknown) {
  const startedAt = "2026-10-15T00:00:00.000Z";
  const finishedAt = "2026-10-15T00:00:01.000Z";
  const calls: Array<{ url: string; body: string; token: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const headers = init?.headers ?? {};
    calls.push({
      url: String(url),
      body: String(init?.body ?? ""),
      token: typeof headers["x-worker-token"] === "string" ? headers["x-worker-token"] : null,
    });
    return { ok: true, status: 200, json: async () => ({ settled: true }) };
  }));
  const repository = new PlacementFulfillmentApiRepository({
    apiBaseUrl: "https://callback.test/api",
    callbackToken: SYNTHETIC_CALLBACK_TOKEN,
    buildCommit: "synthetic-build",
  });
  await repository.settle(workRef, "worker-1", {
    schemaVersion: "fulfillment-worker-receipt/v1",
    workRef,
    generation,
    startedAt,
    finishedAt,
    fact,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`https://callback.test/api/worker/placement-fulfillments/${workRef}/receipt`);
  expect(calls[0]?.token).toBe(SYNTHETIC_CALLBACK_TOKEN);
  expect(calls[0]?.body).not.toContain(SYNTHETIC_PASSWORD);
  expect(calls[0]?.body).not.toContain(SYNTHETIC_CALLBACK_TOKEN);
  const payload = JSON.parse(calls[0]!.body) as { workerId?: unknown; receipt?: unknown };
  const receipt = parseFulfillmentWorkerReceipt(payload.receipt);
  const { canonicalFact, rejectedReceiptFact } = await receiptAdmission();
  expect(() => canonicalFact(receipt.fact, "CLEAN_LOGIN")).not.toThrow();
  const admitted = canonicalFact(receipt.fact, "CLEAN_LOGIN");
  const rejected = rejectedReceiptFact("fulfillment-receipt-contract-invalid");
  expect(admitted).not.toEqual(rejected);
  expect(admitted.diagnosticRef).not.toBe(rejected.diagnosticRef);
  expect(admitted.kind).not.toBe("WORK_STOPPED");
  return admitted;
}

describe("cleanLogin receipt diagnostic contract", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("admits an evidence failure for synthetic-observation-error after one click", async () => {
    const harness = runLogin({ evidence: "throw" });
    const fact = await harness.runtime.execute(harness.loaded as never, "worker-1") as { kind: string; diagnosticRef?: string };
    const admitted = await settleExecutedFact(harness.loaded.claim.workRef, harness.loaded.claim.generation, fact);

    expect(harness.evidence.thrown).toEqual(["synthetic-observation-error"]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(fact.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(fact.diagnosticRef).toBe("login_submit:no_request:none:0:0:stage:evidence:error:unknown:evidence:unobserved");
    expect(admitted.diagnosticRef).toBe(fact.diagnosticRef);
    expect(admitted.diagnosticRef).toMatch(RECEIPT_DIAGNOSTIC);
  });

  it("admits one CAPTCHA blocker and one MFA blocker without a thrown observation", async () => {
    const harness = runLogin({
      evidence: "none",
      blockers: [
        { code: "CAPTCHA", scope: "PAGE", evidenceRefs: [] },
        { code: "MFA", scope: "PAGE", evidenceRefs: [] },
      ],
    });
    const fact = await harness.runtime.execute(harness.loaded as never, "worker-1") as { kind: string; diagnosticRef?: string };
    const admitted = await settleExecutedFact(harness.loaded.claim.workRef, harness.loaded.claim.generation, fact);

    expect(harness.evidence.thrown).toEqual([]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(fact.diagnosticRef).toBe("login_submit:no_request:none:0:0:blocker:captcha:blocker:otp");
    expect(admitted.diagnosticRef).toBe(fact.diagnosticRef);
    expect(admitted.diagnosticRef).toMatch(RECEIPT_DIAGNOSTIC);
  });

  it("admits a long diagnostic that contained characters outside the receipt grammar", async () => {
    const hostileReply = `login_submit:${"x".repeat(50)}|BAD ${"y".repeat(200)}`;
    vi.spyOn(loginEvidence, "loginReplyDiagnostic").mockReturnValue(hostileReply);
    const harness = runLogin({ evidence: "throw" });
    const fact = await harness.runtime.execute(harness.loaded as never, "worker-1") as { kind: string; diagnosticRef?: string };
    const admitted = await settleExecutedFact(harness.loaded.claim.workRef, harness.loaded.claim.generation, fact);
    const expected = `login_submit:${"x".repeat(50)}:${"y".repeat(96)}`;

    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(expected).toHaveLength(160);
    expect(fact.diagnosticRef).toBe(expected);
    expect(admitted.diagnosticRef).toBe(expected);
    expect(admitted.diagnosticRef).toMatch(RECEIPT_DIAGNOSTIC);
    expect(admitted.diagnosticRef).not.toMatch(/[|A-Z\s]/u);
  });

  it("does not click a second time when the post-submit error is unknown", async () => {
    const harness = runLogin({ evidence: "unknown" });
    const fact = await harness.runtime.execute(harness.loaded as never, "worker-1") as { kind: string; diagnosticRef?: string };
    const admitted = await settleExecutedFact(harness.loaded.claim.workRef, harness.loaded.claim.generation, fact);

    expect(harness.evidence.thrown).toEqual(["something-else"]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(fact.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(admitted.diagnosticRef).toMatch(RECEIPT_DIAGNOSTIC);
    expect(admitted.kind).toBe("MUTATION_DISPATCH_UNCERTAIN");
  });

  it("does not return CLEAN_LOGIN_COMPLETED when the claim is already expired", async () => {
    const harness = runLogin({
      evidence: "destroyed-then-authenticated",
      claimExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const fact = await harness.runtime.execute(harness.loaded as never, "worker-1") as { kind: string; diagnosticRef?: string };
    const admitted = await settleExecutedFact(harness.loaded.claim.workRef, harness.loaded.claim.generation, fact);

    expect(harness.evidence.thrown).toEqual(["Execution context was destroyed"]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(fact.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(admitted.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(admitted.diagnosticRef).toMatch(RECEIPT_DIAGNOSTIC);
  });
});
