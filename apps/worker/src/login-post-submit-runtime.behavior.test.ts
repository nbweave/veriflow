import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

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

/** Root2571: the submit click fails with a TimeoutError after the passive watch saw synthetic events. */
type SubmitFailure = "masked-navigated" | "masked-still" | "masked-late-navigation" | "no-watch";

function runLogin(options: { evidence: EvidenceScript; claimExpiresAt?: string; failBeforeClick?: boolean; laterHasCaptcha?: boolean; proofMode?: "public" | "wrong" | "stale" | "positive" | "expired"; submitFailure?: SubmitFailure }) {
  const repository = {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(),
    admit: vi.fn(async (_workRef: string, input: { selectedActionId?: string; operation?: string }) => {
      expect(input.operation).not.toBe("PLACEMENT_WRITE");
      return { mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" as const };
    }),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_after_login"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(
    {} as never,
    repository as never,
    undefined,
    vi.fn(async () => ({ loginIdentifier: "user@example.test", password: "runtime-only-secret", email: "user@example.test" })) as never,
    authStates as never,
  );
  const preSubmit = loginState();
  const laterRead = {
    ...preSubmit,
    observationId: "post-submit-later-read",
    blockers: options.laterHasCaptcha ? [{ code: "CAPTCHA" }] : [],
  };
  const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
  if (options.failBeforeClick) locator.fill.mockRejectedValue(new Error("pre-submit-fill-failed"));
  const mainFrame = {};
  // Synthetic watch events only (no page, request or network): a main-frame navigation and/or one same-origin beacon.
  const fire = (event: string, request: object) => (page.on.mock.calls as unknown as Array<[string, (request: object) => void]>).find(([name]) => name === event)?.[1](request);
  const navigation = { isNavigationRequest: () => true, frame: () => mainFrame };
  if (options.submitFailure) locator.click.mockImplementation(async () => {
    if (options.submitFailure === "masked-navigated") fire("request", navigation);
    if (options.submitFailure !== "no-watch") {
      const beacon = { isNavigationRequest: () => false, frame: () => mainFrame, url: () => "https://site.test/beacon", method: () => "POST",
        postDataBuffer: () => Buffer.from("tick"), headers: () => ({ "content-type": "text/plain" }), response: async () => ({ status: () => 200 }) };
      fire("request", beacon);
      fire("requestfinished", beacon);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw Object.assign(new Error("locator.click: Timeout exceeded."), { name: "TimeoutError" });
  });
  // Fires after the failure, during the post-failure auth save: a later event must not change the recorded diagnostic.
  if (options.submitFailure === "masked-late-navigation") authStates.save.mockImplementation(async () => { fire("request", navigation); return "fulfillment_auth_after_login"; });
  const evidence = { thrown: [] as string[], returned: 0 };
  let proofReads=0;
  const page = {
    goto: vi.fn(async (url:string)=>{
      proofReads++;const anonymous=proofReads===1;
      const authenticated=!anonymous || options.proofMode==="public";
      const subject=authenticated?(options.proofMode==="wrong"?"wrong@example.test":"user@example.test"):null;
      const body=Buffer.from(JSON.stringify({authenticated,subject}));
      return {url:()=>url,status:()=>authenticated?200:401,request:()=>({redirectedFrom:()=>null}),fromServiceWorker:()=>false,
        allHeaders:async()=>({'content-type':'application/json','cache-control':'no-store','content-length':String(body.length)}),body:async()=>body};
    }),
    evaluate: vi.fn(async (fn: unknown) => {
      const source = typeof fn === "function" ? Function.prototype.toString.call(fn) : "";
      if (!source.includes("passwordVisible")) return undefined;
      if (options.evidence === "none") return { passwordVisible: false, logoutVisible: false, path: "/login" };
      if (options.evidence === "unknown") {
        evidence.thrown.push("something-else");
        throw new Error("something-else");
      }
      if (evidence.thrown.length === 0) {
        evidence.thrown.push("Execution context was destroyed");
        throw new Error("Execution context was destroyed");
      }
      evidence.returned += 1;
      if (options.evidence === "destroyed-then-authenticated") return { passwordVisible: false, logoutVisible: true, path: "/dashboard" };
      return { passwordVisible: false, logoutVisible: false, path: "/login" };
    }),
    locator: observedControlLocators(preSubmit, () => locator),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    url: vi.fn(() => options.proofMode ? "https://site.test/authenticated-subject" : "https://site.test/login"),
    mainFrame: vi.fn(() => mainFrame),
  };
  if (options.submitFailure === "no-watch") (page as { on?: unknown }).on = undefined;
  const context = { cookies: vi.fn(async()=> options.proofMode==="stale" ? [{name:"stale-auth"}] : []), storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, context)) as never);
  const goto = vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  let observations = 0;
  vi.spyOn(runtime as any, "observe").mockImplementation((async () => {
    observations += 1;
    return observations < 3 ? preSubmit : laterRead;
  }) as never);
  vi.spyOn(runtime as any, "plannedActions")
    .mockResolvedValueOnce(preSubmit.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT"))
    .mockResolvedValueOnce(preSubmit.actions);
  const loaded=cleanLoginClaim(options.claimExpiresAt);
  if(options.proofMode)(loaded.execution as any).accountProof={origin:"https://site.test",path:"/authenticated-subject",subject:"user@example.test",binding:"synthetic-api-bound-work",expiresAt:new Date(Date.now()+(options.proofMode==="expired"?-1000:60000)).toISOString()};
  return { runtime, repository, locator, goto, preSubmit, laterRead, evidence, loaded, authStates };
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

describe("cleanLogin post-submit runtime behavior", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["public","wrong","stale","expired"] as const)("a proof refuses %s authenticated evidence even if the DOM would report logout",async proofMode=>{
    const h=runLogin({evidence:"destroyed-then-authenticated",proofMode});
    const result=await h.runtime.execute(h.loaded,"worker-1") as {kind:string};
    expect(result.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(h.evidence.thrown).toEqual([]);
    expect(h.locator.click).toHaveBeenCalledTimes(proofMode==="wrong"?1:0);
  });
  it("only the exact post-admitted authenticated HTTP subject can produce a successful proof ref, with no DOM authentication heuristic",async()=>{
    const h=runLogin({evidence:"none",proofMode:"positive"});
    const result=await h.runtime.execute(h.loaded,"worker-1") as any;
    expect(result).toMatchObject({kind:"CLEAN_LOGIN_COMPLETED",credentialRef:"credential-1",mutationIntentRef:"login-mutation-1",accountProofRef:expect.stringMatching(/^account-proof:[a-f0-9]{64}$/)});
    expect(h.locator.click).toHaveBeenCalledTimes(1);expect(h.repository.admit).toHaveBeenCalledTimes(1);expect(h.evidence.thrown).toEqual([]);
  });

  it("recovers one destroyed post-submit read without a second login click or a 200 completion", async () => {
    const harness = runLogin({ evidence: "destroyed-once", laterHasCaptcha: true });
    const result = await harness.runtime.execute(harness.loaded, "worker-1") as {
      kind: string; operation?: string; diagnosticRef?: string; pageState?: unknown;
    };
    const navigation = await harness.goto.mock.results[0]?.value as { status?: () => number } | undefined;

    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(harness.repository.admit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.repository.admit.mock.calls)).not.toContain("PLACEMENT_WRITE");
    expect(harness.repository.admit.mock.calls[0]?.[1]).toMatchObject({ selectedActionId: "login-commit" });
    expect(result.operation).toBe("LOGIN_SUBMIT");
    expect(navigation?.status?.()).toBe(200);
    expect(result.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
    expect(harness.evidence.thrown).toEqual(["Execution context was destroyed"]);
    expect(result.diagnosticRef).toMatch(DIAGNOSTIC_REF);
    expect(result.pageState).toBe(harness.laterRead);
    expect(result.pageState === harness.preSubmit && result.diagnosticRef == null).toBe(false);
    expect(harness.evidence.returned).toBe(1);
  });

  it("does not click again when post-submit evidence throws an unknown error", async () => {
    const harness = runLogin({ evidence: "unknown" });
    const result = await harness.runtime.execute(harness.loaded, "worker-1") as { kind: string };

    expect(harness.evidence.thrown).toEqual(["something-else"]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(result.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
  });

  it("does not complete clean login when the claim already expired after a destroyed context", async () => {
    const harness = runLogin({
      evidence: "destroyed-then-authenticated",
      claimExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const result = await harness.runtime.execute(harness.loaded, "worker-1") as { kind: string };

    expect(harness.evidence.thrown).toEqual(["Execution context was destroyed"]);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(result.kind).not.toBe("CLEAN_LOGIN_COMPLETED");
  });

  it("does not click when login fails before the submit", async () => {
    const harness = runLogin({ evidence: "none", failBeforeClick: true });

    await expect(harness.runtime.execute(harness.loaded, "worker-1")).rejects.toThrow(/pre-submit-fill-failed/);
    expect(harness.locator.click).not.toHaveBeenCalled();
  });

  // Root2571: the submit-failure diagnostic gains a finite navigation token from the same watch observation. Disposition,
  // admission, single click and auth-save policy are unchanged; the token is not LOGIN, click, effect or auth proof.
  it.each([
    ["masked-navigated", "login_submit:uncorrelated_replied:2xx:0:1:stage:submit:error:timeout:evidence:unobserved:nav:1"],
    ["masked-still", "login_submit:uncorrelated_replied:2xx:0:1:stage:submit:error:timeout:evidence:unobserved:nav:0"],
    ["no-watch", "login_submit:no_watch:stage:submit:error:timeout:evidence:unobserved:nav:u"],
    // The late navigation fires during the post-failure auth save: the diagnostic was one snapshot taken at the failure.
    ["masked-late-navigation", "login_submit:uncorrelated_replied:2xx:0:1:stage:submit:error:timeout:evidence:unobserved:nav:0"],
  ] as const)("a %s submit timeout records its navigation token from the same observation as its reply segment", async (submitFailure, expected) => {
    const harness = runLogin({ evidence: "none", submitFailure });
    const result = await harness.runtime.execute(harness.loaded, "worker-1") as { kind: string; operation?: string; diagnosticRef?: string; authStateRef?: string | null };

    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", diagnosticRef: expected });
    expect(result.diagnosticRef).toMatch(DIAGNOSTIC_REF);
    expect(harness.locator.click).toHaveBeenCalledTimes(1);
    expect(harness.repository.admit).toHaveBeenCalledTimes(1);
    // Non-discovery clean login: the pre-dispatch snapshot and the post-failure save, exactly as before the token existed.
    expect(harness.authStates.save).toHaveBeenCalledTimes(2);
    expect(result.authStateRef).toBe("fulfillment_auth_after_login");
    expect(harness.evidence.thrown).toEqual([]);
  });
});
