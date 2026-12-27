import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime, FulfillmentRuntimeTransientError } from "./fulfillment-live-browser-runtime";
import { executeFulfillmentClaim } from "./placement-fulfillment-queue-worker";
import { CaptchaCanonicalActionError } from "./captcha-challenge-executor";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import * as captchaChallengeExecutor from "./captcha-challenge-executor";

afterEach(() => { vi.restoreAllMocks(); });

describe("offline verification recovery labeling", () => {
  it("OV-R1a unguarded click keeps a write fact while receipt is NOT_DISPATCHED", async () => {
    const { runtime, repository, locator, loaded, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(false);

    const result = await runtime.execute(loaded, "worker-1");

    expect(captchaChallengeExecutor.hasCaptchaPostSolveMutationGuards).toHaveBeenCalled();
    expect(locator.click).toHaveBeenCalledOnce();
    expect(result.kind).not.toBe("MUTATION_DISPATCH_NOT_STARTED");
    expect(["REGISTRATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN"]).toContain(result.kind);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(repository.markRegistrationSubmitted).toHaveBeenCalledOnce();
  });

  it("OV-R5 unguarded click does not emit MUTATION_DISPATCH_NOT_STARTED", async () => {
    const { runtime, locator, loaded, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(false);

    const result = await runtime.execute(loaded, "worker-1");

    expect(locator.click).toHaveBeenCalledOnce();
    expect(result.kind).not.toBe("MUTATION_DISPATCH_NOT_STARTED");
  });

  it("RI-Q1 the guardless canonical helper returns non-observation after running its callback", async () => {
    // No retained guard exists for this fresh synthetic page. No browser or
    // server effect is asserted: the receipt only describes guarded transport.
    const action = vi.fn(async () => "callback-returned");
    const result = await captchaChallengeExecutor.runCaptchaPostSolveCanonicalActionWithReceipt(
      {} as never, { kind: "MUTATION" }, action,
    );
    expect(action).toHaveBeenCalledOnce();
    expect(result).toEqual({
      value: "callback-returned",
      receipt: { dispatchState: "NOT_DISPATCHED", responseStatus: null, responseStatusClass: "NONE", responseSignal: null },
    });
  });

  it("RI-Q2 definite unique-control failure after admission occurs before the click", async () => {
    const { runtime, repository, locator, loaded, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(true);
    repository.admit.mockImplementationOnce(async () => {
      // Change the control only after admission, not during unrelated prefill.
      locator.count.mockResolvedValue(0);
      return { mutationIntentRef: "mutation-1" };
    });
    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT",
      mutationIntentRef: "mutation-1", disposition: "TRANSIENT", next: "RETRY_LATER",
      diagnosticRef: "browser_mutation:registration_submit:not_dispatched:control_not_unique",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(locator.click).not.toHaveBeenCalled();
    expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();
  });

  it("RI-Q2 an invoked unguarded click that throws retains uncertain recovery references", async () => {
    const { runtime, repository, locator, loaded, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(false);
    locator.click.mockRejectedValueOnce(new Error("synthetic-error-after-possible-effect"));
    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT",
      mutationIntentRef: "mutation-1", credentialRef: "credential-1",
      mailboxLeaseRef: "mailbox-1", authStateRef: "auth-state-1", publicUrl: null,
      diagnosticRef: "browser_mutation:registration_submit:canonical_action:failed",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(locator.click).toHaveBeenCalledOnce();
    expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();
  });

  it("OV-R1b guarded REQUEST_MISSING after admit maps registration to MUTATION_DISPATCH_NOT_STARTED", async () => {
    const { runtime, repository, loaded, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(true);
    spyRequestMissingAfterAdmit();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_NOT_STARTED",
      operation: "REGISTRATION_SUBMIT",
      mutationIntentRef: "mutation-1",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();
  });

  it("OV-R1b guarded REQUEST_MISSING after admit maps login to MUTATION_DISPATCH_UNCERTAIN", async () => {
    const { runtime, repository, loaded, guards } = loginSubmitHarness();
    guards.mockReturnValue(true);
    spyRequestMissingAfterAdmit();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_UNCERTAIN",
      operation: "LOGIN_SUBMIT",
      mutationIntentRef: "login-mutation-1",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
  });

  it("OV-R1b guarded REQUEST_MISSING after admit maps place to MUTATION_DISPATCH_UNCERTAIN", async () => {
    const { runtime, repository, loaded, guards } = placeSubmitHarness();
    guards.mockReturnValue(true);
    spyRequestMissingAfterAdmit();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_UNCERTAIN",
      operation: "PLACEMENT_WRITE",
      mutationIntentRef: "mutation-1",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
  });

  it("OV-R2 missing intercepted request is a label, not a live-site inspection", async () => {
    // REQUEST_MISSING means the guard window never observed a matching request.
    // That is not proof the click had no external effect; this path never
    // inspects the real site (no public host, no provider, no 203.0.113.10).
    const { runtime, loaded, page, guards } = await registrationSubmitHarness();
    guards.mockReturnValue(true);
    spyRequestMissingAfterAdmit();

    const result = await runtime.execute(loaded, "worker-1");

    expect(result.kind).toBe("MUTATION_DISPATCH_NOT_STARTED");
    expect(String((result as { diagnosticRef?: string }).diagnosticRef ?? "")).toContain("request_missing");
    expect(page.goto).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("203.0.113.10");
  });

  it.each([
    ["INDETERMINATE", "OPERATOR", "model-request-already-dispatched-reconciliation-required"],
    ["POLICY", "NONE", "planning-policy-stop"],
    ["BUDGET", "NEW_INTENT", "model-request-cost-exceeds-remaining-budget"],
  ] as const)("OV-R4b preserves planning %s/%s without admitting a mutation", async (disposition, next, diagnosticRef) => {
    // OPERATOR is the planning service's existing contract for an already
    // dispatched model request; see runtime-evidence-consistency-20260910.md.
    // The former NEW_INTENT assertion characterized the defect, not authority.
    const fixture = browserFixture({ "/signup": registrationPage() });
    const repository = repositoryFixture();
    const stop = { state: "STOPPED", next, disposition, diagnosticRef };
    repository.plan.mockResolvedValue(stop as never);
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
    const loaded = claim();
    loaded.execution.entryPath = "/signup";

    const result = await runtime.exploreGoal(loaded, "worker-1");
    expect(repository.plan).toHaveBeenCalledOnce();
    const pageState = repository.plan.mock.calls[0]![1].pageState;
    expect(result).toEqual({ kind: "WORK_STOPPED", next, disposition, diagnosticRef, pageState });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();

    // The queue's persisted planning-stop path must agree with the fresh
    // browser result, and must not re-enter either execution implementation.
    const browser = { execute: vi.fn() };
    const live = { execute: vi.fn(), exploreGoal: vi.fn(), diagnoseResource: vi.fn() };
    const replayed = await executeFulfillmentClaim({
      ...loaded, planningOutcome: { ...stop, pageState },
    }, browser, live, "worker-1");
    expect(replayed).toEqual(result);
    expect(browser.execute).not.toHaveBeenCalled();
    expect(live.execute).not.toHaveBeenCalled();
    expect(live.exploreGoal).not.toHaveBeenCalled();
    expect(live.diagnoseResource).not.toHaveBeenCalled();
  });

  it("RI-Q3 transient planning still throws rather than becoming terminal operator advice", async () => {
    const fixture = browserFixture({ "/signup": registrationPage() });
    const repository = repositoryFixture();
    repository.plan.mockResolvedValue({
      state: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER",
      diagnosticRef: "model-provider-timeout",
    } as never);
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
    const loaded = claim();
    loaded.execution.entryPath = "/signup";
    await expect(runtime.exploreGoal(loaded, "worker-1")).rejects.toBeInstanceOf(FulfillmentRuntimeTransientError);
    expect(repository.plan).toHaveBeenCalledOnce();
    expect(repository.admit).not.toHaveBeenCalled();
  });
});

function spyRequestMissingAfterAdmit() {
  // Historical mapping-only injection: this deliberately does NOT invoke the
  // supplied action callback or exercise the retained request gate. It cannot
  // prove a post-click external effect, absence, or the final withPage check.
  vi.spyOn(captchaChallengeExecutor, "runCaptchaPostSolveCanonicalActionWithReceipt").mockRejectedValue(
    new CaptchaCanonicalActionError("REQUEST_MISSING", "NOT_DISPATCHED", "NONE", undefined),
  );
}

async function registrationSubmitHarness() {
  const observed = await extractWorkerStructuredPageState({
    url: () => "https://site.test/signup",
    evaluate: async () => registrationPage(),
  } as never, {
    schemaVersion: "browser-execution-command/v1", executionRef: "registration-submit", operation: "OBSERVE_SAME_ORIGIN",
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
    target: { canonicalOrigin: "https://site.test", path: "/signup" },
  }, "2026-08-25T00:00:01.000Z");
  const state = restateRegistrationReady(observed);
  const commit = state.actions.find((action) => action.derivedIntent === "REGISTRATION_SUBMIT")!;
  const locator = {
    count: vi.fn(async () => 1),
    fill: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => ({
      ok: true, expectedUrl: "https://site.test/signup", expectedMethod: "POST",
      expectedPostData: "email=member", expectedBodyFormDigest: null,
    })),
  };
  const page = {
    url: vi.fn(() => "https://site.test/account"),
    goto: vi.fn(),
    locator: observedControlLocators(state, () => locator),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => ({
      passwordVisible: false, logoutVisible: true, path: "/account",
      captchaSelector: undefined, registrationForm: undefined, loginForm: undefined,
      authenticatedSignal: "log out", accountCreatedSignal: "account created",
      registrationRejected: false, emailConfirmationRequired: false,
      successMessages: ["account created"], accountNavigation: ["log out"],
    })),
    context: vi.fn(() => ({ cookies: vi.fn(async () => [{ name: "sessionid", value: "opaque" }]) })),
  };
  const context = { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  const repository = repositoryFixture();
  repository.bindRegistrationResources.mockResolvedValue({
    credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
    mailReservationRef: "mailbox-1",
  });
  repository.admit.mockResolvedValue({ mutationIntentRef: "mutation-1" });
  const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(
    {} as never,
    repository as never,
    undefined,
    vi.fn(async () => ({ loginIdentifier: "member", password: "secret", email: "member@example.test" })) as never,
    authStates as never,
  );
  vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](page, context));
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
  vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
  vi.spyOn(runtime as any, "plannedActions").mockResolvedValueOnce([]).mockResolvedValueOnce([commit]);
  const guards = vi.spyOn(captchaChallengeExecutor, "hasCaptchaPostSolveMutationGuards");
  const loaded = {
    ...claim(),
    claim: { ...claim().claim, kind: "REGISTER" },
    current: { latestPageState: state },
    execution: { ...claim().execution, entryPath: "/signup" },
  };
  return { runtime, repository, locator, page, loaded, guards };
}

function loginSubmitHarness() {
  const repository = repositoryFixture();
  repository.admit.mockResolvedValue({ mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" });
  const authStates = { save: vi.fn(async () => "fulfillment_auth_after_login"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(
    {} as never,
    repository as never,
    undefined,
    vi.fn(async () => ({ loginIdentifier: "user@example.test", password: "runtime-only-secret", email: "user@example.test" })) as never,
    authStates as never,
  );
  const state = loginStateFixture();
  const locator = {
    count: vi.fn(async () => 1),
    fill: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => ({
      ok: true, expectedUrl: "https://site.test/login", expectedMethod: "POST",
      expectedPostData: "login=user", expectedBodyFormDigest: null,
    })),
  };
  const page = {
    evaluate: vi.fn(async () => false),
    locator: observedControlLocators(state, () => locator),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
  };
  const context = { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, context)) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  vi.spyOn(runtime as any, "plannedActions")
    .mockResolvedValueOnce(state.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT"))
    .mockResolvedValueOnce(state.actions);
  vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
  const guards = vi.spyOn(captchaChallengeExecutor, "hasCaptchaPostSolveMutationGuards");
  return { runtime, repository, loaded: cleanLoginClaim(), guards };
}

function placeSubmitHarness() {
  const repository = repositoryFixture();
  repository.admit.mockResolvedValue({ mutationIntentRef: "mutation-1", operation: "PLACEMENT_WRITE" });
  const authStates = { save: vi.fn(async () => "fulfillment_auth_prior"), load: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, undefined, authStates as never);
  const state = placementStateFixture();
  const locator = {
    count: vi.fn(async () => 1),
    fill: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => ({
      ok: true, expectedUrl: "https://site.test/account/edit", expectedMethod: "POST",
      expectedPostData: "website=https://target.example/", expectedBodyFormDigest: null,
    })),
  };
  const page = {
    url: vi.fn(() => "https://site.test/account/edit"),
    locator: observedControlLocators(state, () => locator),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
  };
  vi.spyOn(runtime as any, "loadSession").mockResolvedValue({ contextGeneration: 2, storageState: { cookies: [], origins: [] } });
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page)) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  vi.spyOn(runtime as any, "plannedActions").mockResolvedValue(state.actions);
  vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
  const guards = vi.spyOn(captchaChallengeExecutor, "hasCaptchaPostSolveMutationGuards");
  const loaded = {
    ...claim(),
    claim: { ...claim().claim, kind: "PLACE" },
    current: { latestPageState: state },
    execution: {
      ...claim().execution,
      authStateRef: "fulfillment_auth_prior",
      credential: { credentialId: "credential-1" },
      placementHint: { preferredEditUrl: "https://site.test/account/edit", expectedPublicProfileUrl: null },
    },
  };
  return { runtime, repository, loaded, guards };
}

function repositoryFixture() {
  return {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(async (_workRef: string, input: { pageState: StructuredPageState; planType: TypedExecutionPlan["planType"] }) => ({ plan: input.pageState.blockers.some((blocker) => blocker.code === "CAPTCHA") ? captchaPlan(input.pageState) : strategyPlan(input.pageState) ?? navigationPlan(input.pageState, input.planType) })),
    renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
    bindRegistrationResources: vi.fn(),
    admit: vi.fn(),
    markRegistrationSubmitted: vi.fn(async () => ({})),
    authorizeCaptcha: vi.fn(async () => ({ authorized: true, authorizationRef: "captcha-authorization-1", dispatch: "CREATED", provider: "capmonster", ordinal: 1, maxSolves: 1 })),
    renewCaptchaClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 180_000).toISOString(), advancedCaptchaAuthority: undefined })),
    recordCaptchaProgress: vi.fn(async () => ({ recorded: true, replay: false })),
    authorizeCaptchaHydration: vi.fn(),
    settleCaptchaHydration: vi.fn(),
    settleCaptcha: vi.fn(async () => ({ settled: true, replay: false })),
    recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
    waitForVerification: vi.fn(), consumeVerification: vi.fn(), verify: vi.fn(),
    renewPublicVerification: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 45_000).toISOString() })),
  };
}

function navigationPlan(state: StructuredPageState, planType: TypedExecutionPlan["planType"] = "GOAL", firstAvailable = false): TypedExecutionPlan {
  const actions = state.actions.filter((action) => action.tool === "NAVIGATE" && action.derivedIntent === "NAVIGATION");
  if (actions.length !== 1 && !firstAvailable || !actions.length) throw new Error("fixture expects one route");
  return {
    schemaVersion: "typed-execution-plan/v1",
    planId: `plan:${state.observationId}`,
    generation: 1,
    goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType,
    nodes: [{
      nodeId: "navigate-1",
      kind: "BROWSER_ACTION",
      actionId: actions[0]!.actionId,
      preconditions: [{ kind: "SOURCE_STATE_MATCH", executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }],
      postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash },
    }],
    edges: [],
    exits: [{ from: "navigate-1", outcome: "BOUNDARY_REACHED", when: ["APPLIED_PROGRESS"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function captchaPlan(state: StructuredPageState): TypedExecutionPlan {
  return {
    schemaVersion: "typed-execution-plan/v1", planId: `captcha:${state.observationId}`, generation: 1, goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType: "GOAL",
    nodes: [{ nodeId: "solve-captcha", kind: "CAPABILITY_REQUEST", capabilityId: "SOLVE_CURRENT_CAPTCHA", preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
    edges: [], exits: [{ from: "solve-captcha", outcome: "REPLAN", when: ["APPLIED_PROGRESS", "APPLIED_NO_PROGRESS"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function strategyPlan(state: StructuredPageState): TypedExecutionPlan | null {
  const capabilityId = state.surfaces.some((surface) => surface.active && surface.role === "LOGIN") ? "USE_EXISTING_ACCOUNT"
    : state.surfaces.some((surface) => surface.active && surface.role === "REGISTRATION") ? "REQUEST_FRESH_REGISTRATION" : null;
  if (!capabilityId) return null;
  return {
    schemaVersion: "typed-execution-plan/v1", planId: `strategy:${state.observationId}`, generation: 1, goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash }, planType: "GOAL",
    nodes: [{ nodeId: "strategy-1", kind: "CAPABILITY_REQUEST", capabilityId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
    edges: [], exits: [{ from: "strategy-1", outcome: "REPLAN", when: ["APPLIED_PROGRESS"] }], limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function browserFixture(pages: Record<string, unknown>, redirectTo?: string, interceptedRedirectTo?: string, initialCookies: Array<unknown> = []) {
  let current = "https://site.test/";
  let routeHandler: ((route: any) => Promise<void>) | undefined;
  const visited: string[] = [];
  const pageObject = {
    addInitScript: vi.fn(async () => undefined),
    on: vi.fn(),
    route: vi.fn(async (_pattern: string, handler: (route: any) => Promise<void>) => { routeHandler = handler; }),
    routeWebSocket: vi.fn(async () => undefined),
    url: () => current,
    goto: vi.fn(async (url: string) => {
      if (interceptedRedirectTo && routeHandler) {
        let aborted = false;
        await routeHandler({
          request: () => ({ isNavigationRequest: () => true, frame: () => pageObject.mainFrame(), url: () => interceptedRedirectTo }),
          abort: vi.fn(async () => { aborted = true; }),
          fallback: vi.fn(async () => undefined),
        });
        if (aborted) throw new Error("page.goto: net::ERR_FAILED");
      }
      current = redirectTo ?? new URL(url).href;
      visited.push(new URL(current).pathname);
      return { status: () => 200 };
    }),
    mainFrame: vi.fn(() => pageObject),
    evaluate: vi.fn(async () => pages[new URL(current).pathname] ?? page([])),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
  };
  const context = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    cookies: vi.fn(async () => initialCookies),
    newPage: vi.fn(async () => pageObject),
    storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
  };
  const release = vi.fn(async () => undefined);
  const pool = { acquireContext: vi.fn(async () => ({ context, browserId: 1, markBrowserError: vi.fn(), release })) };
  return { pool, preflight: { assertAllowed: vi.fn(async () => undefined) }, visited, release, goto: pageObject.goto };
}

function placementStateFixture(valueRef: "WEBSITE" | "PLACEMENT_CONTENT" = "WEBSITE") {
  const surfaceId = "placement-surface";
  const website = { actionId: "website-action", controlId: "website-control", tool: "FILL", valueRef, derivedIntent: "FIELD_INPUT" };
  const commit = { actionId: "placement-commit", controlId: "commit-control", tool: "CLICK", derivedIntent: "PLACEMENT_WRITE" };
  return {
    blockers: [],
    page: { kind: "OTHER" },
    site: { location: { path: "/account/edit" } },
    session: { credentialPath: "EXISTING_ACCOUNT" },
    surfaces: [{ surfaceId, active: true, role: "PLACEMENT", commit: { kind: "SUBMIT" }, blockers: [] }],
    controls: [{ controlId: "website-control", surfaceId, kind: "INPUT", accessibleName: null }, { controlId: "commit-control", surfaceId, kind: "BUTTON", accessibleName: null }],
    actions: [website, commit],
  } as unknown as StructuredPageState;
}

function loginStateFixture() {
  const surfaceId = "login-surface";
  const identifier = { actionId: "identifier-action", controlId: "identifier-control", tool: "FILL", valueRef: "LOGIN_IDENTIFIER", derivedIntent: "FIELD_INPUT" };
  const password = { actionId: "password-action", controlId: "password-control", tool: "FILL", valueRef: "PASSWORD", derivedIntent: "FIELD_INPUT" };
  const commit = { actionId: "login-commit", controlId: "commit-control", tool: "CLICK", derivedIntent: "LOGIN_SUBMIT" };
  return {
    blockers: [],
    page: { kind: "LOGIN" },
    site: { location: { path: "/login" } },
    session: { credentialPath: "EXISTING_ACCOUNT" },
    surfaces: [{ surfaceId, active: true, role: "LOGIN", commit: { kind: "SUBMIT" }, blockers: [] }],
    controls: [
      { controlId: "identifier-control", surfaceId, kind: "INPUT", accessibleName: null },
      { controlId: "password-control", surfaceId, kind: "INPUT", accessibleName: null },
      { controlId: "commit-control", surfaceId, kind: "BUTTON", accessibleName: null },
    ],
    actions: [identifier, password, commit],
  } as unknown as StructuredPageState;
}

function claim() {
  return {
    claim: {
      workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "OBSERVE_CURRENT_STATE", generation: 1,
      claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE",
    },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1",
      leaseOwner: "owner-1",
      leaseGeneration: 1,
      entryPath: "/",
      accountRouteKind: null as "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" | null,
      existingCredentialRef: null as string | null,
      targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
    },
    current: {},
  };
}

function cleanLoginClaim() {
  return {
    ...claim(),
    claim: { ...claim().claim, kind: "CLEAN_LOGIN" },
    execution: {
      ...claim().execution,
      existingCredentialRef: "credential-1",
      credential: {
        kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
        email: "user@example.test", credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref",
      },
    },
  };
}

function page(links: Array<{ href: string; label: string }>) {
  return { frameworkHints: [], dialogs: [], forms: [], looseControls: [], links, captchaPresent: false };
}

function registrationPage() {
  const control = (type: string, name: string, label: string, autocomplete = "") => ({
    tag: type === "submit" ? "button" : "input", type, role: "", autocomplete, name, label,
    required: type !== "submit", disabled: false, checked: null, readonly: false, hasValue: false, aria: {},
  });
  return {
    frameworkHints: [], dialogs: [], links: [], captchaPresent: false, looseControls: [],
    forms: [{
      method: "post", action: "/signup", controls: [
        control("email", "email", "Email", "email"),
        control("password", "password", "Password", "new-password"),
        control("password", "password_confirmation", "Confirm password", "new-password"),
        control("submit", "submit", "Create account"),
      ],
    }],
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
 * callback keeps the fake's prior behavior: the target's own evaluate (the canned mutation contract here), or
 * `otherwise`, else the TypeError of a locator that has no evaluate.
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

function restateRegistrationReady(observed: StructuredPageState) {
  const { hashes: _hashes, ...durableBody } = observed;
  const durable = {
    ...durableBody,
    progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const },
  };
  return { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
}
