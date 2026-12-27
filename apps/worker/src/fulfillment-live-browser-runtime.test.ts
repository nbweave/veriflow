import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, EMAIL_VERIFICATION_TERMINAL_CODES, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, mailboxMagicLinkVerificationIdentity, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { classifyFulfillmentNavigationInterruption, DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY, classifyRegistrationMutationResponse, classifyRegistrationPostSubmit, expectedPublicAnchor, FulfillmentLiveBrowserRuntime, FulfillmentRuntimeTransientError, genericRegistrationCompletionEvidence, hasCurrentAdvancedCaptchaAuthority, invalidCombinedLoginIdentifierRepairAvailable, locatorForAction, loginIdentifierValue, loginSubmitEffectAbsent, placementStartUrl, repairInvalidCredentialPrefill, renderPlacementContent, requiredCredentialValidationBlocked, tryReadonlyExplorationClick, visibleRegistrationResponseText } from "./fulfillment-live-browser-runtime";
import { BrowserExecutionPreflightError } from "./browser-execution-preflight";
import { isBrowserInfrastructureError } from "./browser-pool";
import { PlacementFulfillmentApiError } from "./placement-fulfillment-api-repository";
import { FulfillmentCaptchaBrokerError } from "./captcha-challenge-executor";
import { FulfillmentSecretResolutionError } from "./fulfillment-secret-resolver";
import { executeFulfillmentClaim } from "./placement-fulfillment-queue-worker";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { otpValuePresent } from "./email-verification-otp-window";
import * as resourceDiagnostic from "./captcha-resource-diagnostic";
import { directedLoginStep } from "./fulfillment-live-browser-runtime";

// The main-frame guard (fulfillment-main-frame-guard.ts) belongs to partition P5 and drives a real CDP session, so
// these fake-page tests replace it with a recording double. Real-browser cases live in
// fulfillment-live-browser-runtime.guard.browser.test.ts.
const guardDouble = vi.hoisted(() => ({
  install: vi.fn(),
  failInstall: null as Error | null,
  guards: new WeakMap<object, { failed: boolean; refusals: number; popupsBlocked: number }>(),
  onBlocked: null as ((error: Error) => void) | null,
}));
vi.mock("./fulfillment-main-frame-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fulfillment-main-frame-guard")>();
  return {
    ...actual,
    mainFrameGuardFor: (page: object) => guardDouble.guards.get(page),
    installMainFrameGuard: async (context: unknown, page: object, input: { canonicalOrigin: string; requestPolicy?: unknown; onBlocked: (error: Error) => void }) => {
      guardDouble.install(context, page, input);
      if (guardDouble.failInstall) throw guardDouble.failInstall;
      const guard = { failed: false, refusals: 0, popupsBlocked: 0 };
      guardDouble.guards.set(page, guard);
      guardDouble.onBlocked = input.onBlocked;
      return guard;
    },
  };
});
beforeEach(() => {
  guardDouble.install.mockClear();
  guardDouble.failInstall = null;
  guardDouble.onBlocked = null;
});

describe("VNext terminal solver-free resource diagnostic wiring", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const config = { captchaResourceDiagnosticPath: "/plugins/captcha/captcha.js", artifactsDir: "/unused-test-artifacts", buildCommit: "a".repeat(40) };
  function loadedClaim(): any {
    const loaded: any = claim();
    loaded.claim.workRef = `fulfillment_work_${"d".repeat(64)}`;
    loaded.execution.entryPath = "/register";
    loaded.execution.advancedCaptchaAuthority = advancedCaptchaAuthority(loaded, "worker-1");
    return loaded;
  }
  function setup(settings = config, initialCookies: unknown[] = []) {
    const fixture = browserFixture({}, undefined, undefined, initialCookies);
    const repository = repositoryFixture();
    const credential = vi.fn(); const proxy = vi.fn(); const captcha = { executeCurrent: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight, credential as never, undefined, captcha, proxy as never, settings);
    return { fixture, repository, credential, proxy, captcha, runtime };
  }
  function noBusiness(f: ReturnType<typeof setup>) {
    expect(f.credential).not.toHaveBeenCalled(); expect(f.proxy).not.toHaveBeenCalled();
    expect(f.captcha.executeCurrent).not.toHaveBeenCalled();
    for (const callback of Object.values(f.repository)) expect(callback).not.toHaveBeenCalled();
  }

  it("is inert unless explicitly configured", async () => {
    const f = setup({ ...config, captchaResourceDiagnosticPath: undefined } as never);
    await expect(f.runtime.diagnoseResource(loadedClaim(), "worker-1")).resolves.toBeNull();
    expect(f.fixture.pool.acquireContext).not.toHaveBeenCalled(); noBusiness(f);
  });

  it("uses a fresh anonymous first page and normal preflight/entry then stops before all business calls", async () => {
    const f = setup(); const loaded = loadedClaim(); const browser = { execute: vi.fn() }; const typed = { execute: vi.fn() };
    const capture = vi.spyOn(resourceDiagnostic, "captureCaptchaResourceDiagnostic").mockImplementationOnce(async (_page, scope, navigate, signal) => {
      expect(scope.workHash).toMatch(/^[a-f0-9]{64}$/); expect(signal.aborted).toBe(false);
      await navigate(scope.deadlineAt);
      return `captcha-resource:${"b".repeat(64)}`;
    });
    await expect(executeFulfillmentClaim(loaded, browser as never, f.runtime, "worker-1", typed as never)).resolves.toMatchObject({ kind: "WORK_STOPPED", next: "OPERATOR", diagnosticRef: `captcha-resource:${"b".repeat(64)}` });
    expect(capture).toHaveBeenCalledOnce(); expect(f.fixture.pool.acquireContext).toHaveBeenCalledWith({}, expect.any(Number));
    expect(f.fixture.preflight.assertAllowed).toHaveBeenCalledWith("https://site.test/register", expect.any(Number));
    expect(f.fixture.visited).toEqual(["/register"]); expect(f.fixture.release).toHaveBeenCalledOnce();
    expect(browser.execute).not.toHaveBeenCalled(); expect(typed.execute).not.toHaveBeenCalled(); noBusiness(f);
  });

  it.each(["authority-ref", "worker", "work", "expired", "claim-expired", "typed", "business-kind"])("terminalizes invalid %s scope without acquiring a browser", async (variant) => {
    const f = setup(); const loaded = loadedClaim();
    if (variant === "authority-ref") loaded.execution.advancedCaptchaAuthority.authorityRef = `candidate-draft:other_candidate:${"b".repeat(64)}`;
    if (variant === "worker") loaded.execution.advancedCaptchaAuthority.workerId = "other-worker";
    if (variant === "work") loaded.execution.advancedCaptchaAuthority.workRef = "other-work";
    if (variant === "expired") loaded.execution.advancedCaptchaAuthority.expiresAt = new Date(Date.now() - 1).toISOString();
    if (variant === "claim-expired") loaded.claim.claimExpiresAt = new Date(Date.now() - 1).toISOString();
    if (variant === "typed") loaded.execution.executorKind = "TYPED_API";
    if (variant === "business-kind") loaded.claim.kind = "REGISTER";
    const browser = { execute: vi.fn() }; const typed = { execute: vi.fn() };
    await expect(executeFulfillmentClaim(loaded, browser as never, f.runtime, "worker-1", typed as never)).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: variant === "authority-ref" ? "captcha-resource:runtime-failed" : "captcha-resource:scope-invalid" });
    if (variant === "authority-ref") expect(f.fixture.pool.acquireContext).toHaveBeenCalledOnce();
    else expect(f.fixture.pool.acquireContext).not.toHaveBeenCalled();
    expect(browser.execute).not.toHaveBeenCalled(); expect(typed.execute).not.toHaveBeenCalled(); noBusiness(f);
  });

  it("preserves a durable STOPPED result ahead of diagnostic navigation", async () => {
    const f = setup(); const loaded = loadedClaim();
    loaded.planningOutcome = { state: "STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "stop-requested" };
    await expect(executeFulfillmentClaim(loaded, { execute: vi.fn() } as never, f.runtime, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "stop-requested" });
    expect(f.fixture.pool.acquireContext).not.toHaveBeenCalled(); expect(f.fixture.goto).not.toHaveBeenCalled(); noBusiness(f);
  });

  it("rejects a nonempty context before navigation or capture", async () => {
    const f = setup(config, [{ name: "unexpected" }]); const capture = vi.spyOn(resourceDiagnostic, "captureCaptchaResourceDiagnostic");
    await expect(f.runtime.diagnoseResource(loadedClaim(), "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "captcha-resource:context-not-empty" });
    expect(capture).not.toHaveBeenCalled(); expect(f.fixture.goto).not.toHaveBeenCalled(); expect(f.fixture.release).toHaveBeenCalledOnce(); noBusiness(f);
  });

  it.each(["captcha-resource:timeout", "captcha-resource:not-observed", "captcha-resource:artifact-failed"])("never falls through after %s", async (diagnosticRef) => {
    const f = setup(); vi.spyOn(resourceDiagnostic, "captureCaptchaResourceDiagnostic").mockResolvedValue(diagnosticRef);
    await expect(f.runtime.exploreGoal(loadedClaim(), "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef });
    noBusiness(f);
  });

  it("bounds a stalled capture to ten seconds and aborts its signal", async () => {
    vi.useFakeTimers(); const f = setup(); let signal!: AbortSignal;
    vi.spyOn(resourceDiagnostic, "captureCaptchaResourceDiagnostic").mockImplementation(async (_page, _scope, _navigate, abortSignal) => { signal = abortSignal; return new Promise(() => undefined); });
    const result = f.runtime.diagnoseResource(loadedClaim(), "worker-1");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "captcha-resource:timeout" });
    expect(signal.aborted).toBe(true); noBusiness(f);
  });
});

describe("VNext goal-directed account-route exploration", () => {
  it("accepts only an exact current claim-bound advanced CAPTCHA authority", () => {
    const loaded = claim();
    const authority = advancedCaptchaAuthority(loaded, "worker-1");
    expect(hasCurrentAdvancedCaptchaAuthority(loaded, "worker-1", authority)).toBe(true);
    expect(hasCurrentAdvancedCaptchaAuthority(loaded, "worker-other", authority)).toBe(false);
    expect(hasCurrentAdvancedCaptchaAuthority(loaded, "worker-1", { ...authority, workRef: "work_other" })).toBe(false);
    expect(hasCurrentAdvancedCaptchaAuthority(loaded, "worker-1", { ...authority, expiresAt: new Date(Date.now() - 1).toISOString() })).toBe(false);
    expect(hasCurrentAdvancedCaptchaAuthority({ ...loaded, claim: { ...loaded.claim, allowedEffects: "READONLY" } }, "worker-1", authority)).toBe(false);
  });

  it.each([408, 425, 429, 500, 503, 599])("keeps upstream HTTP %s recoverable before business execution", async (status) => {
    const page = { evaluate: vi.fn(async () => ({ cloudflareDiagnostic: false })) };
    const inspectCaptcha = vi.fn(async () => ({ status: "CONTRACT_INVALID" as const, reason: "NO_CHALLENGE" as const, blocking: false }));

    await expect(classifyFulfillmentNavigationInterruption(page as never, { status: () => status }, inspectCaptcha)).resolves.toBe(`upstream_http_${status}`);
  });

  it("lets only a canonically supported challenge continue into the CAPTCHA capability", async () => {
    const page = { evaluate: vi.fn(async () => ({ cloudflareDiagnostic: true })) };
    const inspectCaptcha = vi.fn(async () => ({ status: "SUPPORTED" as const, reason: "EXACT_CHALLENGE" as const, blocking: true, kind: "turnstile" as const }));

    await expect(classifyFulfillmentNavigationInterruption(page as never, { status: () => 503 }, inspectCaptcha)).resolves.toBeNull();
  });

  it("reaches the exact login surface before solving an unrelated registration CAPTCHA", async () => {
    const registration = {
      ...registrationPage(),
      captchaPresent: true,
      links: [link("/sign-in", "Log in"), link("/sign-in", "Sign in")],
    };
    const fixture = browserFixture({ "/register": registration, "/sign-in": loginPage() });
    const repository = repositoryFixture();
    const captcha = { executeCurrent: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      captcha as never,
    );
    const loaded = {
      ...cleanLoginClaim(),
      execution: { ...cleanLoginClaim().execution, entryPath: "/register" },
    };
    const lease = await fixture.pool.acquireContext();
    const page = await lease.context.newPage();
    await (runtime as any).goto(page, "https://site.test/register", loaded);
    const initial = await (runtime as any).observe(page, loaded, 2, "LOGGING_IN", {
      mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING",
    });

    const result = await (runtime as any).exploreSafeNavigation(page, loaded, "worker-1", initial, {
      contextGeneration: 2,
      stage: "LOGGING_IN",
      session: { mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING" },
      target: (state: StructuredPageState) => state.page.kind === "LOGIN",
    });

    expect(result).toMatchObject({ kind: "FOUND", state: { page: { kind: "LOGIN" } } });
    expect(fixture.visited).toEqual(["/register", "/sign-in"]);
    expect(captcha.executeCurrent).not.toHaveBeenCalled();
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.recordSemanticTransition).toHaveBeenCalledOnce();
  });

  // Directed CLEAN_LOGIN navigation (served 404455a472bc, K7 / GAP-1): after a magic-link verification a STAGED
  // registration-first candidate enters CLEAN_LOGIN at the site root, whose only routes are "Register" and "Log in".
  // GOAL planning cannot choose between them without the model; one current same-origin LOGIN navigation is followed
  // instead, only in the CLEAN_LOGIN lifecycle the API marked eligible (and never on a login-proof, account-proof, or
  // login-email-confirmation run). Everything else keeps main's GOAL request unchanged.
  describe("directed CLEAN_LOGIN navigation", () => {
    afterEach(() => { vi.useRealTimers(); });

    const eligible = (overrides: Record<string, unknown> = {}) => {
      const base = cleanLoginClaim();
      return {
        ...base,
        execution: { ...base.execution, entryPath: "/", executorKind: "SEMANTIC_BROWSER", accountRouteKind: "EXISTING_CREDENTIAL", directedLoginEligible: true },
        ...overrides,
      } as ReturnType<typeof cleanLoginClaim>;
    };
    const credentialBound = { mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING" } as const;
    const goalStop = { state: "STOPPED", disposition: "POLICY", next: "NEW_INTENT", diagnosticRef: "ai-provider-disabled" };
    const offOriginLink = (href: string, label: string) => ({ href, label });
    const fakeCredentialResolver = () => vi.fn(async () => ({
      loginIdentifier: "user@example.test", password: "runtime-only-secret", email: "user@example.test",
    }));

    async function explore(
      pages: Record<string, unknown>,
      loaded: any = eligible(),
      options: {
        stage?: StructuredPageState["stage"];
        session?: Record<string, unknown>;
        start?: string;
        target?: (state: StructuredPageState) => boolean;
        afterStart?: (page: any, fixture: ReturnType<typeof browserFixture>) => void;
      } = {},
    ) {
      const fixture = browserFixture(pages);
      const repository = repositoryFixture();
      repository.plan.mockImplementation(async () => goalStop as never);
      const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
      const lease = await fixture.pool.acquireContext();
      const browserPage = await lease.context.newPage();
      await (runtime as any).goto(browserPage, `https://site.test${options.start ?? "/"}`, loaded);
      options.afterStart?.(browserPage, fixture);
      const stage = options.stage ?? "LOGGING_IN";
      const session = options.session ?? credentialBound;
      const initial = await (runtime as any).observe(browserPage, loaded, 2, stage, session);
      const run = () => (runtime as any).exploreSafeNavigation(browserPage, loaded, "worker-1", initial, {
        contextGeneration: 2,
        stage,
        session,
        target: options.target ?? ((state: StructuredPageState) => state.page.kind === "LOGIN"),
      });
      return { run, fixture, repository };
    }
    const goalRequests = (repository: ReturnType<typeof repositoryFixture>) => repository.plan.mock.calls.filter((call: any[]) => call[1]?.planType === "GOAL").length;

    it("follows the one LOGIN route on a root offering login and registration, without a GOAL plan", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() });
      await expect(run()).resolves.toMatchObject({ kind: "FOUND", state: { page: { kind: "LOGIN" } } });
      expect(fixture.visited).toEqual(["/", "/login"]);
      expect(repository.preparePlan).not.toHaveBeenCalled();
      expect(repository.plan).not.toHaveBeenCalled();
      expect(repository.recordSemanticTransition).toHaveBeenCalledOnce();
    });

    it("follows a unique LOGIN route, several links to the same path counting as one", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/login", "Log in"), link("/login", "Sign in")]), "/login": loginPage() });
      await expect(run()).resolves.toMatchObject({ kind: "FOUND" });
      expect(fixture.visited).toEqual(["/", "/login"]);
      expect(repository.plan).not.toHaveBeenCalled();
    });

    it("keeps the GOAL request for two different LOGIN routes", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/login", "Log in"), link("/sign-in", "Sign in")]), "/login": loginPage() });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED", stop: { diagnosticRef: "ai-provider-disabled" } });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("keeps the GOAL request when there is no LOGIN route, and never prefers registration", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/about", "About")]) });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED", stop: { diagnosticRef: "ai-provider-disabled" } });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("keeps the GOAL request when the only login link is off-origin (it is never a current action)", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), offOriginLink("https://accounts.other.test/login", "Log in")]) });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED" });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("refuses a same-origin LOGIN route that lands off-origin, through the existing navigation guard", async () => {
      const { run, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]) }, eligible(), {
        afterStart: (browserPage, fixture) => {
          fixture.goto.mockImplementationOnce(async () => {
            browserPage.url = () => "https://accounts.other.test/login";
            return { status: () => 200, request: () => ({ url: () => "https://accounts.other.test/login", redirectedFrom: () => null }) };
          });
        },
      });
      await expect(run()).rejects.toThrow(/FULFILLMENT_NAVIGATION_REDIRECT_INVALID/u);
      expect(repository.plan).not.toHaveBeenCalled();
    });

    it.each([
      ["an OBSERVE_CURRENT_STATE claim", () => ({ loaded: eligible({ claim: { ...cleanLoginClaim().claim, kind: "OBSERVE_CURRENT_STATE" } }), stage: "LOGGING_IN" as const })],
      ["a CLEAN_LOGIN claim outside LOGGING_IN", () => ({ loaded: eligible(), stage: "OBSERVING" as const })],
      ["a claim the API did not mark eligible", () => ({ loaded: { ...cleanLoginClaim(), execution: { ...cleanLoginClaim().execution, entryPath: "/" } }, stage: "LOGGING_IN" as const })],
      ["a pending reconciliation", () => ({ loaded: eligible({ current: { pendingReconciliation: "LOGIN_SUBMIT" } }), stage: "LOGGING_IN" as const })],
      ["a credential that is not the bound one", () => ({ loaded: (() => { const base = eligible(); return { ...base, execution: { ...base.execution, existingCredentialRef: "credential-other" } }; })(), stage: "LOGGING_IN" as const })],
    ])("keeps the GOAL request for %s", async (_name, setup) => {
      const { loaded, stage } = setup();
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() }, loaded, { stage });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED" });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("keeps the GOAL request outside a credential-bound session", async () => {
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() }, eligible(), {
        session: { mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN" },
      });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED" });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("follows the LOGIN route for a fresh registration credential too, the case after a magic-link verification", async () => {
      const base = eligible();
      const loaded = {
        ...base,
        execution: {
          ...base.execution,
          accountRouteKind: "FRESH_REGISTRATION" as const,
          credential: { ...base.execution.credential, kind: "REGISTRATION_PROVISIONING" },
        },
      };
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() }, loaded, {
        session: { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING" },
      });
      await expect(run()).resolves.toMatchObject({ kind: "FOUND" });
      expect(fixture.visited).toEqual(["/", "/login"]);
      expect(repository.plan).not.toHaveBeenCalled();

      // Contractless UNKNOWN fresh-registration CLEAN_LOGIN (accountRouteKind: null) also stays eligible.
      const clear = { blockers: [], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      const contractlessFresh = { ...loaded, execution: { ...loaded.execution, accountRouteKind: null } };
      expect(directedLoginStep(contractlessFresh as never, { stage: "LOGGING_IN", session: { mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING" } }, clear, ["/login"])).toBe(true);
    });

    it("does not follow a login page's own LOGIN-class links (forgot password), keeping the GOAL request", async () => {
      const { run, fixture, repository } = await explore({ "/login": page([link("/login/forgot-password", "Forgot password?")]) }, eligible(), { start: "/login" });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED" });
      expect(fixture.visited).toEqual(["/login"]);
      expect(goalRequests(repository)).toBe(1);
    });

    it("keeps today's blocker stop for a non-CAPTCHA blocker beside one LOGIN route", async () => {
      const blocked = { ...page([link("/login", "Log in")]), forms: [{ method: "post", action: "/newsletter", controls: [
        { tag: "input", type: "text", role: "", autocomplete: "", name: "mystery", label: "Mystery", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
      ] }] };
      const { run, fixture, repository } = await explore({ "/": blocked, "/login": loginPage() });
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED", stop: { diagnosticRef: expect.stringMatching(/^exploration_blocked:/u) } });
      expect(fixture.visited).toEqual(["/"]);
      expect(repository.plan).not.toHaveBeenCalled();
    });

    it("never takes the directed step twice: a LOGIN route that leads back is not followed again", async () => {
      // /login is not a login page here and links back to /. The GOAL plan navigates back. On / the "Log in" action is
      // attempted from this state, but "Sign in" (another action to the same path) is not: only the traversed-edge guard
      // stops a second directed visit, and the second GOAL request (stopped) decides.
      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in"), link("/login", "Sign in")]), "/login": page([link("/", "Home")]) });
      repository.plan.mockImplementationOnce(async (_workRef: string, input: any) => ({ plan: navigationPlan(input.pageState) }) as never);
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED" });
      expect(fixture.visited).toEqual(["/", "/login", "/"]);
      expect(goalRequests(repository)).toBe(2);
      // The return to / is a REENTRY of the directed step's source state, which the step recorded as attempted.
      expect(repository.recordSemanticTransition.mock.calls.map((call: any[]) => call[1].outcome)).toEqual(["PROGRESS", "REENTRY"]);
    });

    it.each([
      ["two LOGIN routes", { "/": page([link("/login", "Log in"), link("/sign-in", "Sign in")]), "/login": loginPage(), "/sign-in": loginPage() }, () => eligible()],
      ["no LOGIN route", { "/": page([link("/register", "Register"), link("/about", "About")]), "/register": registrationPage(), "/about": page([]) }, () => eligible()],
      ["a pending reconciliation", { "/": page([link("/register", "Register"), link("/login", "Log in")]), "/register": registrationPage(), "/login": loginPage() }, () => eligible({ current: { pendingReconciliation: "LOGIN_SUBMIT" } })],
    ])("hands %s to the unchanged GOAL request, whose plan is executed as before (the AI-enabled fallback)", async (_name, pages, loadedFor) => {
      const { run, fixture, repository } = await explore(pages as Record<string, unknown>, loadedFor());
      repository.plan.mockImplementation(async (_workRef: string, input: any) => ({ plan: navigationPlan(input.pageState, "GOAL", true) }) as never);
      await run();
      const [, request] = repository.plan.mock.calls[0] as any[];
      expect(request.planType).toBe("GOAL");
      // The request is the one made before this change: every current route offered, nothing marked as failed.
      const offered = (request.pageState as StructuredPageState).actions.filter((action) => action.tool === "NAVIGATE").map((action) => action.navigation!.path).sort();
      const initial = (pages as any)["/"].links.map((item: { href: string }) => new URL(item.href).pathname).sort();
      expect(offered).toEqual(initial);
      expect((request.pageState as StructuredPageState).progress.failedTransitionIds).toEqual([]);
      const planned = (request.pageState as StructuredPageState).actions.find((action) => action.tool === "NAVIGATE")!.navigation!.path;
      expect(fixture.visited.slice(0, 2)).toEqual(["/", planned]);   // the GOAL plan's route was executed
    });

    it("excludes a page with a login surface, a LOGIN_SUBMIT action, or a password or identifier field", () => {
      const clear = { blockers: [], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      const step = (state: StructuredPageState) => directedLoginStep(eligible() as never, { stage: "LOGGING_IN", session: credentialBound }, state, ["/login"]);
      expect(step(clear)).toBe(true);
      expect(step({ ...clear, surfaces: [{ role: "LOGIN" }] } as unknown as StructuredPageState)).toBe(false);
      expect(step({ ...clear, actions: [{ tool: "CLICK", derivedIntent: "LOGIN_SUBMIT" }] } as unknown as StructuredPageState)).toBe(false);
      expect(step({ ...clear, actions: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD" }] } as unknown as StructuredPageState)).toBe(false);
      expect(step({ ...clear, actions: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER" }] } as unknown as StructuredPageState)).toBe(false);
    });

    it("leaves CAPTCHA states to the existing CAPTCHA path", () => {
      const state = { blockers: [{ code: "CAPTCHA" }], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      expect(directedLoginStep(eligible() as never, { stage: "LOGGING_IN", session: credentialBound }, state, ["/login"])).toBe(false);
      const clear = { ...state, blockers: [] } as unknown as StructuredPageState;
      expect(directedLoginStep(eligible() as never, { stage: "LOGGING_IN", session: credentialBound }, clear, ["/login"])).toBe(true);
      expect(directedLoginStep(eligible() as never, { stage: "LOGGING_IN", session: credentialBound }, clear, ["/login", "/sign-in"])).toBe(false);
      expect(directedLoginStep(eligible() as never, { stage: "LOGGING_IN", session: credentialBound }, clear, ["/"])).toBe(false);
    });

    it("never takes a directed step outside LOGGING_IN, so a REGISTERING exploration's REGISTER path is never followed", () => {
      const clear = { blockers: [], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      for (const stage of ["REGISTERING", "OBSERVING", "PLACING"] as const) {
        expect(directedLoginStep(eligible() as never, { stage, session: credentialBound }, clear, ["/register"])).toBe(false);
      }
    });

    // K7 pin (i): login-proof and account-proof route runs never enter the directed branch, keeping main's GOAL path
    // byte-identical even when one same-origin LOGIN link is present at the root.
    it("never takes a directed step on a login-proof or account-proof claim, keeping main's exact GOAL request", async () => {
      const clear = { blockers: [], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      for (const accountProof of [
        { schema: "account-login-proof/v1", authorityRef: "auth-1", expiresAt: "2026-11-12T12:05:00.000Z" },
        { schema: "account-identity-discovery/v1", authorityRef: "auth-2", entrypointPath: "/login", expiresAt: "2026-11-12T12:05:00.000Z" },
      ]) {
        const forgedEligible = { ...eligible(), execution: { ...eligible().execution, accountProof } };
        expect(directedLoginStep(forgedEligible as never, { stage: "LOGGING_IN", session: credentialBound }, clear, ["/login"])).toBe(false);
      }

      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
      const fixedExpiry = "2026-11-12T12:01:00.000Z";
      const pages = { "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() };
      const mainBaseline = {
        ...cleanLoginClaim(),
        claim: { ...cleanLoginClaim().claim, claimExpiresAt: fixedExpiry },
        execution: { ...cleanLoginClaim().execution, entryPath: "/", executorKind: "SEMANTIC_BROWSER", accountRouteKind: "EXISTING_CREDENTIAL" as const },
      };
      const proofClaim = {
        ...mainBaseline,
        execution: {
          ...mainBaseline.execution,
          directedLoginEligible: false,
          accountProof: { schema: "account-identity-discovery/v1", authorityRef: "auth-2", entrypointPath: "/login", expiresAt: fixedExpiry },
        },
      };
      const baseline = await explore(pages, mainBaseline);
      const baselineOutcome = await baseline.run();
      vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
      const proof = await explore(pages, proofClaim);
      const proofOutcome = await proof.run();

      expect(proofOutcome).toEqual(baselineOutcome);
      expect(proof.fixture.visited).toEqual(["/"]);
      expect(proof.fixture.visited).toEqual(baseline.fixture.visited);
      expect(proof.repository.preparePlan.mock.calls).toEqual(baseline.repository.preparePlan.mock.calls);
      expect(proof.repository.plan.mock.calls).toEqual(baseline.repository.plan.mock.calls);
      expect(proof.repository.recordSemanticTransition).not.toHaveBeenCalled();
      expect(proof.repository.admit).not.toHaveBeenCalled();
    });

    // K7 pin (ii): 0 LOGIN links and >=2 distinct LOGIN links produce byte-identical GOAL planning requests, transitions
    // and outcomes to main's pre-K7 CLEAN_LOGIN exploration.
    it.each([
      ["0 LOGIN links", { "/": page([link("/register", "Register"), link("/about", "About")]), "/register": registrationPage(), "/about": page([]) }],
      ["2 distinct LOGIN links", { "/": page([link("/login", "Log in"), link("/sign-in", "Sign in")]), "/login": loginPage(), "/sign-in": loginPage() }],
    ])("produces a byte-identical GOAL planning request and outcome to main for %s", async (_label, pages) => {
      vi.useFakeTimers();
      const fixedExpiry = "2026-11-12T12:01:00.000Z";
      const mainClaim = {
        ...cleanLoginClaim(),
        claim: { ...cleanLoginClaim().claim, claimExpiresAt: fixedExpiry },
        execution: { ...cleanLoginClaim().execution, entryPath: "/", executorKind: "SEMANTIC_BROWSER", accountRouteKind: "EXISTING_CREDENTIAL" as const },
      };
      const k7Claim = { ...mainClaim, execution: { ...mainClaim.execution, directedLoginEligible: true } };

      for (const mode of ["stop", "navigate"] as const) {
        vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
        const baseline = await explore(pages as Record<string, unknown>, mainClaim);
        if (mode === "navigate") {
          baseline.repository.plan.mockImplementation(async (_workRef: string, input: any) => ({ plan: navigationPlan(input.pageState, "GOAL", true) }) as never);
        }
        const baselineResult = await baseline.run();

        vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
        const k7 = await explore(pages as Record<string, unknown>, k7Claim);
        if (mode === "navigate") {
          k7.repository.plan.mockImplementation(async (_workRef: string, input: any) => ({ plan: navigationPlan(input.pageState, "GOAL", true) }) as never);
        }
        const k7Result = await k7.run();

        expect(k7Result).toEqual(baselineResult);
        expect(k7.fixture.visited).toEqual(baseline.fixture.visited);
        expect(k7.repository.preparePlan.mock.calls).toEqual(baseline.repository.preparePlan.mock.calls);
        expect(k7.repository.plan.mock.calls).toEqual(baseline.repository.plan.mock.calls);
        expect(k7.repository.recordSemanticTransition.mock.calls).toEqual(baseline.repository.recordSemanticTransition.mock.calls);
        expect(k7.repository.admit).not.toHaveBeenCalled();
      }
    });

    // K7 pin (iii): already on a login surface at a non-/login path -> exploreSafeNavigation takes no directed step.
    it("does not take a directed step in exploreSafeNavigation when already on a login surface at a non-login path", async () => {
      const partialLoginSurfaceAtWelcome = {
        ...page([link("/login", "Full login")]),
        forms: [{
          method: "post",
          action: "/welcome-auth",
          controls: [
            { tag: "input", type: "password", role: "", autocomplete: "current-password", name: "password", label: "Password", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
            { tag: "button", type: "submit", role: "button", autocomplete: "", name: "submit", label: "Log in", required: false, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
          ],
        }],
      };
      const { run, fixture, repository } = await explore(
        { "/welcome": partialLoginSurfaceAtWelcome, "/login": loginPage() },
        eligible(),
        { start: "/welcome", target: (state) => state.site.location.path === "/login" },
      );
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED", stop: { diagnosticRef: "ai-provider-disabled" } });
      expect(fixture.visited).toEqual(["/welcome"]);
      expect(goalRequests(repository)).toBe(1);
      expect(repository.recordSemanticTransition).not.toHaveBeenCalled();
      expect(repository.admit).not.toHaveBeenCalled();
    });

    // K7 pin (iv): AI_PROVIDER_ENABLED=false + unique same-origin LOGIN link -> proceeds deterministically through
    // withPage, canonical-origin preflight, page-route guard, and final-URL canonical-origin check without any model/GOAL call and with zero mutation during exploration.
    it("proceeds deterministically through withPage, preflight and page-route guard without any model call when AI_PROVIDER_ENABLED=false and one same-origin LOGIN link is present", async () => {
      const pages = { "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() };
      const fixture = browserFixture(pages);
      const repository = repositoryFixture();
      const modelCall = vi.fn();
      repository.plan.mockImplementation(async (_workRef: string, input: any) => {
        if (input.planType === "GOAL") {
          modelCall();
          return goalStop as never;
        }
        return { state: "STOPPED", disposition: "UNSUPPORTED", next: "OPERATOR", diagnosticRef: "reached-login-stage" } as never;
      });
      const runtime = new FulfillmentLiveBrowserRuntime(
        fixture.pool as never,
        repository as never,
        fixture.preflight as never,
        fakeCredentialResolver() as never,
      );

      const outcome = await runtime.execute(eligible(), "worker-1");
      expect(outcome).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "OPERATOR",
        diagnosticRef: "reached-login-stage",
        pageState: { stage: "LOGGING_IN", page: { kind: "LOGIN" }, site: { location: { path: "/login" } } },
      });
      expect(fixture.page.route).toHaveBeenCalledWith("**/*", expect.any(Function));
      expect((fixture.preflight.assertAllowed.mock.calls as unknown[][]).map((call) => call[0])).toEqual([
        "https://site.test/",
        "https://site.test/login",
      ]);
      expect(fixture.visited).toEqual(["/", "/login"]);
      expect(modelCall).not.toHaveBeenCalled();
      expect(goalRequests(repository)).toBe(0);
      expect(repository.plan.mock.calls.map((call: any[]) => call[1].planType)).toEqual(["LOGIN"]);
      expect(repository.recordSemanticTransition).toHaveBeenCalledOnce();
      expect(repository.admit).not.toHaveBeenCalled();

      // Page-route guard inside withPage (with gotoDirect's final-URL canonical-origin check) aborts an off-origin navigation on the directed hop before any plan or mutation.
      const guardedFixture = browserFixture(pages, undefined, "https://accounts.other.test/login");
      const guardedRepo = repositoryFixture();
      const guardedRuntime = new FulfillmentLiveBrowserRuntime(
        guardedFixture.pool as never,
        guardedRepo as never,
        guardedFixture.preflight as never,
        fakeCredentialResolver() as never,
      );
      await expect(guardedRuntime.execute(eligible(), "worker-1")).resolves.toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "POLICY",
        diagnosticRef: "browser:fulfillment_navigation_redirect_invalid",
      });
      expect(guardedRepo.plan).not.toHaveBeenCalled();
      expect(guardedRepo.admit).not.toHaveBeenCalled();
    });

    // K7 pin (v): AI_PROVIDER_ENABLED=false + no unique LOGIN link (0 links or >=2 distinct links) -> ends cleanly in
    // Q16's POLICY / NEW_INTENT stop (ai-provider-disabled) with zero mutations.
    it.each([
      ["0 LOGIN links", { "/": page([link("/register", "Register"), link("/about", "About")]) }],
      ["2 distinct LOGIN links", { "/": page([link("/login", "Log in"), link("/sign-in", "Sign in")]), "/login": loginPage(), "/sign-in": loginPage() }],
    ])("ends execute(CLEAN_LOGIN) in Q16 clean POLICY stop ai-provider-disabled when AI_PROVIDER_ENABLED=false with %s", async (_label, pages) => {
      const fixture = browserFixture(pages as Record<string, unknown>);
      const repository = repositoryFixture();
      repository.plan.mockImplementation(async () => goalStop as never);
      const runtime = new FulfillmentLiveBrowserRuntime(
        fixture.pool as never,
        repository as never,
        fixture.preflight as never,
        fakeCredentialResolver() as never,
      );

      const outcome = await runtime.execute(eligible(), "worker-1");
      expect(outcome).toEqual({
        kind: "WORK_STOPPED",
        disposition: "POLICY",
        next: "NEW_INTENT",
        diagnosticRef: "ai-provider-disabled",
        pageState: expect.objectContaining({
          stage: "LOGGING_IN",
          site: expect.objectContaining({ location: expect.objectContaining({ path: "/" }) }),
        }),
      });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
      expect(repository.plan.mock.calls.map((call: any[]) => call[1].planType)).toEqual(["GOAL"]);
      expect(repository.recordSemanticTransition).not.toHaveBeenCalled();
      expect(repository.admit).not.toHaveBeenCalled();
    });

    // K7-F1: loginEmailConfirmation CLEAN_LOGIN claims keep directedLoginEligible: false and produce main's exact GOAL request.
    it("never takes a directed step on a loginEmailConfirmation CLEAN_LOGIN claim, keeping main's exact GOAL request", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
      const fixedExpiry = "2026-11-12T12:01:00.000Z";
      const pages = { "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() };
      const mainBaseline = {
        ...cleanLoginClaim(),
        claim: { ...cleanLoginClaim().claim, claimExpiresAt: fixedExpiry },
        execution: { ...cleanLoginClaim().execution, entryPath: "/", executorKind: "SEMANTIC_BROWSER", accountRouteKind: "EXISTING_CREDENTIAL" as const },
      };
      const confirmationClaim = {
        ...mainBaseline,
        execution: {
          ...mainBaseline.execution,
          directedLoginEligible: false,
          loginEmailConfirmation: {
            schema: "veriflow-login-email-confirmation-capability/v1",
            credentialRef: "credential-1",
            siteHost: "site.test",
            mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
            maxConfirmationSubmits: 1,
            expiresAt: fixedExpiry,
          },
        },
      };
      const baseline = await explore(pages, mainBaseline);
      const baselineOutcome = await baseline.run();
      vi.setSystemTime(new Date("2026-11-12T12:00:00.000Z"));
      const confirmation = await explore(pages, confirmationClaim);
      const confirmationOutcome = await confirmation.run();

      expect(confirmationOutcome).toEqual(baselineOutcome);
      expect(confirmation.fixture.visited).toEqual(["/"]);
      expect(confirmation.fixture.visited).toEqual(baseline.fixture.visited);
      expect(confirmation.repository.preparePlan.mock.calls).toEqual(baseline.repository.preparePlan.mock.calls);
      expect(confirmation.repository.plan.mock.calls).toEqual(baseline.repository.plan.mock.calls);
      expect(confirmation.repository.recordSemanticTransition).not.toHaveBeenCalled();
      expect(confirmation.repository.admit).not.toHaveBeenCalled();
    });

    // K7-F3: worker defense-in-depth refuses directedLoginStep and falls through to main's GOAL request even if
    // directedLoginEligible: true is forged on any excluded claim shape.
    it.each([
      ["accountProof (login-proof)", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountProof: { schema: "account-login-proof/v1", authorityRef: "auth-1", expiresAt: "2026-11-12T12:05:00.000Z" } } };
      }],
      ["accountProof (identity-discovery)", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountProof: { schema: "account-identity-discovery/v1", authorityRef: "auth-2", entrypointPath: "/login", expiresAt: "2026-11-12T12:05:00.000Z" } } };
      }],
      ["loginEmailConfirmation", () => {
        const base = eligible();
        return {
          ...base,
          execution: {
            ...base.execution,
            loginEmailConfirmation: {
              schema: "veriflow-login-email-confirmation-capability/v1",
              credentialRef: "credential-1",
              siteHost: "site.test",
              mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
              maxConfirmationSubmits: 1,
              expiresAt: "2026-11-12T12:05:00.000Z",
            },
          },
        };
      }],
      ["loginProofRoute marker", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, loginProofRoute: true } };
      }],
      ["KNOWN route on claim", () => ({ ...eligible(), route: "KNOWN" })],
      ["KNOWN replayContract on execution", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, replayContract: { routes: {} } } };
      }],
      ["non-STAGED candidateReplayContract", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, candidateReplayContract: { planningMode: "FULL" } } };
      }],
      ["READONLY allowedEffects", () => {
        const base = eligible();
        return { ...base, claim: { ...base.claim, allowedEffects: "READONLY" } };
      }],
      ["TYPED_API executorKind", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, executorKind: "TYPED_API" } };
      }],
      ["typedApiContract present", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, typedApiContract: { schema: "vnext-typed-api-contract/v1" } } };
      }],
      ["ACCOUNTLESS accountRouteKind", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountRouteKind: "ACCOUNTLESS" as const } };
      }],
      ["mismatched FRESH_REGISTRATION accountRouteKind on EXISTING_ACCOUNT", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountRouteKind: "FRESH_REGISTRATION" as const } };
      }],
      ["mismatched EXISTING_CREDENTIAL accountRouteKind on REGISTRATION_PROVISIONING", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountRouteKind: "EXISTING_CREDENTIAL" as const, credential: { ...base.execution.credential, kind: "REGISTRATION_PROVISIONING" } } };
      }],
      ["SESSIONLESS_MAGIC_LINK accountActivation", () => {
        const base = eligible();
        return { ...base, execution: { ...base.execution, accountActivation: "SESSIONLESS_MAGIC_LINK" as const } };
      }],
    ])("refuses forged directedLoginEligible: true for %s and falls through to GOAL planning", async (_label, buildForged) => {
      const clear = { blockers: [], site: { location: { path: "/", pathClass: "ROOT" } }, surfaces: [], actions: [] } as unknown as StructuredPageState;
      const forged = buildForged();
      expect((forged.execution as { directedLoginEligible?: boolean }).directedLoginEligible).toBe(true);
      expect(directedLoginStep(forged as never, { stage: "LOGGING_IN", session: credentialBound }, clear, ["/login"])).toBe(false);

      const { run, fixture, repository } = await explore({ "/": page([link("/register", "Register"), link("/login", "Log in")]), "/login": loginPage() }, forged);
      await expect(run()).resolves.toMatchObject({ kind: "STOPPED", stop: { diagnosticRef: "ai-provider-disabled" } });
      expect(fixture.visited).toEqual(["/"]);
      expect(goalRequests(repository)).toBe(1);
      expect(repository.recordSemanticTransition).not.toHaveBeenCalled();
      expect(repository.admit).not.toHaveBeenCalled();
    });
  });

  it("stops a trusted CDN diagnostic at the shared navigation boundary instead of persisting UNSUPPORTED", async () => {
    const preflight = { assertAllowed: vi.fn(async () => undefined) };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repositoryFixture() as never, preflight as never);
    const page = {
      url: vi.fn(() => "https://site.test/register"),
      goto: vi.fn(async () => ({ status: () => 403 })),
      evaluate: vi.fn()
        .mockResolvedValueOnce({ cloudflareDiagnostic: true })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          tokenWidget: false,
          tokenWidgetVisible: false,
          providerIframe: false,
          providerIframeVisible: false,
          responseField: false,
          genericSitekey: false,
          genericSitekeyVisible: false,
          visibleGeneric: false,
        }),
    };

    await expect((runtime as any).goto(page, "https://site.test/register", claim())).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "BROWSER_NAVIGATION_TRANSIENT:cdn_diagnostic_page",
    });
    expect(preflight.assertAllowed).toHaveBeenCalledOnce();
  });

  it("retries transient public verification through the anonymous verifier", async () => {
    const runtime = new FulfillmentLiveBrowserRuntime(browserFixture({}).pool as never, repositoryFixture() as never);
    const verified = { kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: "https://site.test/u/member", evidenceId: "evidence-1" };
    const verifier = vi.spyOn(runtime as any, "verifyPublic").mockResolvedValue(verified);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "RECONCILE" },
      current: { pendingReconciliation: "PUBLIC_VERIFICATION", candidatePublicUrl: "https://site.test/u/member" },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toEqual(verified);
    expect(verifier).toHaveBeenCalledWith(loaded, "worker-1");
  });

  it("does not settle a transient read-only reconciliation as an absent mutation effect", async () => {
    const runtime = new FulfillmentLiveBrowserRuntime(browserFixture({}).pool as never, repositoryFixture() as never);
    vi.spyOn(runtime as any, "verifyPublic").mockResolvedValue({ kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-runtime:timeout" });
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "RECONCILE" },
      current: { pendingReconciliation: "PUBLIC_VERIFICATION", candidatePublicUrl: "https://site.test/u/member" },
    };

    await expect(runtime.execute(loaded, "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "public-runtime:timeout",
    });
  });

  it("does not treat a returned registration form as proof that a submitted registration had no effect", async () => {
    const registration = await extractWorkerStructuredPageState({
      url: () => "https://site.test/signup",
      evaluate: async () => registrationPage(),
    } as never, {
      schemaVersion: "browser-execution-command/v1", executionRef: "registration-reconciliation", operation: "OBSERVE_SAME_ORIGIN",
      siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
      requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 3,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
      target: { canonicalOrigin: "https://site.test", path: "/signup" },
    }, "2026-08-25T00:00:01.000Z");
    const authStates = {
      load: vi.fn(async () => ({ credentialRef: "credential-1", contextGeneration: 3, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repositoryFixture() as never, undefined, undefined, authStates as never);
    const page = {
      url: vi.fn(() => "https://site.test/signup"),
      context: vi.fn(() => ({ cookies: vi.fn(async () => []) })),
      evaluate: vi.fn()
        .mockResolvedValueOnce({ registrationForm: "visible-registration-form", successMessages: [], accountNavigation: [] })
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false),
    };
    vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, {})) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(registration);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "RECONCILE" },
      current: { pendingReconciliation: "REGISTRATION_SUBMIT", latestPageState: registration, mailboxLeaseRef: "mailbox-1" },
      execution: {
        ...claim().execution,
        entryPath: "/signup",
        authStateRef: "fulfillment_auth_registration",
        credential: { credentialId: "credential-1" },
      },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED",
      operation: "REGISTRATION_SUBMIT",
      outcome: "INDETERMINATE",
    });
  });

  it("terminalizes a deterministic public verification callback rejection with its safe code", async () => {
    const fixture = browserFixture({});
    const repository = repositoryFixture();
    repository.verify = vi.fn(async () => {
      throw new PlacementFulfillmentApiError(
        "verify-public",
        "DETERMINISTIC",
        "API_409:VNEXT_CANDIDATE_CANARY_TRACE_INVALID:candidate-recorded-route-drift:placement",
        409,
      );
    });
    const renewedDeadline = new Date(Date.now() + 120_000).toISOString();
    repository.renewPublicVerification.mockResolvedValue({ claimExpiresAt: renewedDeadline });
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never);
    const page = {
      evaluate: vi.fn()
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce({ href: "https://target.example/", anchor: "", rel: [] })
        .mockResolvedValueOnce(false),
    };
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) =>
      args[3](page, { cookies: vi.fn(async () => []) }));
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200, headers: async () => ({}) });
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "VERIFY_PUBLIC" },
      current: { candidatePublicUrl: "https://site.test/public" },
    };

    await expect((runtime as any).verifyPublic(loaded, "worker-1")).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "INDETERMINATE",
      next: "OPERATOR",
      diagnosticRef: "api_409:vnext_candidate_canary_trace_invalid:candidate-recorded-route-drift:placement",
    });
    expect(loaded.claim.claimExpiresAt).toBe(renewedDeadline);
  });

  it("keeps a missing public link recoverable after a persisted placement", async () => {
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never);
    const page = { evaluate: vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(null) };
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) =>
      args[3](page, { cookies: vi.fn(async () => []) }));
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200, headers: async () => ({}) });
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "VERIFY_PUBLIC" },
      current: { candidatePublicUrl: "https://site.test/public" },
    };

    await expect((runtime as any).verifyPublic(loaded, "worker-1")).resolves.toEqual({
      kind: "PUBLIC_VERIFICATION_TRANSIENT",
      diagnosticRef: "public-link-not-observed",
    });
    expect(repository.verify).not.toHaveBeenCalled();
  });

  it("preserves a typed API credential after anonymous public verification", async () => {
    const repository = repositoryFixture();
    repository.verify.mockResolvedValue({ kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: "https://site.test/public", evidenceId: "evidence-1" });
    const authStates = { save: vi.fn(), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, undefined, authStates as never);
    const page = { evaluate: vi.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce({ href: "https://target.example/", anchor: "", rel: [] })
      .mockResolvedValueOnce(false) };
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](page, { cookies: vi.fn(async () => []) }));
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200, headers: async () => ({}) });
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "VERIFY_PUBLIC" },
      current: { candidatePublicUrl: "https://site.test/public" },
      execution: { ...claim().execution, executorKind: "TYPED_API", authStateRef: "fulfillment_auth_typed" },
    };

    await expect((runtime as any).verifyPublic(loaded, "worker-1")).resolves.toMatchObject({ kind: "PUBLIC_VERIFICATION_COMPLETED" });
    expect(authStates.remove).not.toHaveBeenCalled();
  });

  it("reconciles accountless placement in a fresh anonymous context without loading credentials", async () => {
    const runtime = new FulfillmentLiveBrowserRuntime(browserFixture({}).pool as never, repositoryFixture() as never);
    const { hashes: _hashes, ...base } = registrationStateFixture();
    const body = {
      ...base,
      stage: "PLACING" as const,
      site: { ...base.site, location: { ...base.site.location, path: "/account/edit" } },
      session: { contextGeneration: 3, mode: "ANONYMOUS" as const, credentialPath: "NONE" as const, auth: "UNPROVEN" as const, emailVerification: "NOT_REQUIRED" as const },
    };
    const anonymous = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const withPage = vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3]({ evaluate: vi.fn(async () => true) })) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(anonymous);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "RECONCILE" },
      current: { pendingReconciliation: "PLACEMENT_WRITE", latestPageState: anonymous, accountRoute: "ACCOUNTLESS", candidatePublicUrl: "https://site.test/public" },
      execution: { ...claim().execution, accountRouteKind: "ACCOUNTLESS", placementHint: { preferredEditUrl: "https://site.test/account/edit", expectedPublicProfileUrl: "https://site.test/public" } },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({ kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE" });
    expect(withPage.mock.calls[0]?.[2]).toEqual({});
  });

  it("starts placement from the authenticated entry path unless an exact edit URL is known", () => {
    expect(placementStartUrl({
      preferredEditUrl: null,
      entryPath: "/settings/profile",
      canonicalOrigin: "https://site.test",
    })).toBe("https://site.test/settings/profile");
    expect(placementStartUrl({
      preferredEditUrl: "https://site.test/account/edit",
      entryPath: "/settings/profile",
      canonicalOrigin: "https://site.test",
    })).toBe("https://site.test/account/edit");
  });

  it("requires the frozen anchor for anchor formats and ignores it only for plain URLs", () => {
    expect(expectedPublicAnchor({ anchor: " Exact anchor ", linkFormat: "anchor_html" })).toBe("Exact anchor");
    expect(expectedPublicAnchor({ anchor: null, linkFormat: "plain_url" })).toBeNull();
    expect(() => expectedPublicAnchor({ anchor: null, linkFormat: "anchor_markdown" })).toThrow("PUBLIC_TARGET_ANCHOR_MISSING");
  });

  it("renders the immutable project text and requested link format for content fields", () => {
    expect(renderPlacementContent({
      url: "https://target.example/path",
      anchor: "Target & brand",
      description: "Approved project text",
      linkFormat: "anchor_html",
    })).toBe('Approved project text\n\n<a href="https://target.example/path">Target &amp; brand</a>');
    expect(renderPlacementContent({
      url: "https://target.example/path",
      anchor: "Target",
      description: null,
      linkFormat: "anchor_markdown",
    })).toBe("[Target](https://target.example/path)");
    expect(renderPlacementContent({
      url: "https://target.example/path",
      anchor: "Target",
      renderedContent: "Exact operator-approved body https://target.example/path",
      linkFormat: "anchor_markdown",
    })).toBe("Exact operator-approved body https://target.example/path");
  });

  it("maps semantic control indexes against the same visible DOM subset used by observation", () => {
    const resolved = { fill: vi.fn() };
    const controls = { nth: vi.fn(() => resolved) };
    const form = { locator: vi.fn(() => controls) };
    const forms = { nth: vi.fn(() => form) };
    const page = { locator: vi.fn(() => forms) };
    const state = {
      surfaces: [{ surfaceId: "surface-1" }],
      controls: [{ controlId: "control-1", surfaceId: "surface-1" }],
    } as unknown as StructuredPageState;
    const action = { controlId: "control-1", tool: "FILL" } as StructuredPageState["actions"][number];

    expect(locatorForAction(page as never, state, action)).toBe(resolved);
    expect(page.locator).toHaveBeenCalledWith("form:visible");
    expect(form.locator).toHaveBeenCalledWith(expect.stringContaining(":visible"));
  });

  it("turns an intercepted read-only click into a bounded replan signal", async () => {
    const locator = { count: vi.fn(async () => 1), click: vi.fn(async () => { throw new Error("intercepted"); }) };
    const state = {
      surfaces: [],
      controls: [{ controlId: "menu-toggle", surfaceId: null, kind: "BUTTON", accessibleName: null }],
    } as unknown as StructuredPageState;
    // The expected-URL read gets null: what the runtime used for this evaluate-less locator before the identity read.
    const page = { locator: observedControlLocators(state, () => locator, () => null) };
    const action = { controlId: "menu-toggle", tool: "CLICK", derivedIntent: "NON_MUTATING_CONTROL" } as StructuredPageState["actions"][number];

    await expect(tryReadonlyExplorationClick(page as never, state, action)).resolves.toBe(false);
    expect(locator.click).toHaveBeenCalledWith({ timeout: 5_000 });
  });

  it("classifies registration success only from usable verification or account evidence", () => {
    expect(classifyRegistrationPostSubmit({ verificationRequired: true, mailboxAvailable: true, accountCreated: false })).toBe("VERIFICATION");
    expect(classifyRegistrationPostSubmit({ verificationRequired: false, mailboxAvailable: false, accountCreated: true })).toBe("ACCOUNT");
    expect(classifyRegistrationPostSubmit({ verificationRequired: true, mailboxAvailable: false, accountCreated: true })).toBe("UNCERTAIN");
    expect(classifyRegistrationPostSubmit({ verificationRequired: false, mailboxAvailable: true, accountCreated: false })).toBe("UNCERTAIN");
    expect(classifyRegistrationPostSubmit({ verificationRequired: false, mailboxAvailable: true, accountCreated: false, silentMailboxVerificationCandidate: true })).toBe("VERIFICATION");
    expect(classifyRegistrationPostSubmit({ verificationRequired: false, mailboxAvailable: false, accountCreated: false, silentMailboxVerificationCandidate: true })).toBe("UNCERTAIN");
    expect(classifyRegistrationPostSubmit({ verificationRequired: false, mailboxAvailable: true, accountCreated: false, registrationRejected: true, silentMailboxVerificationCandidate: true })).toBe("REJECTED");
  });

  it("classifies only bounded canonical registration response signals", async () => {
    const response = (status: number, contentType: string, body: string) => ({
      status: () => status,
      headers: () => ({ "content-type": contentType, "content-length": String(body.length) }),
      text: async () => body,
    });
    await expect(classifyRegistrationMutationResponse(response(422, "application/json", "{}"))).resolves.toBe("REJECTED");
    await expect(classifyRegistrationMutationResponse(response(200, "application/json", '{"success":false,"error":"username taken"}'))).resolves.toBe("REJECTED");
    await expect(classifyRegistrationMutationResponse(response(200, "application/json", '{"success":true}'))).resolves.toBe("ACCEPTED");
    await expect(classifyRegistrationMutationResponse(response(200, "text/html", "<p>Please check your email for the activation link.</p>"))).resolves.toBe("VERIFICATION_REQUIRED");
    await expect(classifyRegistrationMutationResponse(response(200, "text/html", "<p>Blog Name is already in use</p>"))).resolves.toBe("REJECTED");
    await expect(classifyRegistrationMutationResponse(response(200, "text/html", '<label>Blog Name</label><input name="blog" required aria-invalid="true">'))).resolves.toBe("UNKNOWN");
    await expect(classifyRegistrationMutationResponse(response(200, "text/html", "required account fields"))).resolves.toBe("UNKNOWN");
  });

  it("reduces HTML registration responses to visible text before classification", () => {
    expect(visibleRegistrationResponseText('<style>.invalid{}</style><label>Blog Name</label><input required><p>Name &amp; email</p>')).toBe("Blog Name Name & email");
  });

  it("uses the identifier kind selected by the canonical login plan", () => {
    const state = {
      controls: [
        { controlId: "identity", accessibleName: "Email / Username" },
        { controlId: "username", accessibleName: "Username" },
      ],
    } as unknown as StructuredPageState;
    const credential = { email: "member@example.test", loginIdentifier: "member-name" };

    expect(loginIdentifierValue(state, { controlId: "identity", valueRef: "USERNAME" } as never, credential)).toBe("member-name");
    expect(loginIdentifierValue(state, { controlId: "username", valueRef: "USERNAME" } as never, credential)).toBe("member-name");
    expect(loginIdentifierValue(state, { controlId: "username", valueRef: "EMAIL" } as never, credential)).toBe("member@example.test");
  });

  it.each(["REGISTRATION", "LOGIN"] as const)("repairs current invalid %s fields once with keyboard semantics before admission", async (role) => {
    const state = {
      surfaces: [{ surfaceId: "registration", active: true, role }],
      controls: [
        { controlId: "username", surfaceId: "registration", kind: "INPUT", required: true, ariaState: { invalid: true }, semanticRole: "USERNAME", accessibleName: "Email / Username" },
        { controlId: "email", surfaceId: "registration", kind: "INPUT", accessibleName: null, required: true, ariaState: { invalid: true } },
        { controlId: "password", surfaceId: "registration", kind: "INPUT", accessibleName: null, required: true, ariaState: { invalid: false } },
      ],
      actions: [
        { tool: "FILL", controlId: "username", valueRef: "USERNAME" },
        { tool: "FILL", controlId: "email", valueRef: "EMAIL" },
        { tool: "FILL", controlId: "password", valueRef: "PASSWORD" },
      ],
    } as unknown as StructuredPageState;
    const locators = Array.from({ length: 3 }, () => ({
      count: vi.fn(async () => 1), fill: vi.fn(async () => undefined),
      pressSequentially: vi.fn(async () => undefined), press: vi.fn(async () => undefined),
    }));
    const page = { locator: observedControlLocators(state, (index) => locators[index]!) };

    await expect(repairInvalidCredentialPrefill(page as never, state, {
      loginIdentifier: "alvalidname", email: "member@example.test", password: "unused-secret",
    }, role)).resolves.toBe(true);

    expect(locators[0]!.fill).toHaveBeenCalledOnce();
    expect(locators[0]!.pressSequentially).toHaveBeenCalledWith(role === "LOGIN" ? "member@example.test" : "alvalidname", { delay: 10 });
    expect(locators[1]!.fill).toHaveBeenCalledOnce();
    expect(locators[1]!.pressSequentially).toHaveBeenCalledWith("member@example.test", { delay: 10 });
    expect(locators[2]!.fill).not.toHaveBeenCalled();
    expect(locators[0]!.press).toHaveBeenCalledWith("Tab");
    expect(locators[1]!.press).toHaveBeenCalledWith("Tab");
    expect(invalidCombinedLoginIdentifierRepairAvailable(state, {
      loginIdentifier: "alvalidname", email: "member@example.test", password: "unused-secret",
    })).toBe(role === "LOGIN");
  });

  it("offers no e-mail identifier repair to a Root1780 USERNAME login proof, whose binding carries no e-mail", async () => {
    const state = {
      surfaces: [{ surfaceId: "login", active: true, role: "LOGIN" }],
      controls: [
        { controlId: "username", surfaceId: "login", kind: "INPUT", required: true, ariaState: { invalid: true }, semanticRole: "USERNAME", accessibleName: "Email / Username",
          validation: [{ code: "INVALID_FORMAT", blocking: true, evidenceRef: "evidence-native-format" }] },
        { controlId: "password", surfaceId: "login", kind: "INPUT", accessibleName: null, required: true, ariaState: { invalid: false } },
      ],
      actions: [{ tool: "FILL", controlId: "username", valueRef: "USERNAME" }, { tool: "FILL", controlId: "password", valueRef: "PASSWORD" }],
    } as unknown as StructuredPageState;
    const credential = { loginIdentifier: "alvalidname", email: null, password: "unused-secret" };
    expect(invalidCombinedLoginIdentifierRepairAvailable(state, credential as never)).toBe(false);
    expect(loginIdentifierValue(state, { controlId: "username", valueRef: "USERNAME" } as never, credential as never)).toBe("alvalidname");
    const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), pressSequentially: vi.fn(async (_text: string) => undefined), press: vi.fn(async () => undefined) };
    const page = { locator: observedControlLocators(state, () => locator) };
    // The only repair available re-types the one contract-bound registration identifier; no e-mail is ever typed.
    await repairInvalidCredentialPrefill(page as never, state, credential as never, "LOGIN");
    expect(locator.pressSequentially.mock.calls.map((call) => call[0])).toEqual(["alvalidname"]);
  });

  it("uses the bound mailbox address once when native validation proves the username control requires email format", async () => {
    const state = {
      surfaces: [{ surfaceId: "registration", active: true, role: "REGISTRATION" }],
      controls: [{
        controlId: "username", surfaceId: "registration", kind: "INPUT", required: true,
        ariaState: { invalid: true }, semanticRole: "USERNAME", accessibleName: "Blog Name",
        validation: [{ code: "INVALID_FORMAT", blocking: true, evidenceRef: "evidence-native-format" }],
      }],
      actions: [{ tool: "FILL", controlId: "username", valueRef: "USERNAME" }],
    } as unknown as StructuredPageState;
    const locator = {
      count: vi.fn(async () => 1), fill: vi.fn(async () => undefined),
      pressSequentially: vi.fn(async () => undefined), press: vi.fn(async () => undefined),
    };
    const page = { locator: observedControlLocators(state, () => locator) };

    await expect(repairInvalidCredentialPrefill(page as never, state, {
      loginIdentifier: "alvalidname", email: "member@example.test", password: "unused-secret",
    }, "REGISTRATION")).resolves.toBe(true);

    expect(locator.fill).toHaveBeenCalledOnce();
    expect(locator.pressSequentially).toHaveBeenCalledWith("member@example.test", { delay: 10 });
    expect(locator.press).toHaveBeenCalledWith("Tab");
  });

  it("keeps only unsatisfied or blocking invalid credential fields blocked after the bounded repair", () => {
    const state = {
      surfaces: [{ surfaceId: "registration", active: true, role: "REGISTRATION" }],
      controls: [{
        surfaceId: "registration", required: true, completion: "EMPTY", ariaState: { invalid: true },
        validation: [{ code: "FORM_VALIDATION_UNASSIGNED", blocking: false, evidenceRef: "ev:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
      }],
    } as unknown as StructuredPageState;

    expect(requiredCredentialValidationBlocked(state, "REGISTRATION")).toBe(true);
    state.controls[0]!.completion = "SATISFIED";
    expect(requiredCredentialValidationBlocked(state, "REGISTRATION")).toBe(false);
    state.controls[0]!.validation = [{ code: "INVALID_FORMAT", blocking: true, evidenceRef: "ev:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }];
    expect(requiredCredentialValidationBlocked(state, "REGISTRATION")).toBe(true);
  });

  it("does not partially repair when every invalid control is not uniquely current", async () => {
    const state = {
      surfaces: [{ surfaceId: "registration", active: true, role: "REGISTRATION" }],
      controls: [
        { controlId: "username", surfaceId: "registration", kind: "INPUT", accessibleName: null, required: true, ariaState: { invalid: true } },
        { controlId: "email", surfaceId: "registration", kind: "INPUT", accessibleName: null, required: true, ariaState: { invalid: true } },
      ],
      actions: [
        { tool: "FILL", controlId: "username", valueRef: "USERNAME" },
        { tool: "FILL", controlId: "email", valueRef: "EMAIL" },
      ],
    } as unknown as StructuredPageState;
    const locators = [1, 0].map((count) => ({
      count: vi.fn(async () => count), fill: vi.fn(), pressSequentially: vi.fn(), press: vi.fn(),
    }));
    const page = { locator: observedControlLocators(state, (index) => locators[index]!) };

    await expect(repairInvalidCredentialPrefill(page as never, state, {
      loginIdentifier: "alvalidname", email: "member@example.test", password: "unused-secret",
    }, "REGISTRATION")).resolves.toBe(false);
    expect(locators.every((locator) => locator.fill.mock.calls.length === 0)).toBe(true);
  });

  it("reuses generic post-registration evidence without a domain-specific adapter branch", async () => {
    const page = {
      evaluate: vi.fn(async () => ({
        registrationForm: undefined,
        loginForm: undefined,
        authenticatedSignal: undefined,
        accountCreatedSignal: "registration successful",
        emailConfirmationRequired: false,
        successMessages: ["Registration successful"],
        accountNavigation: [],
      })),
      context: vi.fn(() => ({ cookies: vi.fn(async () => [{ name: "session_id" }]) })),
      url: vi.fn(() => "https://site.test/welcome"),
    };

    await expect(genericRegistrationCompletionEvidence(page as never, "https://site.test/register")).resolves.toEqual({
      accountCreated: true,
      verificationRequired: false,
      registrationRejected: false,
    });
  });

  it("keeps a visible registration form uncertain unless a strict success banner exists", async () => {
    const page = {
      evaluate: vi.fn(async () => ({
        registrationForm: "visible-registration-form",
        loginForm: undefined,
        authenticatedSignal: undefined,
        accountCreatedSignal: undefined,
        emailConfirmationRequired: false,
        successMessages: [],
        accountNavigation: ["Profile /profile"],
      })),
      context: vi.fn(() => ({ cookies: vi.fn(async () => []) })),
      url: vi.fn(() => "https://site.test/register"),
    };

    await expect(genericRegistrationCompletionEvidence(page as never, "https://site.test/register")).resolves.toEqual({
      accountCreated: false,
      verificationRequired: false,
      registrationRejected: false,
    });
  });

  it("does not treat public account navigation on the registration URL as account proof", async () => {
    const page = {
      evaluate: vi.fn(async () => ({
        registrationForm: undefined,
        loginForm: undefined,
        authenticatedSignal: undefined,
        accountCreatedSignal: undefined,
        emailConfirmationRequired: false,
        successMessages: [],
        accountNavigation: ["Profile /profile"],
      })),
      context: vi.fn(() => ({ cookies: vi.fn(async () => [{ name: "analytics" }]) })),
      url: vi.fn(() => "https://site.test/register"),
    };

    await expect(genericRegistrationCompletionEvidence(page as never, "https://site.test/register")).resolves.toEqual({
      accountCreated: false,
      verificationRequired: false,
      registrationRejected: false,
    });
  });

  it("opens every VNext browser context through the proxy bound by the durable claim", async () => {
    const fixture = browserFixture({ "/": registrationPage() });
    const resolveProxy = vi.fn(async () => ({
      browser: { server: "http://proxy.test:8080", username: "user", password: "pass" },
      captcha: { protocol: "http", host: "proxy.test", port: 8080, username: "user", password: "pass" },
    }));
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never, repositoryFixture() as never, fixture.preflight as never,
      undefined, undefined, null, resolveProxy as never,
    );
    const loaded = { ...claim(), execution: { ...claim().execution, proxy: { proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: "secret://proxy", protocol: "http", host: "proxy.test", port: 8080 } } };

    await runtime.exploreGoal(loaded, "worker-1");

    expect(resolveProxy).toHaveBeenCalledWith(loaded.execution.proxy);
    expect(fixture.pool.acquireContext).toHaveBeenCalledWith(expect.objectContaining({
      proxy: { server: "http://proxy.test:8080", username: "user", password: "pass" },
    }), expect.any(Number));
  });

  it("durably stops one cross-origin navigation without reopening the browser", async () => {
    const fixture = browserFixture({}, "https://outside.test/");
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never);

    await expect(executeFulfillmentClaim(claim(), { execute: vi.fn() } as never, runtime, "worker-1")).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "NONE",
      diagnosticRef: "browser:fulfillment_navigation_redirect_invalid",
    });
    expect(fixture.goto).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("durably stops a route-intercepted cross-origin redirect without reopening the browser", async () => {
    const fixture = browserFixture({}, undefined, "https://outside.test/");
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never);

    await expect(executeFulfillmentClaim(claim(), { execute: vi.fn() } as never, runtime, "worker-1")).resolves.toEqual({
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "NONE",
      diagnosticRef: "browser:fulfillment_navigation_redirect_invalid",
    });
    expect(fixture.goto).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("executes one current typed signup route and reaches prefill without AI or resources", async () => {
    const fixture = browserFixture({
      "/": page([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    });
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "FRESH_REGISTRATION",
      registrationPrefillReady: true,
      pageState: {
        stage: "REGISTERING",
        page: { kind: "REGISTRATION" },
        site: { location: { path: "/signup" } },
        progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" },
      },
    });
    expect(repository.plan).toHaveBeenCalledTimes(2);
    expect(repository.plan.mock.calls[0]![1].pageState.actions).toHaveLength(1);
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
    expect(fixture.visited).toEqual(["/", "/signup"]);
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  // Canary 2026-09-27: the register page's one submit is disabled until the fields are filled. FRESH_REGISTRATION
  // exploration used to wait for a strict capability that could never become ready, fell back to GOAL planning and
  // reached the (disabled) model. It now hands the pending surface to REGISTER work: no plan request, no resources,
  // no admission here.
  it("hands a registration surface whose one submit is disabled over to REGISTER without planning", async () => {
    const pending = registrationPage();
    const form = pending.forms[0]!;
    form.controls = form.controls.map((item) => item.type === "submit" ? { ...item, label: "Let's Go !", disabled: true } : item);
    const fixture = browserFixture({ "/signup": pending });
    const repository = repositoryFixture();
    const loaded = claim();
    loaded.execution.entryPath = "/signup";
    loaded.execution.accountRouteKind = "FRESH_REGISTRATION";
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "FRESH_REGISTRATION",
      registrationPrefillReady: true,
      pageState: { site: { location: { path: "/signup" } }, progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } },
    });
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("routes an authority-bound accountless surface directly to placement without account planning", async () => {
    const fixture = browserFixture({ "/editor": accountlessPlacementPage() });
    const repository = repositoryFixture();
    const loaded = claim();
    loaded.execution.entryPath = "/editor";
    loaded.execution.accountRouteKind = "ACCOUNTLESS";
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "ACCOUNTLESS",
      registrationPrefillReady: false,
      existingCredentialRef: null,
      pageState: { site: { location: { path: "/editor" } }, surfaces: [expect.objectContaining({ role: "PLACEMENT" })] },
    });
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("defers CAPTCHA on an authority-bound login surface until the clean-login context", async () => {
    const fixture = browserFixture({ "/login": { ...loginPage(), captchaPresent: true } });
    const repository = repositoryFixture();
    const captcha = { inspectCurrent: vi.fn(async () => ({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "turnstile" })), solveCurrent: vi.fn() };
    const loaded = claim();
    loaded.execution.entryPath = "/login";
    loaded.execution.accountRouteKind = "EXISTING_CREDENTIAL";
    loaded.execution.existingCredentialRef = "credential-1";
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, undefined, captcha as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "EXISTING_ACCOUNT",
      existingCredentialRef: "credential-1",
      pageState: { page: { kind: "LOGIN" }, blockers: expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]) },
    });
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
    expect(captcha.inspectCurrent).not.toHaveBeenCalled();
  });

  it("defers CAPTCHA on an authority-bound registration surface until the registration context", async () => {
    const fixture = browserFixture({ "/signup": { ...registrationPage(), captchaPresent: true } });
    const repository = repositoryFixture();
    const captcha = { inspectCurrent: vi.fn(async () => ({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "turnstile" })), solveCurrent: vi.fn() };
    const loaded = claim();
    loaded.execution.entryPath = "/signup";
    loaded.execution.accountRouteKind = "FRESH_REGISTRATION";
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, undefined, captcha as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute: "FRESH_REGISTRATION",
      registrationPrefillReady: true,
      pageState: { page: { kind: "REGISTRATION" }, blockers: expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]) },
    });
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
    expect(captcha.inspectCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ["login", "EXISTING_CREDENTIAL", "EXISTING_ACCOUNT"],
    ["signup", "FRESH_REGISTRATION", "FRESH_REGISTRATION"],
  ] as const)("defers a CAPTCHA wall that hides the authority-bound %s form", async (path, routeKind, accountRoute) => {
    const fixture = browserFixture({ [`/${path}`]: captchaPage([]) });
    const repository = repositoryFixture();
    const captcha = { inspectCurrent: vi.fn(async () => ({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "turnstile" })), solveCurrent: vi.fn() };
    const loaded = claim();
    loaded.execution.entryPath = `/${path}`;
    loaded.execution.accountRouteKind = routeKind;
    loaded.execution.existingCredentialRef = routeKind === "EXISTING_CREDENTIAL" ? "credential-1" : null;
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, undefined, captcha as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      accountRoute,
      pageState: { blockers: expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]) },
    });
    expect(repository.plan).not.toHaveBeenCalled();
    expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
    expect(captcha.inspectCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ["MFA", { type: "text", autocomplete: "one-time-code", name: "verification_code", label: "Verification code" }],
    ["PHONE", { type: "tel", autocomplete: "tel", name: "phone", label: "Phone" }],
    ["PAYMENT", { type: "text", autocomplete: "cc-number", name: "card_number", label: "Card number" }],
  ] as const)("does not defer or solve CAPTCHA when an authority-bound login also requires %s", async (blocker, extra) => {
    const raw = loginPage();
    raw.captchaPresent = true;
    raw.forms[0]!.controls.splice(2, 0, {
      tag: "input", role: "", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {},
      ...extra,
    });
    const fixture = browserFixture({ "/login": raw });
    const repository = repositoryFixture();
    const captcha = { inspectCurrent: vi.fn(async () => ({ status: "SUPPORTED", reason: "EXACT_CHALLENGE", blocking: true, kind: "turnstile" })), solveCurrent: vi.fn() };
    const loaded = claim();
    loaded.execution.entryPath = "/login";
    loaded.execution.accountRouteKind = "EXISTING_CREDENTIAL";
    loaded.execution.existingCredentialRef = "credential-1";
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, undefined, captcha as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      diagnosticRef: "goal_account_strategy_invalid",
      pageState: { blockers: expect.arrayContaining([expect.objectContaining({ code: blocker })]) },
    });
    expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
    expect(captcha.inspectCurrent).not.toHaveBeenCalled();
  });

  it("explores a safe account menu that is not preclassified as registration and reaches signup", async () => {
    const fixture = browserFixture({
      "/": page([link("/account", "Account")]),
      "/account": page([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    });
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      registrationPrefillReady: true,
      pageState: { site: { location: { path: "/signup" } } },
    });
    expect(repository.plan.mock.calls.every((call) => call[1].planType === "GOAL")).toBe(true);
    expect(repository.plan).toHaveBeenCalledTimes(3);
    expect(fixture.visited).toEqual(["/", "/account", "/signup"]);
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("exhausts an A-to-B-to-A cycle only after excluding the attempted transitions", async () => {
    const fixture = browserFixture({
      "/": page([link("/information", "Register")]),
      "/information": page([link("/", "Create account")]),
    });
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      diagnosticRef: "semantic_exploration_exhausted",
    });
    expect(repository.plan).toHaveBeenCalledTimes(2);
    expect(fixture.visited).toEqual(["/", "/information", "/"]);
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
  });

  it("does not disguise a planning transport failure as a terminal business outcome", async () => {
    const fixture = browserFixture({ "/": page([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    repository.plan.mockRejectedValueOnce(new Error("transient planning transport"));
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "GOAL_EXPLORATION_RUNTIME:transient_planning_transport",
    });
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("offers the alternative signup branch after returning from an unhelpful route", async () => {
    const fixture = browserFixture({
      "/": page([link("/information", "Register"), link("/signup", "Create account")]),
      "/information": page([link("/", "Create account")]),
      "/signup": registrationPage(),
    });
    const repository = repositoryFixture();
    repository.plan.mockImplementation(async (_ref, input) => ({ plan: strategyPlan(input.pageState) ?? navigationPlan(input.pageState, input.planType, true) }));
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({ kind: "OBSERVATION_COMPLETED", accountRoute: "FRESH_REGISTRATION" });
    expect(fixture.visited).toEqual(["/", "/information", "/", "/signup"]);
    expect(repository.plan).toHaveBeenCalledTimes(4);
  });

  it("reports an unsupported credential form once instead of exhausting navigation with a capability plan", async () => {
    const form = registrationPage();
    Object.assign(form.forms[0]!.controls[2]!, { name: "other_secret", label: "Other password", autocomplete: "" });
    const fixture = browserFixture({ "/register": { ...form, links: [link("/login", "Log in")] } });
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
    const loaded = claim();
    loaded.execution.entryPath = "/register";
    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_credential_fields_unsupported" });
    expect(repository.plan).toHaveBeenCalledOnce();
    expect(repository.bindRegistrationResources).not.toHaveBeenCalled();
    expect(repository.recordSemanticTransition).not.toHaveBeenCalled();
    expect(fixture.visited).toEqual(["/register"]);
  });

  it("applies the durable planning renewal before dispatching the provider request", async () => {
    const fixture = browserFixture({ "/": page([link("/signup", "Create account")]), "/signup": registrationPage() });
    const repository = repositoryFixture();
    const loaded = claim();
    const originalDeadline = Date.now() + 500;
    loaded.claim.claimExpiresAt = new Date(originalDeadline).toISOString();
    repository.preparePlan.mockResolvedValue({ claimExpiresAt: new Date(Date.now() + 30_000).toISOString() });
    repository.plan.mockImplementation(async (_workRef, input) => {
      expect(Date.parse(loaded.claim.claimExpiresAt)).toBeGreaterThan(originalDeadline);
      return { plan: strategyPlan(input.pageState) ?? navigationPlan(input.pageState, input.planType) };
    });
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({ kind: "OBSERVATION_COMPLETED" });
    expect(repository.preparePlan).toHaveBeenCalledTimes(repository.plan.mock.calls.length);
  });

  it("returns a durable budget stop without repeating deterministic planning", async () => {
    const fixture = browserFixture({ "/": page([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    repository.plan.mockResolvedValueOnce({
      state: "STOPPED", disposition: "BUDGET", next: "NEW_INTENT",
      diagnosticRef: "model-request-cost-exceeds-remaining-budget",
    } as never);
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED", disposition: "BUDGET", next: "NEW_INTENT",
      diagnosticRef: "model-request-cost-exceeds-remaining-budget",
      pageState: { site: { location: { path: "/" } } },
    });
    expect(repository.plan).toHaveBeenCalledOnce();
    expect(fixture.visited).toEqual(["/"]);
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("keeps a transient AI planning stop recoverable instead of persisting UNSUPPORTED", async () => {
    const fixture = browserFixture({ "/": page([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    repository.plan.mockResolvedValueOnce({
      state: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "ai-provider-timeout",
    } as never);
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);

    await expect(runtime.exploreGoal(claim(), "worker-1")).rejects.toBeInstanceOf(FulfillmentRuntimeTransientError);
    expect(repository.plan).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  });

  it("delegates one current CAPTCHA to the deep executor and continues from a fresh observation", async () => {
    const loaded = claim();
    const pages: Record<string, unknown> = {
      "/": captchaPage([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    };
    const fixture = browserFixture(pages);
    const repository = repositoryFixture();
    const renewedCaptchaDeadline = new Date(Date.now() + 60_000).toISOString();
    const renewedAuthority = { ...advancedCaptchaAuthority(loaded, "worker-1"), expiresAt: renewedCaptchaDeadline };
    repository.renewCaptchaClaim.mockResolvedValue({
      claimExpiresAt: renewedCaptchaDeadline,
      advancedCaptchaAuthority: renewedAuthority,
    });
    const executeCurrent = vi.fn(async () => {
      pages["/"] = page([link("/signup", "Create account")]);
      return {
        kind: "CLEARED" as const,
        receipt: { kind: "turnstile" as const, provider: "capmonster" as const, applied: true as const },
        snapshot: captchaArtifact("turnstile"),
      };
    });
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      registrationPrefillReady: true,
    });
    expect(executeCurrent).toHaveBeenCalledOnce();
    expect(executeCurrent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      workRef: "work_123",
      workerId: "worker-1",
      deadlineAt: Date.parse(renewedCaptchaDeadline),
      advancedCaptchaEnabled: true,
      advancedCaptchaAuthorityExpiresAt: Date.parse(renewedCaptchaDeadline),
      repository,
      pageState: expect.objectContaining({ blockers: expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]) }),
    }));
    expect(repository.authorizeCaptcha).not.toHaveBeenCalled();
  });

  it("persists a deep-executor CAPTCHA block from the fresh post-attempt state", async () => {
    const fixture = browserFixture({ "/": captchaPage([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    const executeCurrent = vi.fn(async () => ({
      kind: "BLOCKED" as const,
      reason: "VISIBLE_GENERIC_MARKER" as const,
      snapshot: null,
    }));
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "UNSUPPORTED",
      diagnosticRef: "captcha:visible_generic_marker",
      pageState: { blockers: expect.arrayContaining([expect.objectContaining({ code: "CAPTCHA" })]) },
    });
    expect(executeCurrent).toHaveBeenCalledOnce();
  });

  it("continues when a no-dispatch challenge disappears before the fresh observation", async () => {
    const pages: Record<string, unknown> = {
      "/": captchaPage([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    };
    const fixture = browserFixture(pages);
    const repository = repositoryFixture();
    const executeCurrent = vi.fn(async () => {
      pages["/"] = page([link("/signup", "Create account")]);
      return { kind: "BLOCKED" as const, reason: "NO_CHALLENGE" as const, snapshot: null };
    });
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      registrationPrefillReady: true,
    });
    expect(executeCurrent).toHaveBeenCalledOnce();
  });

  it("quarantines an uncertain CAPTCHA dispatch instead of retrying it", async () => {
    const fixture = browserFixture({ "/": captchaPage([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    const executeCurrent = vi.fn(async () => ({
      kind: "UNCERTAIN" as const,
      snapshot: captchaArtifact("turnstile"),
    }));
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "INDETERMINATE",
      next: "OPERATOR",
      diagnosticRef: "captcha:dispatch_uncertain",
    });
    expect(executeCurrent).toHaveBeenCalledOnce();
  });

  it("retries exactly once after an explicitly rejected answer when the durable authority allows two solves", async () => {
    const pages: Record<string, unknown> = {
      "/": captchaPage([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    };
    const fixture = browserFixture(pages);
    const repository = repositoryFixture();
    const loaded = claim();
    repository.renewCaptchaClaim.mockResolvedValue({
      claimExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      advancedCaptchaAuthority: advancedCaptchaAuthority(loaded, "worker-1", 2, new Date(Date.now() + 180_000).toISOString()),
    });
    const executeCurrent = vi.fn()
      .mockResolvedValueOnce({ kind: "BLOCKED", reason: "CAPTCHA_VERIFY_RESPONSE_REJECTED", snapshot: captchaArtifact("turnstile") })
      .mockImplementationOnce(async () => {
        pages["/"] = page([link("/signup", "Create account")]);
        return { kind: "CLEARED", receipt: { kind: "image_grid_click", provider: "rucaptcha", taskId: "task-2", applied: true }, snapshot: captchaArtifact("turnstile") };
      });
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      registrationPrefillReady: true,
    });
    expect(executeCurrent).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("continues when a confirmed solve is followed by a fresh CAPTCHA-free observation", async () => {
    const pages: Record<string, unknown> = {
      "/": captchaPage([link("/signup", "Create account")]),
      "/signup": registrationPage(),
    };
    const fixture = browserFixture(pages);
    const repository = repositoryFixture();
    const executeCurrent = vi.fn(async () => {
      pages["/"] = page([link("/signup", "Create account")]);
      return {
        kind: "UNCERTAIN" as const,
        receipt: { kind: "turnstile" as const, provider: "capmonster" as const, applied: true as const },
        snapshot: captchaArtifact("turnstile"),
      };
    });
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repository as never,
      fixture.preflight as never,
      undefined,
      undefined,
      { executeCurrent } as never,
    );

    await expect(runtime.exploreGoal(claim(), "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED",
      registrationPrefillReady: true,
    });
    expect(executeCurrent).toHaveBeenCalledOnce();
  });

  it.each([
    { details: { reason: "IMAGE_CHALLENGE_AMBIGUOUS", applicationDiagnostic: {
      schemaVersion: "captcha-application/v1", reason: "CUSTOM_IMAGE_GRID_UNPROVEN", stage: "CLEAR_WAIT",
      selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true,
    } }, expected: "captcha:apply:clear_wait:custom_image_grid_unproven" },
    { details: { reason: "IMAGE_CHALLENGE_AMBIGUOUS" }, expected: "captcha:apply:unclassified:image_challenge_ambiguous" },
    { details: { reason: "CAPTCHA_EXECUTION_FAILED" }, expected: "captcha:apply:unclassified:captcha_execution_failed" },
    { details: { reason: "CAPTCHA_OBSERVATION_TIMEOUT", applicationDiagnostic: { reason: "private-secret" } },
      expected: "captcha:apply:unclassified:captcha_observation_timeout" },
    { details: { reason: "private-secret", applicationDiagnostic: { token: "private-secret" } }, expected: "captcha:dispatch_uncertain" },
  ])("retains a safe CAPTCHA reason without relaxing quarantine: $expected", async ({ details, expected }) => {
    const fixture = browserFixture({ "/": captchaPage([link("/signup", "Create account")]) });
    const repository = repositoryFixture();
    const executeCurrent = vi.fn(async () => ({
      kind: "UNCERTAIN" as const, snapshot: captchaArtifact("turnstile"),
      receipt: { kind: "turnstile", provider: "rucaptcha", applied: false, taskId: "task-1" },
      ...details,
    }));
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never,
      undefined, undefined, { executeCurrent } as never);
    const stopped = await runtime.exploreGoal(claim(), "worker-1");
    expect(stopped).toMatchObject({ kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: expected });
    expect(JSON.stringify(stopped)).not.toContain("private-secret");
    expect(expected.length).toBeLessThanOrEqual(120);
    expect(executeCurrent).toHaveBeenCalledOnce();
  });


  it("binds local registration prerequisites before dispatching a deferred CAPTCHA", async () => {
    const observed = await extractWorkerStructuredPageState({
      url: () => "https://site.test/signup",
      evaluate: async () => registrationPage(),
    } as never, {
      schemaVersion: "browser-execution-command/v1", executionRef: "registration-prefill", operation: "OBSERVE_SAME_ORIGIN",
      siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
      requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 2,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
      target: { canonicalOrigin: "https://site.test", path: "/signup" },
    }, "2026-08-25T00:00:01.000Z");
    const { hashes: _hashes, ...durableBody } = observed;
    const durable = {
      ...durableBody,
      progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const },
    };
    const latestPageState = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
    const order: string[] = [];
    const fill = vi.fn(async () => { order.push("fill"); });
    const locator = { count: vi.fn(async () => 1), fill, check: vi.fn(async () => undefined) };
    const page = {
      locator: vi.fn(() => ({ nth: vi.fn(() => ({ locator: vi.fn(() => ({ nth: vi.fn(() => locator) })) })) })),
    };
    const repository = repositoryFixture();
    repository.bindRegistrationResources.mockImplementation(async () => {
      order.push("resources");
      return {
        credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
        mailReservationRef: "mailbox-1",
      };
    });
    const runtime = new FulfillmentLiveBrowserRuntime(
      {} as never,
      repository as never,
      undefined,
      vi.fn(async () => ({ loginIdentifier: "member", password: "secret", email: "member@example.test" })) as never,
    );
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](page, {}));
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(observed);
    vi.spyOn(runtime as any, "plannedActions").mockResolvedValue(observed.actions);
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async () => {
      order.push("captcha");
      return { kind: "STOPPED", stop: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha:contract_incomplete:visible_generic_marker" } };
    });
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "REGISTER" },
      current: { latestPageState },
      execution: { ...claim().execution, entryPath: "/signup" },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      diagnosticRef: "captcha:contract_incomplete:visible_generic_marker",
    });
    expect(order).toEqual(["resources", "captcha"]);
    expect(repository.bindRegistrationResources).toHaveBeenCalledOnce();
    expect(repository.admit).not.toHaveBeenCalled();
  });


  it("settles an empty fresh mailbox pool as retry-later instead of retrying the worker job", async () => {
    const observed = await extractWorkerStructuredPageState({
      url: () => "https://site.test/signup",
      evaluate: async () => registrationPage(),
    } as never, {
      schemaVersion: "browser-execution-command/v1", executionRef: "registration-empty-mailbox-pool", operation: "OBSERVE_SAME_ORIGIN",
      siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
      requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 2,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
      target: { canonicalOrigin: "https://site.test", path: "/signup" },
    }, "2026-08-25T00:00:01.000Z");
    const { hashes: _hashes, ...durableBody } = observed;
    const durable = { ...durableBody, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
    const latestPageState = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
    const repository = repositoryFixture();
    repository.bindRegistrationResources.mockRejectedValue(new PlacementFulfillmentApiError(
      "registration-resources",
      "DETERMINISTIC",
      "API_409:REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX",
      409,
    ));
    const runtime = new FulfillmentLiveBrowserRuntime(browserFixture({}).pool as never, repository as never);
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3]({}, {}));
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(observed);

    await expect(runtime.execute({
      ...claim(),
      claim: { ...claim().claim, kind: "REGISTER" },
      current: { latestPageState },
      execution: { ...claim().execution, entryPath: "/signup" },
    }, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "registration-resource-no-claimable-mailbox",
    });
    expect(repository.bindRegistrationResources).toHaveBeenCalledOnce();
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("keeps a registration mutation retryable when the canonical control is no longer unique", async () => {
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
    const locator = { count: vi.fn(async () => 0) };
    const page = {
      locator: vi.fn(() => ({ nth: vi.fn(() => ({ locator: vi.fn(() => ({ nth: vi.fn(() => locator) })) })) })),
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
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "REGISTER" },
      current: { latestPageState: state },
      execution: { ...claim().execution, entryPath: "/signup" },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_NOT_STARTED",
      operation: "REGISTRATION_SUBMIT",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "browser_mutation:registration_submit:not_dispatched:control_not_unique",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(authStates.save).toHaveBeenCalledTimes(2);
  });


  it("rejects an unvalidated CAPTCHA diagnostic suffix", () => {
    expect(() => new FulfillmentCaptchaBrokerError(
      "CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION", "hr_secret42_same_fetch_none_deadbeef" as never,
    )).toThrow("FULFILLMENT_CAPTCHA_DIAGNOSTIC_SUFFIX_INVALID");
  });

  it("selects an existing-account capability as goal strategy only on a current login surface", async () => {
    const fixture = browserFixture({ "/": page([link("/login", "Log in")]), "/login": loginPage() });
    const repository = repositoryFixture();
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never);
    const loaded = { ...claim(), execution: { ...claim().execution, existingCredentialRef: "credential-1" } };

    await expect(runtime.exploreGoal(loaded, "worker-1")).resolves.toMatchObject({
      kind: "OBSERVATION_COMPLETED", accountRoute: "EXISTING_ACCOUNT", existingCredentialRef: "credential-1",
      pageState: { page: { kind: "LOGIN" } },
    });
    expect(repository.plan).toHaveBeenCalledTimes(2);
    expect(repository.plan.mock.calls.at(-1)![1].planType).toBe("GOAL");
  });
});

describe("M3 live secret delivery failure semantics", () => {
  it("keeps temporary robots availability failures recoverable before clean-login navigation", async () => {
    const fixture = browserFixture({});
    fixture.preflight.assertAllowed.mockRejectedValue(
      new BrowserExecutionPreflightError("POLICY_REJECTED", "ROBOTS_POLICY_UNAVAILABLE"),
    );
    const resolver = vi.fn(async () => ({
      loginIdentifier: "account@example.test",
      password: "runtime-only-secret",
      email: "account@example.test",
    }));
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repositoryFixture() as never,
      fixture.preflight as never,
      resolver as never,
    );

    await expect(runtime.execute(cleanLoginClaim(), "worker-1")).rejects.toBeInstanceOf(FulfillmentRuntimeTransientError);
    expect(fixture.visited).toHaveLength(0);
  });

  it("redacts an untyped transient preflight error before queue retry", async () => {
    const fixture = browserFixture({});
    fixture.preflight.assertAllowed.mockRejectedValue(
      new BrowserExecutionPreflightError("POLICY_REJECTED", ["AKIA", "ABCDEFGHIJKLMNOP"].join("")),
    );
    const runtime = new FulfillmentLiveBrowserRuntime(
      fixture.pool as never,
      repositoryFixture() as never,
      fixture.preflight as never,
      vi.fn(async () => ({
        loginIdentifier: "account@example.test",
        password: "runtime-only-secret",
        email: "account@example.test",
      })) as never,
    );

    await expect(runtime.execute(cleanLoginClaim(), "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "BROWSER_CLEAN_LOGIN_RUNTIME:policy_rejected",
    });
    expect(fixture.visited).toHaveLength(0);
  });

  it("turns deterministic secret access denial into a durable typed stop before browser work", async () => {
    const fixture = browserFixture({});
    const resolver = vi.fn(async () => { throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_ACCESS_DENIED", "DETERMINISTIC"); });
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never, resolver as never);

    await expect(runtime.execute(cleanLoginClaim(), "worker-1")).resolves.toEqual({
      kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "secret:fulfillment_secret_access_denied",
    });
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });

  it("keeps a transient secret backend failure recoverable and does not start browser work", async () => {
    const fixture = browserFixture({});
    const resolver = vi.fn(async () => { throw new FulfillmentSecretResolutionError("FULFILLMENT_SECRET_BACKEND_TRANSIENT", "TRANSIENT"); });
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never, resolver as never);

    await expect(runtime.execute(cleanLoginClaim(), "worker-1")).rejects.toMatchObject({
      failureClass: "TRANSIENT", code: "FULFILLMENT_SECRET_BACKEND_TRANSIENT",
    });
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });
});

describe("goal-directed mail capability", () => {
  it("settles a mailbox polling timeout as explicit retry-later work stop", async () => {
    const fixture = browserFixture({});
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn(async () => ({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message" }));
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);

    const loaded = verifyEmailClaim();
    loaded.claim.claimExpiresAt = new Date(Date.now() + 370_000).toISOString();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
    });
    expect(repository.waitForVerification).toHaveBeenCalledTimes(1);
    expect(repository.waitForVerification).toHaveBeenCalledWith("work_123", expect.objectContaining({ workerId: "worker-1", timeoutMs: expect.any(Number) }));
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });

  it("honors a configured mailbox polling cap for fast canary retries", async () => {
    const fixture = browserFixture({});
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn(async () => ({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message" }));
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never, undefined, undefined, { fulfillmentEmailVerificationMaxPolls: 3 });

    const loaded = verifyEmailClaim();
    loaded.claim.claimExpiresAt = new Date(Date.now() + 370_000).toISOString();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
    });
    expect(repository.waitForVerification).toHaveBeenCalledTimes(3);
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });

  it("settles terminal mailbox authentication timeouts without retrying the same intent", async () => {
    const fixture = browserFixture({});
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn(async () => ({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_auth_failed" }));
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);

    await expect(runtime.execute(verifyEmailClaim(), "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      disposition: "UNSUPPORTED",
      next: "NEW_INTENT",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed",
    });
    expect(repository.waitForVerification).toHaveBeenCalledTimes(1);
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });

  it("keeps polling bounded mailbox windows and uses a later verification artifact", async () => {
    const tokenPage = { ...registrationPage(), text: "Your email address has been verified", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, links: [link("/verify/runtime-secret/continue", "Continue")] };
    tokenPage.forms[0]!.action = "/verify/runtime-secret/commit";
    const fixture = browserFixture({ "/verify/runtime-secret": tokenPage });
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn()
      .mockResolvedValueOnce({ kind: "TIMEOUT" })
      // Wave 5b: the legacy completion rule (generic success text) applies only on a route the mail wait states as
      // exactly KNOWN; this pre-mission case keeps those KNOWN semantics.
      .mockResolvedValueOnce({ kind: "URL", artifactId: "artifact-1", url: "https://site.test/verify/runtime-secret?token=runtime-secret", route: "KNOWN" });
    repository.consumeVerification = vi.fn(async () => ({ artifactRef: "artifact-1", consumed: true }));
    repository.admit.mockResolvedValue({ mutationIntentRef: "verification-mutation-1", operation: "EMAIL_VERIFICATION_SUBMIT" });
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never, undefined, undefined, { fulfillmentEmailVerificationMaxPolls: 2 });
    const loaded = verifyEmailClaim();
    loaded.claim.claimExpiresAt = new Date(Date.now() + 140_000).toISOString();

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: "artifact-1" });
    expect(repository.waitForVerification).toHaveBeenCalledTimes(2);
    expect(repository.consumeVerification).toHaveBeenCalledOnce();
  });

  it("keeps a temporary auth-state storage read failure recoverable", async () => {
    const fixture = browserFixture({});
    const authStates = {
      load: vi.fn(async () => { throw Object.assign(new Error("temporary auth-state I/O failure"), { code: "EIO" }); }),
      save: vi.fn(),
      remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never, undefined, authStates as never);

    await expect(runtime.execute(verifyEmailClaim(), "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "AUTH_STATE_LOAD:temporary_auth-state_i_o_failure",
    });
    expect(fixture.pool.acquireContext).not.toHaveBeenCalled();
  });

  it("consumes a same-origin magic link once and keeps the URL out of the receipt", async () => {
    const tokenPage = { ...registrationPage(), text: "Your email address has been verified", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, links: [link("/verify/runtime-secret/continue", "Continue")] };
    tokenPage.forms[0]!.action = "/verify/runtime-secret/commit";
    const fixture = browserFixture({ "/verify/runtime-secret": tokenPage });
    const repository = repositoryFixture();
    // Wave 5b: KNOWN semantics (generic success text), stated as the exact route KNOWN.
    repository.waitForVerification = vi.fn(async () => ({ kind: "URL", artifactId: "artifact-1", url: "https://site.test/verify/runtime-secret?token=runtime-secret", route: "KNOWN" }));
    repository.consumeVerification = vi.fn(async () => ({ artifactRef: "artifact-1", consumed: true }));
    repository.admit.mockResolvedValue({ mutationIntentRef: "verification-mutation-1", operation: "EMAIL_VERIFICATION_SUBMIT" });
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);
    const loaded = verifyEmailClaim();

    const result = await runtime.execute(loaded, "worker-1");
    expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: "artifact-1", mutationIntentRef: "verification-mutation-1" });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(repository.consumeVerification).toHaveBeenCalledOnce();
    // Changed on purpose (design 4.2/4.5): the link now travels to admission in verificationValue, the transient
    // body field the binder recomputes the artifact id from. Every other part of the admit call stays clean.
    const [workRef, request] = repository.admit.mock.calls[0]! as unknown as [string, { verificationValue?: string }];
    const { verificationValue, ...persistable } = request;
    expect(verificationValue).toBe("https://site.test/verify/runtime-secret?token=runtime-secret");
    expect(JSON.stringify([workRef, persistable])).not.toContain("runtime-secret");
    expect(JSON.stringify(result)).not.toContain("runtime-secret");
  });
});

describe("post-mutation ambiguity boundary", () => {
  it("reuses an exactly bound post-registration session before dispatching another login", async () => {
    const repository = repositoryFixture();
    const resolver = vi.fn();
    const authStates = {
      load: vi.fn(async () => ({ credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [{ name: "session", value: "secret" }], origins: [] } })),
      save: vi.fn(async () => "fulfillment_auth_current"),
      remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, resolver as never, authStates as never);
    const pageState = { ...loginStateFixture(), hashes: { executionStateHash: `sha256:${"a".repeat(64)}` } } as StructuredPageState;
    const page = { evaluate: vi.fn(async () => ({ passwordVisible: false, logoutVisible: true, path: "/dashboard" })) };
    const context = { storageState: vi.fn(async () => ({ cookies: [{ name: "session", value: "secret" }], origins: [] })) };
    vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, context)) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(pageState);
    const loaded: any = cleanLoginClaim();
    loaded.execution.registrationRecoveryAuthState = {
      authStateRef: `fulfillment_auth_${"b".repeat(40)}`,
      fulfillmentRef: "fulfillment:original",
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "CLEAN_LOGIN_COMPLETED",
      credentialRef: "credential-1",
      authStateRef: "fulfillment_auth_current",
      mutationIntentRef: null,
    });
    expect(authStates.load).toHaveBeenCalledWith(loaded.execution.registrationRecoveryAuthState.authStateRef, {
      fulfillmentRef: "fulfillment:original", siteId: "site-1", credentialRef: "credential-1",
    });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });

  it("classifies a CAPTCHA-blocked login surface as an absent login effect during reconciliation", async () => {
    const extract = (raw: unknown) => extractWorkerStructuredPageState({
      url: () => "https://site.test/login",
      evaluate: async () => raw,
    } as never, {
      schemaVersion: "browser-execution-command/v1", executionRef: "login-reconciliation", operation: "OBSERVE_SAME_ORIGIN", siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1",
      requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 3,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
      target: { canonicalOrigin: "https://site.test", path: "/login" },
    }, "2026-08-25T00:00:01.000Z");
    const state = await extract({ ...loginPage(), captchaPresent: true });

    expect(loginSubmitEffectAbsent(state)).toBe(true);

    expect(loginSubmitEffectAbsent(await extract(captchaPage([])))).toBe(false);
    const mfa = { ...loginPage(), captchaPresent: true };
    mfa.forms[0]!.controls.splice(2, 0, {
      tag: "input", type: "text", role: "", autocomplete: "one-time-code", name: "verification_code", label: "Verification code",
      required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {},
    });
    expect(loginSubmitEffectAbsent(await extract(mfa))).toBe(false);
  });

  it("reconciles a login submit when authenticated state is not positively proven", async () => {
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
    const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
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

    await expect(runtime.execute(cleanLoginClaim(), "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_UNCERTAIN",
      operation: "LOGIN_SUBMIT",
      mutationIntentRef: "login-mutation-1",
      authStateRef: "fulfillment_auth_after_login",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(locator.click).toHaveBeenCalledOnce();
    expect(authStates.save).toHaveBeenCalledTimes(2);
    expect((runtime as any).plannedActions).toHaveBeenCalledTimes(2);
  });

  it("routes a callback failure after placement dispatch to reconciliation instead of retrying the mutation", async () => {
    const repository = repositoryFixture();
    repository.admit.mockResolvedValue({ mutationIntentRef: "mutation-1", operation: "PLACEMENT_WRITE" });
    const authStates = { save: vi.fn(async () => "fulfillment_auth_prior"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, undefined, authStates as never);
    const state = placementStateFixture();
    const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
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
    vi.spyOn(runtime as any, "observe")
      .mockResolvedValueOnce(state)
      .mockResolvedValueOnce(state)
      .mockRejectedValueOnce(new Error("API callback unavailable after dispatch"));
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

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "MUTATION_DISPATCH_UNCERTAIN",
      operation: "PLACEMENT_WRITE",
      mutationIntentRef: "mutation-1",
    });
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(locator.click).toHaveBeenCalledOnce();
  });

  it("refuses a checkbox operated through its label in the placement stage, before anything is filled", async () => {
    const repository = repositoryFixture();
    const authStates = { save: vi.fn(async () => "fulfillment_auth_prior"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, undefined, authStates as never);
    const base = placementStateFixture() as any;
    const state = { ...base,
      controls: [...base.controls, { controlId: "terms-control", surfaceId: "placement-surface", kind: "CHECKBOX", capabilities: ["CHECK_VIA_LABEL"] }],
      actions: [...base.actions, { actionId: "terms-check", controlId: "terms-control", tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL" }] } as StructuredPageState;
    const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined), check: vi.fn(async () => undefined) };
    const page = {
      url: vi.fn(() => "https://site.test/account/edit"),
      locator: vi.fn(() => ({ nth: vi.fn(() => ({ locator: vi.fn(() => ({ nth: vi.fn(() => locator) })) })) })),
      waitForTimeout: vi.fn(async () => undefined),
      waitForLoadState: vi.fn(async () => undefined),
    };
    vi.spyOn(runtime as any, "loadSession").mockResolvedValue({ contextGeneration: 2, storageState: { cookies: [], origins: [] } });
    vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page)) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "plannedActions").mockResolvedValue(state.actions);
    vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "PLACE" },
      current: { latestPageState: state },
      execution: { ...claim().execution, authStateRef: "fulfillment_auth_prior", credential: { credentialId: "credential-1" },
        placementHint: { preferredEditUrl: "https://site.test/account/edit", expectedPublicProfileUrl: null } },
    };
    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "placement_check_via_label_unsupported" });
    expect(locator.fill).not.toHaveBeenCalled();
    expect(locator.check).not.toHaveBeenCalled();
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("keeps the current page evidence when deterministic candidate planning stops", async () => {
    const repository = repositoryFixture();
    repository.plan.mockResolvedValue({ state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-route-mismatch" } as never);
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never);
    const state = placementStateFixture();
    vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3]({})) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "PLACE" },
      current: { latestPageState: state, accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" },
      execution: { ...claim().execution, accountRouteKind: "ACCOUNTLESS" },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({
      kind: "WORK_STOPPED",
      diagnosticRef: "candidate-replay-route-mismatch",
      pageState: state,
    });
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("fills a content placement from the immutable project intent", async () => {
    const repository = repositoryFixture();
    repository.admit.mockResolvedValue({ mutationIntentRef: "mutation-1", operation: "PLACEMENT_WRITE" });
    const authStates = { save: vi.fn(async () => "fulfillment_auth_prior"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, undefined, authStates as never);
    const state = placementStateFixture("PLACEMENT_CONTENT");
    const locator = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined), click: vi.fn(async () => undefined) };
    const page = {
      url: vi.fn(() => "https://site.test/new-post"),
      locator: observedControlLocators(state, () => locator),
      waitForTimeout: vi.fn(async () => undefined),
      waitForLoadState: vi.fn(async () => undefined),
    };
    vi.spyOn(runtime as any, "loadSession").mockResolvedValue({ contextGeneration: 2, storageState: { cookies: [], origins: [] } });
    vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page)) as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "plannedActions").mockResolvedValue(state.actions);
    vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
    const loaded = {
      ...claim(),
      claim: { ...claim().claim, kind: "PLACE" },
      current: { latestPageState: state },
      execution: {
        ...claim().execution,
        authStateRef: "fulfillment_auth_prior",
        credential: { credentialId: "credential-1" },
        targetLink: { id: "target-1", url: "https://target.example/path", anchor: "Target", description: "Approved project text", linkFormat: "anchor_markdown" },
        placementHint: { preferredEditUrl: "https://site.test/new-post", expectedPublicProfileUrl: null },
      },
    };

    await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE" });
    expect(locator.fill).toHaveBeenCalledWith("Approved project text\n\n[Target](https://target.example/path)");
  });

  it("admits a JavaScript placement button only after its write request was blocked and observed", async () => {
    const raw = {
      frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false,
      forms: [{ method: "post", action: "/new-post", controls: [
        { tag: "textarea", type: "textarea", role: "", autocomplete: "", name: "content", label: "Post content", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
        { tag: "button", type: "button", role: "button", autocomplete: "", name: "save", label: "Save", required: false, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
      ] }],
    };
    const state = await extractWorkerStructuredPageState({
      url: () => "https://site.test/new-post",
      evaluate: async () => raw,
    } as never, {
      schemaVersion: "browser-execution-command/v1", executionRef: "js-proof-observation", operation: "OBSERVE_SAME_ORIGIN", siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1",
      requestedAt: "2026-08-25T00:00:00.000Z", deadlineAt: "2026-08-25T00:01:00.000Z", contextGeneration: 3,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "worker-1", leaseGeneration: 1 },
      target: { canonicalOrigin: "https://site.test", path: "/new-post" },
    }, "2026-08-25T00:00:01.000Z");
    expect(state.surfaces[0]!.commit.kind).toBe("UNKNOWN");

    let routeHandler: ((route: any) => Promise<void>) | null = null;
    const abort = vi.fn(async () => undefined);
    const input = { count: vi.fn(async () => 1), fill: vi.fn(async () => undefined) };
    const button = {
      count: vi.fn(async () => 1),
      evaluate: vi.fn(async () => true),
      click: vi.fn(async () => routeHandler!({ request: () => ({ method: () => "POST", url: () => "https://site.test/api/notes" }), abort })),
    };
    const page = {
      locator: observedControlLocators(state, (index) => index === 0 ? input : button),
      route: vi.fn(async (_pattern: string, handler: (route: any) => Promise<void>) => { routeHandler = handler; }),
      unroute: vi.fn(async () => { routeHandler = null; }),
      evaluate: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
    };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repositoryFixture() as never);
    vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
    vi.spyOn(runtime as any, "observe").mockResolvedValue(state);
    const loaded = {
      ...claim(),
      execution: { ...claim().execution, targetLink: { id: "target-1", url: "https://target.example/path", anchor: "Target", description: "Approved", linkFormat: "anchor_markdown" } },
    };

    const proven = await (runtime as any).proveCurrentOwnedJsPlacementCommit(page, loaded, 3, state, { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" });

    expect(abort).toHaveBeenCalledWith("blockedbyclient");
    expect(input.fill).toHaveBeenCalledWith("Approved\n\n[Target](https://target.example/path)");
    expect(proven.surfaces[0].commit).toMatchObject({ kind: "OWNED_JS_ACTION", method: "POST" });
    expect(proven.surfaces[0].actionPath).toBe("/api/notes");
    expect(proven.actions).toEqual(expect.arrayContaining([expect.objectContaining({ controlId: state.controls[1]!.controlId, derivedIntent: "PLACEMENT_WRITE", semanticFamily: "COMMIT:PLACEMENT" })]));
    expect(JSON.stringify(proven)).not.toContain("https://target.example/path");

    button.click.mockImplementationOnce(async () => {
      await routeHandler!({ request: () => ({ method: () => "POST", url: () => "https://site.test/api/notes" }), abort });
      await routeHandler!({ request: () => ({ method: () => "POST", url: () => "https://site.test/api/audit" }), abort });
    });
    await expect((runtime as any).proveCurrentOwnedJsPlacementCommit(page, loaded, 3, state, { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" })).resolves.toBeNull();

    button.click.mockRejectedValueOnce(new Error("detached"));
    await expect((runtime as any).proveCurrentOwnedJsPlacementCommit(page, loaded, 3, state, { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" })).rejects.toThrow("detached");
  });
});

// P2-7: a placement write that ended MUTATION_DISPATCH_UNCERTAIN without a
// public URL is reconciled read-only. These cases run the real runtime
// pooled-context, navigation-policy, observation and discovery code against a
// controlled in-memory page; only the DOM reads are scripted per path.
describe("placement reconciliation public URL discovery", () => {
  const EDIT_URL = "https://site.test/editor";
  const PROFILE_URL = "https://site.test/u/member";
  const TARGET_LINK = { href: "https://target.example/", anchor: "https://target.example/", rel: [] as string[] };

  // DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY stays false by policy: a link
  // proven only at a reconciliation-discovered URL cannot be attributed to our
  // write, so it is reported INDETERMINATE (the durable settle itself accepts
  // EFFECT_EXISTS since P2-7). The second row pins the outcome only if a future
  // attribution proof ever justifies flipping the switch.
  const DISCOVERY_MODES = [
    ["while attribution of a discovered URL is unproven (shipped)", false, "INDETERMINATE"],
    ["if an attribution proof ever enables it", true, "EFFECT_EXISTS"],
  ] as const;

  it("ships with the discovered-URL proof reported INDETERMINATE because attribution of a reconciliation-discovered URL is unproven", () => {
    expect(DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY).toBe(false);
  });

  it.each(DISCOVERY_MODES)("checks the exact link on a public URL first discovered from the placement hint before settling, %s", async (_mode, settlesDurably, outcome) => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    }, { settlesDurably });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome, publicUrl: PROFILE_URL,
      pageState: { site: { location: { path: "/u/member" } }, progress: { placementPersistence: "PROVEN", materialTransition: true } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expect(harness.fixture.preflight.assertAllowed.mock.calls.map((call) => call[0])).toEqual([EDIT_URL, PROFILE_URL]);
    expectNoReconciliationWrites(harness);
  });

  it.each(DISCOVERY_MODES)("checks the exact link on a public URL first discovered from one same-origin profile link on the edit page, %s", async (_mode, settlesDurably, outcome) => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: { ...accountlessPlacementPage(), links: [link("/u/member", "View profile")] }, editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    }, { settlesDurably });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: null }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome, publicUrl: PROFILE_URL,
      pageState: { progress: { placementPersistence: "PROVEN" } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expectNoReconciliationWrites(harness);
  });

  it("keeps the pre-known public URL check unchanged", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: PROFILE_URL, expectedPublicProfileUrl: null }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS", publicUrl: PROFILE_URL,
      pageState: { progress: { placementPersistence: "PROVEN" } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expectNoReconciliationWrites(harness);
  });

  it("does not look for another URL when the pre-known public URL lacks the link", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: { ...accountlessPlacementPage(), links: [link("/u/other", "View profile")] }, editValue: false },
      "/u/member": { snapshot: page([]), publicLink: null },
      "/u/other": { snapshot: page([]), publicLink: TARGET_LINK },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: PROFILE_URL, expectedPublicProfileUrl: "https://site.test/u/other" }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_ABSENT", publicUrl: PROFILE_URL,
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expectNoReconciliationWrites(harness);
  });

  it.each(DISCOVERY_MODES)("does not replace a bound public URL that fails the origin check with a discovered one, %s", async (_mode, settlesDurably) => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: { ...accountlessPlacementPage(), links: [link("/u/member", "View profile")] }, editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    }, { settlesDurably });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: "https://outside.test/u/member", expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_ABSENT",
      pageState: { site: { location: { path: "/editor" } }, progress: { placementPersistence: "FAILED" } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL]);
    expect(harness.fixture.preflight.assertAllowed.mock.calls.map((call) => call[0])).toEqual([EDIT_URL]);
    expectNoReconciliationWrites(harness);
  });

  it.each(DISCOVERY_MODES)("checks a discovered public URL inside the stored authenticated session on an account route, %s", async (_mode, settlesDurably, outcome) => {
    const storageState = { cookies: [{ name: "session", value: "fixture-session", domain: "site.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" as const }], origins: [] };
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    }, { settlesDurably, storageState });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL, accountRoute: "EXISTING_ACCOUNT" }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome, publicUrl: PROFILE_URL,
      pageState: { site: { location: { path: "/u/member" } }, session: { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" }, progress: { placementPersistence: "PROVEN" } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expect(harness.authStates.load).toHaveBeenCalledOnce();
    expect(harness.authStates.load).toHaveBeenCalledWith("fulfillment_auth_prior", { fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1" });
    expect(harness.fixture.pool.acquireContext).toHaveBeenCalledOnce();
    expect(harness.fixture.pool.acquireContext.mock.calls[0]![0]).toMatchObject({ storageState });
    expect(harness.fixture.context.storageState).not.toHaveBeenCalled();
    expectNoReconciliationWrites(harness, { sessionLoaded: true });
  });

  it.each([
    ["a foreign origin", "https://outside.test/u/member"],
    ["a scheme downgrade", "http://site.test/u/member"],
    ["embedded userinfo", "https://operator@site.test/u/member"],
  ])("never visits a discovered public URL with %s and keeps the absent outcome", async (_case, hint) => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: hint }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_ABSENT", publicUrl: null,
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL]);
    expect(harness.fixture.preflight.assertAllowed.mock.calls.map((call) => call[0])).toEqual([EDIT_URL]);
    expectNoReconciliationWrites(harness);
  });

  it("keeps the absent outcome when the discovered public page lacks the exact link", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([link("/u/member/posts", "Posts")]), publicLink: null },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_ABSENT", publicUrl: PROFILE_URL,
      pageState: { progress: { placementPersistence: "FAILED", materialTransition: false } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL, PROFILE_URL]);
    expectNoReconciliationWrites(harness);
  });

  it("does not guess between several same-origin profile links when no hint is bound", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: { ...accountlessPlacementPage(), links: [link("/u/member", "View profile"), link("/u/other", "Other profile")] }, editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
      "/u/other": { snapshot: page([]), publicLink: TARGET_LINK },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: null }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_ABSENT", publicUrl: null,
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL]);
    expectNoReconciliationWrites(harness);
  });

  it("does not settle a discovered public URL whose navigation leaves the canonical origin", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK, interceptedRedirectTo: "https://outside.test/login" },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "RECONCILIATION_PLACEMENT_WRITE:fulfillment_navigation_redirect_invalid",
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL]);
    // The discovered URL went through the runtime goto policy (preflight
    // before navigation), not a raw page.goto.
    expect(harness.fixture.preflight.assertAllowed.mock.calls.map((call) => call[0])).toEqual([EDIT_URL, PROFILE_URL]);
    expect(harness.fixture.release).toHaveBeenCalledOnce();
    expectNoReconciliationWrites(harness);
  });

  it("refuses a discovered public URL that lands off the canonical origin after an unrouted redirect", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: false },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK, landsOn: "https://outside.test/u/member" },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).rejects.toMatchObject({
      name: "FulfillmentRuntimeTransientError",
      message: "RECONCILIATION_PLACEMENT_WRITE:fulfillment_navigation_redirect_invalid",
    });
    expect(harness.fixture.preflight.assertAllowed.mock.calls.map((call) => call[0])).toEqual([EDIT_URL, PROFILE_URL]);
    expect(harness.fixture.landed).toEqual([EDIT_URL, "https://outside.test/u/member"]);
    // The exact-link read never ran on the off-origin page.
    expect(harness.fixture.publicLinkReads).toEqual([]);
    expect(harness.fixture.release).toHaveBeenCalledOnce();
    for (const [name, spy] of Object.entries(harness.fixture.writes)) expect(spy, name).not.toHaveBeenCalled();
  });

  it("keeps edit-page persistence proof on the existing path without another navigation", async () => {
    const harness = placementReconcileHarness({
      "/editor": { snapshot: accountlessPlacementPage(), editValue: true },
      "/u/member": { snapshot: page([]), publicLink: TARGET_LINK },
    });

    await expect(harness.runtime.execute(placementReconcileClaim({ candidatePublicUrl: null, expectedPublicProfileUrl: PROFILE_URL }), "worker-1")).resolves.toMatchObject({
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS", publicUrl: PROFILE_URL,
      pageState: { site: { location: { path: "/editor" } }, progress: { placementPersistence: "PROVEN" } },
    });
    expect(harness.fixture.visited).toEqual([EDIT_URL]);
    expectNoReconciliationWrites(harness);
  });
});

type ReconcilePageScript = Readonly<{
  snapshot: unknown;
  editValue?: boolean;
  publicLink?: { href: string; anchor: string; rel: string[] } | null;
  interceptedRedirectTo?: string;
  // A redirect the main-frame route guard does not see (for example served
  // from cache): the page simply ends up on this URL.
  landsOn?: string;
}>;

function reconcileBrowserFixture(pages: Record<string, ReconcilePageScript>) {
  let current = "https://site.test/";
  let routeHandler: ((route: any) => Promise<void>) | undefined;
  const visited: string[] = [];
  const landed: string[] = [];
  const publicLinkReads: string[] = [];
  const writes = {
    fill: vi.fn(), click: vi.fn(), dblclick: vi.fn(), tap: vi.fn(), press: vi.fn(), type: vi.fn(), check: vi.fn(), uncheck: vi.fn(),
    selectOption: vi.fn(), setInputFiles: vi.fn(), dispatchEvent: vi.fn(), locator: vi.fn(), getByRole: vi.fn(),
    keyboardPress: vi.fn(), keyboardType: vi.fn(), keyboardInsertText: vi.fn(), mouseClick: vi.fn(),
  };
  const pageObject = {
    fill: writes.fill, click: writes.click, dblclick: writes.dblclick, tap: writes.tap, press: writes.press, type: writes.type,
    check: writes.check, uncheck: writes.uncheck, selectOption: writes.selectOption, setInputFiles: writes.setInputFiles,
    dispatchEvent: writes.dispatchEvent, locator: writes.locator, getByRole: writes.getByRole,
    keyboard: { press: writes.keyboardPress, type: writes.keyboardType, insertText: writes.keyboardInsertText },
    mouse: { click: writes.mouseClick },
    addInitScript: vi.fn(async () => undefined),
    on: vi.fn(),
    route: vi.fn(async (_pattern: string, handler: (route: any) => Promise<void>) => { routeHandler = handler; }),
    routeWebSocket: vi.fn(async () => undefined),
    url: () => current,
    goto: vi.fn(async (url: string) => {
      const requested = new URL(url);
      const redirect = pages[requested.pathname]?.interceptedRedirectTo;
      if (redirect && routeHandler) {
        let aborted = false;
        await routeHandler({
          request: () => ({ isNavigationRequest: () => true, frame: () => pageObject.mainFrame(), url: () => redirect }),
          abort: vi.fn(async () => { aborted = true; }),
          fallback: vi.fn(async () => undefined),
        });
        if (aborted) throw new Error("page.goto: net::ERR_FAILED");
      }
      const landsOn = pages[requested.pathname]?.landsOn;
      if (landsOn) {
        current = landsOn;
        landed.push(current);
        return { status: () => 200, headers: async () => ({}) };
      }
      current = requested.href;
      visited.push(current);
      landed.push(current);
      return { status: () => 200, headers: async () => ({}) };
    }),
    mainFrame: vi.fn(() => pageObject),
    // Dispatch on the runtime's read helpers by their argument shape:
    // exactWebsiteValuePresent passes {selector, expected}, exactPublicLink
    // passes {targetUrl}, the structured-state extractor passes nothing.
    evaluate: vi.fn(async (_pageFunction: unknown, arg?: Record<string, unknown>) => {
      const script = pages[new URL(current).pathname];
      if (arg && typeof arg === "object" && "selector" in arg && "expected" in arg) return script?.editValue === true;
      if (arg && typeof arg === "object" && "targetUrl" in arg) { publicLinkReads.push(current); return script?.publicLink ?? null; }
      return script?.snapshot ?? page([]);
    }),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
  };
  const context = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    cookies: vi.fn(async () => []),
    newPage: vi.fn(async () => pageObject),
    storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
  };
  const release = vi.fn(async () => undefined);
  const pool = { acquireContext: vi.fn(async (_contextOptions?: unknown) => ({ context, browserId: 1, markBrowserError: vi.fn(), release })) };
  return { pool, context, preflight: { assertAllowed: vi.fn(async (_url: string) => undefined) }, visited, landed, publicLinkReads, release, writes };
}

class DurablyAcceptingReconcileRuntime extends FulfillmentLiveBrowserRuntime {
  protected override readonly discoveredPlacementEffectSettlesDurably = true;
}

function placementReconcileHarness(pages: Record<string, ReconcilePageScript>, options: { settlesDurably?: boolean; storageState?: unknown } = {}) {
  const fixture = reconcileBrowserFixture(pages);
  const repository = repositoryFixture();
  const authStates = {
    save: vi.fn(), remove: vi.fn(),
    load: vi.fn(async () => options.storageState === undefined
      ? null
      : { fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 4, storageState: options.storageState }),
  };
  const Runtime = options.settlesDurably ? DurablyAcceptingReconcileRuntime : FulfillmentLiveBrowserRuntime;
  const runtime = new Runtime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);
  return { fixture, repository, authStates, runtime };
}

function placementReconcileClaim(input: { candidatePublicUrl: string | null; expectedPublicProfileUrl: string | null; accountRoute?: "ACCOUNTLESS" | "EXISTING_ACCOUNT" }) {
  const { hashes: _hashes, ...base } = registrationStateFixture();
  const accountless = (input.accountRoute ?? "ACCOUNTLESS") === "ACCOUNTLESS";
  const body = {
    ...base,
    stage: "PLACING" as const,
    site: { ...base.site, location: { ...base.site.location, path: "/editor" } },
    session: accountless
      ? { contextGeneration: 3, mode: "ANONYMOUS" as const, credentialPath: "NONE" as const, auth: "UNPROVEN" as const, emailVerification: "NOT_REQUIRED" as const }
      : { contextGeneration: 3, mode: "AUTHENTICATED_READONLY" as const, credentialPath: "EXISTING_ACCOUNT" as const, auth: "CLEAN_LOGIN_VERIFIED" as const, emailVerification: "NOT_REQUIRED" as const },
    progress: { ...base.progress, placementPersistence: "UNCERTAIN" as const },
  };
  const prior = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  return {
    ...claim(),
    claim: { ...claim().claim, kind: "RECONCILE" },
    current: { pendingReconciliation: "PLACEMENT_WRITE", latestPageState: prior, accountRoute: input.accountRoute ?? "ACCOUNTLESS", candidatePublicUrl: input.candidatePublicUrl },
    execution: {
      ...claim().execution,
      accountRouteKind: accountless ? "ACCOUNTLESS" as const : "EXISTING_CREDENTIAL" as const,
      ...(accountless ? {} : { existingCredentialRef: "credential-1", credential: { credentialId: "credential-1" }, authStateRef: "fulfillment_auth_prior" }),
      placementHint: { preferredEditUrl: "https://site.test/editor", expectedPublicProfileUrl: input.expectedPublicProfileUrl },
    },
  };
}

function expectNoReconciliationWrites(harness: ReturnType<typeof placementReconcileHarness>, options: { sessionLoaded?: boolean } = {}) {
  for (const [name, spy] of Object.entries(harness.fixture.writes)) expect(spy, name).not.toHaveBeenCalled();
  expect(harness.repository.admit).not.toHaveBeenCalled();
  expect(harness.repository.plan).not.toHaveBeenCalled();
  expect(harness.repository.verify).not.toHaveBeenCalled();
  if (!options.sessionLoaded) expect(harness.authStates.load).not.toHaveBeenCalled();
  expect(harness.authStates.save).not.toHaveBeenCalled();
  expect(harness.authStates.remove).not.toHaveBeenCalled();
  for (const url of harness.fixture.visited) expect(new URL(url).origin).toBe("https://site.test");
}

function repositoryFixture() {
  return {
    preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 60_000).toISOString() })),
    plan: vi.fn(async (_workRef: string, input: { pageState: StructuredPageState; planType: TypedExecutionPlan["planType"] }) => ({ plan: input.pageState.blockers.some((blocker) => blocker.code === "CAPTCHA") ? captchaPlan(input.pageState) : strategyPlan(input.pageState) ?? navigationPlan(input.pageState, input.planType) })),
    renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
    bindRegistrationResources: vi.fn(),
    admit: vi.fn(),
    authorizeCaptcha: vi.fn(async () => ({ authorized: true, authorizationRef: "captcha-authorization-1", dispatch: "CREATED", provider: "capmonster", ordinal: 1, maxSolves: 1 })),
    renewCaptchaClaim: vi.fn(async () => ({
      claimExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      advancedCaptchaAuthority: undefined as ReturnType<typeof advancedCaptchaAuthority> | undefined,
    })),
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

type BrowserFixtureOptions = Readonly<{
  /** HTTP status of the final response per pathname (default 200). */
  statuses?: Record<string, number>;
  /** The URL Chromium reports for the FIRST request of a navigation; default: the navigated URL without its fragment,
   * as Chromium reports it (apps/worker evidence 05-d13-url-probe.log). */
  firstRequestUrl?: (navigatedUrl: string) => string;
  /** Runs inside page.goto before it resolves; a throw fails the navigation. */
  onGoto?: (navigatedUrl: string) => void | Promise<void>;
  /** The server-side redirect hops after the first request of a navigation, the last being the final URL (wave 5b:
   * the observer reads every hop through response.request().redirectedFrom()). */
  redirectChain?: (navigatedUrl: string) => ReadonlyArray<string> | undefined;
  /** The context's cookie jar (C1, LEAD DECISIONS 14.3 item 1b): it starts as `initialStorageCookies`, each navigation
   * replaces it with `storageCookies(navigatedUrl, jar)`, and context.storageState() returns a copy. Default: no cookies,
   * as before. */
  initialStorageCookies?: ReadonlyArray<FixtureCookie>;
  storageCookies?: (navigatedUrl: string, jar: ReadonlyArray<FixtureCookie>) => ReadonlyArray<FixtureCookie>;
}>;
type FixtureCookie = Readonly<{ name: string; value: string; domain: string; path: string; expires?: number; httpOnly?: boolean; secure?: boolean; sameSite?: "Lax" | "Strict" | "None" }>;

function withoutFragment(value: string) { const url = new URL(value); url.hash = ""; return url.href; }

function browserFixture(pages: Record<string, unknown>, redirectTo?: string, interceptedRedirectTo?: string, initialCookies: Array<unknown> = [], options: BrowserFixtureOptions = {}) {
  let current = "https://site.test/";
  let jar: ReadonlyArray<FixtureCookie> = [...(options.initialStorageCookies ?? [])];
  let routeHandler: ((route: any) => Promise<void>) | undefined;
  const visited: string[] = [];
  const pageObject = {
    addInitScript: vi.fn(async () => undefined),
    // on/off are recorders only: no event is ever emitted (REG-W5-R0-03 checks that every listener added is removed).
    on: vi.fn(),
    off: vi.fn(),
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
      await options.onGoto?.(url);
      const chain = options.redirectChain?.(url) ?? [];
      current = chain.at(-1) ?? redirectTo ?? new URL(url).href;
      visited.push(new URL(current).pathname);
      if (options.storageCookies) jar = [...options.storageCookies(url, jar)];
      const first = { url: () => options.firstRequestUrl?.(url) ?? withoutFragment(url), redirectedFrom: () => null };
      type FixtureRequest = { url: () => string; redirectedFrom: () => FixtureRequest | null };
      let final: FixtureRequest = redirectTo && !chain.length ? { url: () => withoutFragment(redirectTo), redirectedFrom: () => first } : first;
      for (const hop of chain) { const previous = final; final = { url: () => withoutFragment(hop), redirectedFrom: () => previous }; }
      return { status: () => options.statuses?.[new URL(current).pathname] ?? 200, request: () => final };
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
    storageState: vi.fn(async () => ({ cookies: jar.map((cookie) => ({ ...cookie })), origins: [] })),
  };
  const release = vi.fn(async () => undefined);
  const pool = { acquireContext: vi.fn(async () => ({ context, browserId: 1, markBrowserError: vi.fn(), release })) };
  return { pool, preflight: { assertAllowed: vi.fn(async () => undefined) }, visited, release, goto: pageObject.goto, page: pageObject, context };
}

function verifyEmailClaim() {
  const prior = registrationStateFixture();
  return {
    ...claim(), claim: { ...claim().claim, kind: "VERIFY_EMAIL", fulfillmentRef: "fulfillment:123" },
    current: { latestPageState: prior, authStateRef: "fulfillment_auth_prior", mailboxLeaseRef: "mailbox-1" },
    execution: { ...claim().execution, authStateRef: "fulfillment_auth_prior", credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@site.test", credentialSecretRef: "credential-ref", emailSecretRef: "email-ref", loginIdentifier: "user" } },
  };
}

function registrationStateFixture() {
  const body = { schemaVersion: "structured-page-state/v1" as const, observationId: "prior-observation", capturedAt: "2026-08-18T05:00:00.000Z", site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https" as const, origin: "https://site.test", path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] } }, stage: "VERIFYING_EMAIL" as const, page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] }, session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "LINK_AVAILABLE" as const }, surfaces: [], controls: [], actions: [], blockers: [], progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION" as const, placementPersistence: "NOT_STARTED" as const }, evidence: [] };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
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

function advancedCaptchaAuthority(loaded: ReturnType<typeof claim>, workerId: string, maxSolves = 1, expiresAt = new Date(Date.now() + 60_000).toISOString()) {
  return {
    schemaVersion: "fulfillment-advanced-captcha-authority/v1",
    authorityRef: `candidate-draft:candidate_123:${"a".repeat(64)}`,
    runId: loaded.claim.runId,
    workRef: loaded.claim.workRef,
    fulfillmentRef: loaded.claim.fulfillmentRef,
    conveyorAttemptId: loaded.execution.conveyorAttemptId,
    workerId,
    claimAttempt: loaded.claim.claimAttempt,
    leaseGeneration: loaded.execution.leaseGeneration,
    expiresAt,
    maxSolves,
  } as const;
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

function link(href: string, label: string) { return { href: `https://site.test${href}`, label }; }

function page(links: Array<ReturnType<typeof link>>) {
  return { frameworkHints: [], dialogs: [], forms: [], looseControls: [], links, captchaPresent: false };
}

function captchaPage(links: Array<ReturnType<typeof link>>) {
  return { ...page(links), captchaPresent: true };
}

function captchaArtifact(artifactKind: "turnstile") {
  return {
    schemaVersion: "captcha-challenge-artifact/v1" as const,
    artifactKind,
    bindingHash: `sha256:${"a".repeat(64)}` as const,
    snapshot: {
      schemaVersion: "captcha-challenge-snapshot/v1" as const,
      challengeHash: `sha256:${"b".repeat(64)}` as const,
      realm: "main" as const,
      render: "token" as const,
      imageCount: 0,
    },
  };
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

function restateRegistrationReady(observed: StructuredPageState) {
  const { hashes: _hashes, ...durableBody } = observed;
  const durable = {
    ...durableBody,
    progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const },
  };
  return { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
}

function accountlessPlacementPage() {
  const control = (type: string, name: string, label: string) => ({
    tag: type === "submit" ? "button" : "input", type, role: "", autocomplete: "", name, label,
    required: type !== "submit", disabled: false, checked: null, readonly: false, hasValue: false, aria: {},
  });
  return {
    frameworkHints: [], dialogs: [], links: [], captchaPresent: false, looseControls: [],
    forms: [{ method: "post", action: "/editor", controls: [control("url", "website", "Website"), control("submit", "publish", "Publish")] }],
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
 * locator that has no evaluate.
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

function loginPage() {
  const raw = registrationPage();
  return { ...raw, forms: [{ method: "post", action: "/login", controls: [
    { tag: "input", type: "text", role: "", autocomplete: "username", name: "login", label: "Username", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
    { tag: "input", type: "password", role: "", autocomplete: "current-password", name: "password", label: "Password", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
    { tag: "button", type: "submit", role: "button", autocomplete: "", name: "submit", label: "Log in", required: false, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} },
  ] }] };
}

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024 baseline (worker side of chain link 5).
 *
 * The API admits a mutation only on evidence observed within 60 s of admission
 * (apps/api/src/platform/platform-mutation-admission.ts:144-145, CURRENT_DISPATCH_EVIDENCE_STALE). On
 * 6bc1b50 the worker binds the mailbox magic link to the DURABLE prior page state -- the observation made
 * when registration finished, before the mail wait (fulfillment-live-browser-runtime.ts:713, :733) -- and
 * bindWorkerMagicLinkVerificationAction keeps that observation's observationId and capturedAt
 * (browser-structured-page-state.ts:402-443). Whenever the confirmation mail takes longer than about a
 * minute to arrive, the admit request is therefore stale and refused, on every route.
 */
describe("candidate-route e-mail confirmation, worker magic-link binding (VERIFLOW-EMAIL-CONFIRMATION-20261024 baseline)", () => {
  function magicLinkHarness() {
    // Wave 5b: a candidate landing is an authenticated account surface that states the bound e-mail is confirmed.
    const tokenPage = { ...registrationPage(), text: "Profile settings\nEmail address confirmed.\nEmail address user@site.test confirmed.\nLogout", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: true, loginForm: false, links: [link("/verify/runtime-secret/continue", "Continue")] };
    tokenPage.forms[0]!.action = "/verify/runtime-secret/commit";
    // C1 (LEAD DECISIONS 14.3 item 1b): the link signs the browser in (a new session cookie), as the loopback fixture's
    // /verify does.
    const session: FixtureCookie = { name: "site_session", value: "fixture-session-after-verify", domain: "site.test", path: "/" };
    const fixture = browserFixture({ "/verify/runtime-secret": tokenPage }, undefined, undefined, [], { storageCookies: (navigated, jar) => new URL(navigated).pathname === "/" ? jar : [...jar, session] });
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn(async () => ({ kind: "URL", artifactId: "artifact-1", url: "https://site.test/verify/runtime-secret?token=runtime-secret", route: "CANDIDATE" }));
    repository.consumeVerification = vi.fn(async () => ({ artifactRef: "artifact-1", consumed: true }));
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);
    return { fixture, repository, runtime, loaded: verifyEmailClaim() };
  }

  it("[repro] binds the mailbox magic link to a fresh observation, so the evidence it sends to admission is current", async () => {
    const harness = magicLinkHarness();
    const prior = harness.loaded.current.latestPageState;
    let admittedAt = 0;
    harness.repository.admit.mockImplementation(async () => {
      admittedAt = Date.now();
      return { mutationIntentRef: "verification-mutation-1", operation: "EMAIL_VERIFICATION_SUBMIT" };
    });

    await expect(harness.runtime.execute(harness.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: "artifact-1" });
    const request = harness.repository.admit.mock.calls[0]![1] as { pageState: StructuredPageState; verificationValue?: string };
    // 6bc1b50: the request carries the prior observation (capturedAt 2026-08-18T05:00:00.000Z, the
    // registration-time page), which the API refuses as CURRENT_DISPATCH_EVIDENCE_STALE.
    expect(admittedAt - Date.parse(request.pageState.capturedAt)).toBeLessThanOrEqual(60_000);
    expect(request.pageState.observationId).not.toBe(prior.observationId);
    // Changed on purpose (design 4.2/4.5, LEAD DECISIONS: the value travels only in the transient admit body, where
    // the binder recomputes the artifact id from it). It is in verificationValue and nowhere else in the request:
    // the page state the API persists, and every other field, still never carry it.
    const { verificationValue, ...persistable } = request;
    expect(verificationValue).toBe("https://site.test/verify/runtime-secret?token=runtime-secret");
    expect(JSON.stringify(persistable)).not.toContain("runtime-secret");
  });

  it("[guard] a refused magic-link admission neither consumes the artifact nor follows the link", async () => {
    const harness = magicLinkHarness();
    harness.repository.admit.mockRejectedValue(new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED", 409));

    const outcome = await harness.runtime.execute(harness.loaded, "worker-1").then((fact) => ({ fact }), (error: unknown) => ({ error: String(error) }));
    expect(harness.repository.admit).toHaveBeenCalledOnce();
    expect(harness.repository.consumeVerification).not.toHaveBeenCalled();
    expect(harness.fixture.visited).not.toContain("/verify/runtime-secret");
    expect(JSON.stringify(outcome)).not.toContain("runtime-secret");
  });
});

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024, partition P4 (design section 4.5; LEAD DECISIONS D6, D8, D13, D15, D18).
 * Worker side of the mailbox magic link: a fresh anchor at the site root, the action bound to that observation and
 * to the issued artifact, the transient value sent only on admit, the navigation bound to the admitted link, and
 * the effect proven by a before/after transition. Synthetic fixture identities and tokens only.
 */
describe("e-mail confirmation, worker verification binding (P4)", () => {
  const ARTIFACT = "a1b2c3d4e5f6a7b8c9d0e1f2";
  const LINK = "https://site.test/verify/fixture-token-alpha?token=fixture-token-alpha";
  const TOKEN = "fixture-token-alpha";

  function verifiedLandingPage(text = "Your email address has been verified") {
    const landing = { ...registrationPage(), text, codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, links: [link("/verify/fixture-token-alpha/continue", "Continue")] };
    landing.forms[0]!.action = "/verify/fixture-token-alpha/commit";
    return landing;
  }

  // Wave 5b (LEAD DECISIONS section 14, 14.1): the CANDIDATE landing that completes is an authenticated account surface
  // (a logout control, no login form) whose one line states that the bound e-mail (verifyEmailClaim's
  // credential.email) is confirmed. It mirrors the loopback fixture's profile, legacy marker line included.
  const ACCOUNT_EMAIL = "user@site.test";
  const ACCOUNT_STATUS = `Email address ${ACCOUNT_EMAIL} confirmed.`;
  function accountLandingPage(text = `Profile settings\nEmail address confirmed.\n${ACCOUNT_STATUS}\nView profile\nLogout`) {
    return { ...verifiedLandingPage(text), logoutControl: true, loginForm: false };
  }

  function priorAt(path: string, surfaces: StructuredPageState["surfaces"] = []) {
    const { hashes: _hashes, ...base } = registrationStateFixture();
    const body = { ...base, site: { ...base.site, location: { ...base.site.location, path } }, surfaces };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) } as StructuredPageState;
  }

  function phoneBlockerPage() {
    const control = (type: string, name: string, label: string, required: boolean) => ({ tag: type === "submit" ? "button" : "input", type, role: "", autocomplete: "", name, label, required, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} });
    return { frameworkHints: [], dialogs: [], links: [], captchaPresent: false, looseControls: [], forms: [{ method: "post", action: "/contact", controls: [control("tel", "phone", "Mobile number", true), control("submit", "submit", "Continue", false)] }] };
  }

  // C1 (LEAD DECISIONS 14.3 item 1b): by default the dispatched link sets the site's session cookie, as the loopback
  // fixture's /verify does, so each case below exercises the rule it names. `cookies: "none"` keeps the jar unchanged.
  const SESSION_COOKIE: FixtureCookie = { name: "site_session", value: "fixture-session-after-verify", domain: "site.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" };
  const setsSessionOnLink = (navigatedUrl: string, jar: ReadonlyArray<FixtureCookie>) => new URL(navigatedUrl).pathname === "/" ? jar : [...jar.filter((cookie) => cookie.name !== SESSION_COOKIE.name), SESSION_COOKIE];
  function harness(input: { url?: string; pages?: Record<string, unknown>; prior?: StructuredPageState; options?: BrowserFixtureOptions; artifact?: unknown; cookies?: "none" } = {}) {
    const url = input.url ?? LINK;
    const options: BrowserFixtureOptions = { ...(input.cookies === "none" ? {} : { storageCookies: setsSessionOnLink }), ...input.options };
    const fixture = browserFixture({ [new URL(url).pathname]: accountLandingPage(), ...input.pages }, undefined, undefined, [], options);
    const repository = repositoryFixture();
    repository.waitForVerification = vi.fn(async () => input.artifact ?? { kind: "URL", artifactId: ARTIFACT, url, route: "CANDIDATE" });
    repository.consumeVerification = vi.fn(async () => ({ artifactRef: ARTIFACT, consumed: true }));
    repository.admit.mockImplementation(async () => ({ mutationIntentRef: "verification-mutation-1", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-1", selectedActionId: "action-1" }));
    const authStates = {
      load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
      save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
    };
    const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repository as never, fixture.preflight as never, undefined, authStates as never);
    const loaded = verifyEmailClaim();
    if (input.prior) (loaded.current as { latestPageState: StructuredPageState }).latestPageState = input.prior;
    return { fixture, repository, authStates, runtime, loaded, url };
  }

  function admitRequest(h: ReturnType<typeof harness>) {
    return h.repository.admit.mock.calls[0]![1] as { workerId: string; selectedActionId: string; pageState: StructuredPageState; verificationArtifactRef?: string; verificationValue?: string };
  }

  it("re-observes a fresh anchor at the site root and never re-requests the verification page (D15)", async () => {
    const h = harness();
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
    // The prior page is the post-registration "/verify" page; only the root and then the link itself are requested.
    expect(h.fixture.visited).toEqual(["/", "/verify/fixture-token-alpha"]);
  });

  it.each([
    ["a registration page", "/signup"],
    ["a verification page", "/email/verify"],
  ])("never re-requests %s the run observed before the mail wait (D15)", async (_label, path) => {
    const h = harness({ prior: priorAt(path) });
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
    expect(h.fixture.visited).toEqual(["/", "/verify/fixture-token-alpha"]);
    expect(h.fixture.visited).not.toContain(path);
  });

  it("binds the admitted action to the fresh anchor observation and the issued artifact, and sends the issued value", async () => {
    const h = harness();
    const startedAt = Date.now();
    await h.runtime.execute(h.loaded, "worker-1");
    const request = admitRequest(h);
    const identity = mailboxMagicLinkVerificationIdentity(ARTIFACT);
    expect(request.selectedActionId).toBe(identity.actionId);
    expect(request.verificationArtifactRef).toBe(ARTIFACT);
    expect(request.verificationValue).toBe(LINK);
    expect(request.pageState).toMatchObject({ stage: "VERIFYING_EMAIL", session: { emailVerification: "LINK_AVAILABLE" }, site: { location: { path: "/" } } });
    expect(Date.parse(request.pageState.capturedAt)).toBeGreaterThanOrEqual(startedAt - 1_000);
    expect(request.pageState.observationId).not.toBe(registrationStateFixture().observationId);
    expect(request.pageState.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")).toEqual([
      expect.objectContaining({ actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef, navigation: expect.objectContaining({ path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH }) }),
    ]);
    expect(JSON.stringify(request.pageState)).not.toContain(TOKEN);
    // Admission precedes consume, and consume precedes the navigation to the link.
    expect(h.repository.admit.mock.invocationCallOrder[0]!).toBeLessThan(h.repository.consumeVerification.mock.invocationCallOrder[0]!);
  });

  it("stops before admission when the fresh anchor shows a blocker", async () => {
    const h = harness({ pages: { "/": phoneBlockerPage() } });
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email_verification_blocked:phone" });
    expect(h.repository.admit).not.toHaveBeenCalled();
    expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    expect(h.fixture.visited).toEqual(["/"]);
  });

  it.each([
    ["another origin", "https://elsewhere.test/verify?token=fixture-token-alpha"],
    ["credentials in the link", "https://user:pass@site.test/verify?token=fixture-token-alpha"],
    ["plain http", "http://site.test/verify?token=fixture-token-alpha"],
  ])("refuses a link with %s before it opens a browser", async (_label, url) => {
    const h = harness({ url });
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_magic_link_scope_invalid" });
    expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
    expect(h.repository.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("binds a fragment-bearing link: Chromium requests it without the fragment (D13)", async () => {
    const url = `${LINK}#welcome`;
    const h = harness({ url });
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
    expect(admitRequest(h).verificationValue).toBe(url);
    expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
  });

  it("binds a link whose characters the browser re-encodes, and still admits the value exactly as issued (D13)", async () => {
    const url = "https://site.test/vérify/café?token=it's a|b{c}β";
    const h = harness({ url, options: { firstRequestUrl: (navigated) => withoutFragment(new URL(navigated).href) } });
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
    expect(admitRequest(h).verificationValue).toBe(url);
    expect(h.fixture.visited).toEqual(["/", "/v%C3%A9rify/caf%C3%A9"]);
  });

  it("does not count a navigation whose redirect chain does not start at the admitted link", async () => {
    const h = harness({ options: { firstRequestUrl: (navigated) => new URL(navigated).pathname === "/" ? withoutFragment(navigated) : "https://site.test/other?token=other" } });
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:navigation_unbound" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it.each([404, 410, 302, 500])("never reads a final status %s as a completed verification", async (status) => {
    const h = harness({ options: { statuses: { "/verify/fixture-token-alpha": status } } });
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:final_status_not_ok" });
  });

  it("does not take a completion statement that was already on the anchor as proof (KNOWN rule)", async () => {
    // Wave 5b: the legacy before/after rule is the KNOWN route's; the CANDIDATE counterpart follows.
    const h = harness({ artifact: { kind: "URL", artifactId: ARTIFACT, url: LINK, route: "KNOWN" }, pages: { "/": { ...page([]), text: "Your email address has been verified" }, "/verify/fixture-token-alpha": verifiedLandingPage() } });
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:effect_unproven" });
  });

  it("does not take the bound status line that was already on the anchor as proof (CANDIDATE, A6)", async () => {
    const h = harness({ pages: { "/": { ...page([]), text: ACCOUNT_STATUS } } });
    const result = await h.runtime.execute(h.loaded, "worker-1");
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:account_status_unproven" });
  });

  it("reports a rejected link as uncertain, not completed", async () => {
    const h = harness({ pages: { "/verify/fixture-token-alpha": { ...verifiedLandingPage("This verification link has expired.") } } });
    await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:rejected" });
  });

  // Repair round 1, review finding F1: a landing page that reports the completion and goes on with the next step is a
  // completed verification on a KNOWN route; a consumed link must not end INDETERMINATE because of the next step's words.
  // Wave 5b (LEAD DECISIONS section 14): only on a route the mail wait states as exactly KNOWN. The candidate-route
  // variant of this table moved below, where generic text alone never completes.
  describe.each([
    ["a KNOWN route (both shapes admitted)", ["MAGIC_LINK", "OTP"]],
    ["a KNOWN route that states no admitted shapes", undefined],
  ])("a landing page whose completion statement goes on with the next step, on %s", (_route, admittedShapes) => {
    it.each([
      "Your account has been activated, you can now log in.",
      "Thanks, your email address has been verified and your account is ready to use.",
      "Email verified successfully - you can now sign in",
      "Your e-mail is confirmed, go to your profile",
      "Ваш аккаунт успешно активирован, теперь вы можете войти",
    ])("completes on %s", async (text) => {
      const artifact = { kind: "URL", artifactId: ARTIFACT, url: LINK, route: "KNOWN", ...(admittedShapes ? { admittedShapes } : {}) };
      const h = harness({ artifact, pages: { "/verify/fixture-token-alpha": verifiedLandingPage(text) } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-1", artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED" }, progress: { businessCheckpoint: "EMAIL_VERIFIED" } } });
      expect(h.fixture.visited).toEqual(["/", "/verify/fixture-token-alpha"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("still does not complete on a condition clause in front of the success phrase", async () => {
      const artifact = { kind: "URL", artifactId: ARTIFACT, url: LINK, route: "KNOWN", ...(admittedShapes ? { admittedShapes } : {}) };
      const h = harness({ artifact, pages: { "/verify/fixture-token-alpha": verifiedLandingPage("Once you click the link, your account is activated.") } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:effect_unproven" });
    });
  });

  // Wave 5b, stricter on purpose (LEAD DECISIONS section 14; Codex seq 35): on the candidate route the same generic
  // completion statements, even on an authenticated page, are not this account's status. Before wave 5b each of these
  // completed (EMAIL_VERIFICATION_COMPLETED); now each ends uncertain with the fixed account_status_unproven code.
  describe("a landing page whose generic completion statement goes on with the next step, on the candidate route (MAGIC_LINK admitted)", () => {
    it.each([
      "Your account has been activated, you can now log in.",
      "Thanks, your email address has been verified and your account is ready to use.",
      "Email verified successfully - you can now sign in",
      "Your e-mail is confirmed, go to your profile",
      "Ваш аккаунт успешно активирован, теперь вы можете войти",
    ])("does not complete on %s, with or without a logout control", async (text) => {
      for (const logoutControl of [false, true]) {
        const artifact = { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" };
        const h = harness({ artifact, pages: { "/verify/fixture-token-alpha": { ...verifiedLandingPage(text), logoutControl, loginForm: false } } });
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:account_status_unproven", pageState: { session: { emailVerification: "PENDING" }, progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } } });
        expect(h.fixture.visited).toEqual(["/", "/verify/fixture-token-alpha"]);
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      }
    });

    it("still does not complete on a condition clause in front of the success phrase", async () => {
      const artifact = { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" };
      const h = harness({ artifact, pages: { "/verify/fixture-token-alpha": verifiedLandingPage("Once you click the link, your account is activated.") } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:effect_unproven" });
    });
  });

  it("stores the result observation at the redacted location with no query keys", async () => {
    const h = harness();
    const result = await h.runtime.execute(h.loaded, "worker-1") as { pageState: StructuredPageState };
    expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", pageState: { stage: "VERIFYING_EMAIL", session: { emailVerification: "VERIFIED" }, progress: { businessCheckpoint: "EMAIL_VERIFIED" } } });
    expect(result.pageState.site.location).toMatchObject({ path: MAILBOX_MAGIC_LINK_RESULT_PATH, queryKeys: [] });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  describe("main-frame guard (VERIFY_EMAIL only, LEAD DECISIONS A6)", () => {
    function pageOf(h: ReturnType<typeof harness>) { return guardDouble.install.mock.calls[0]?.[1] as object | undefined; }

    it("installs the guard on the VERIFY_EMAIL page before any navigation, for the canonical origin", async () => {
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(guardDouble.install).toHaveBeenCalledOnce();
      expect(guardDouble.install.mock.calls[0]![2]).toMatchObject({ canonicalOrigin: "https://site.test", assertAllowed: expect.any(Function), onBlocked: expect.any(Function) });
      expect("requestPolicy" in (guardDouble.install.mock.calls[0]![2] as object)).toBe(true);
      expect(guardDouble.install.mock.invocationCallOrder[0]!).toBeLessThan(h.fixture.goto.mock.invocationCallOrder[0]!);
      expect(pageOf(h)).toBeDefined();
    });

    it("navigates nothing and admits nothing when the required guard cannot be installed", async () => {
      guardDouble.failInstall = new Error("MAIN_FRAME_GUARD_NOT_IMPLEMENTED");
      const h = harness();
      const outcome = await h.runtime.execute(h.loaded, "worker-1").then((fact) => ({ fact }), (error: unknown) => ({ error }));
      expect(outcome).toMatchObject({ error: { name: "FulfillmentRuntimeTransientError" } });
      expect(h.fixture.goto).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    });

    it("refuses every navigation of a VERIFY_EMAIL page whose guard is no longer live", async () => {
      const h = harness();
      guardDouble.install.mockImplementationOnce((_context: unknown, page: object) => {
        queueMicrotask(() => { const guard = guardDouble.guards.get(page); if (guard) guard.failed = true; });
      });
      const outcome = await h.runtime.execute(h.loaded, "worker-1").then((fact) => ({ fact }), (error: unknown) => ({ error }));
      expect(outcome).toMatchObject({ error: { name: "FulfillmentRuntimeTransientError" } });
      expect(h.fixture.goto).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    // Preflight (robots, DNS) runs between the worker's guard check and the GET, and can take a while: a guard lost
    // meanwhile must still stop that GET, also while its page has not closed yet (real-browser cases in
    // fulfillment-live-browser-runtime.guard.browser.test.ts).
    it("never requests the anchor when its guard is lost while the anchor's preflight runs", async () => {
      const h = harness();
      vi.mocked(h.fixture.preflight.assertAllowed).mockImplementation((async (url: string) => {
        if (url === "https://site.test/") guardDouble.guards.get(pageOf(h)!)!.failed = true;
      }) as never);
      const outcome = await h.runtime.execute(h.loaded, "worker-1").then((fact) => ({ fact }), (error: unknown) => ({ error }));
      expect(outcome).toMatchObject({ error: { name: "FulfillmentRuntimeTransientError" } });
      expect(h.fixture.goto).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    it("never requests the link when its guard is lost while the link's preflight runs after consume: uncertain", async () => {
      const h = harness();
      vi.mocked(h.fixture.preflight.assertAllowed).mockImplementation((async (url: string) => {
        if (url === h.url && h.repository.consumeVerification.mock.calls.length > 0) guardDouble.guards.get(pageOf(h)!)!.failed = true;
      }) as never);
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:navigation_guard_failed" });
      expect(h.fixture.visited).toEqual(["/"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("refuses a guarded anchor whose final URL carries credentials, before admission", async () => {
      const fixture = browserFixture({}, "https://user:pass@site.test/");
      const h = harness();
      const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, h.repository as never, fixture.preflight as never, undefined, h.authStates as never);
      await expect(runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "POLICY", diagnosticRef: "browser:fulfillment_navigation_redirect_invalid" });
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    it("does not install the guard for other work kinds", async () => {
      const fixture = browserFixture({ "/": page([link("/signup", "Create account")]), "/signup": registrationPage() });
      const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never);
      const loaded = claim();
      await runtime.exploreGoal(loaded, "worker-1").catch(() => undefined);
      expect(fixture.goto).toHaveBeenCalled();
      expect(guardDouble.install).not.toHaveBeenCalled();
    });
  });

  describe("deterministic refusals of the mail wait and of admission (D6, explicit shared list)", () => {
    function apiRefusal(operation: "verification-artifact" | "admit" | "verification-consumed", code: string) {
      return new PlacementFulfillmentApiError(operation, "DETERMINISTIC", `API_409:${code}`, 409);
    }

    it.each([
      ["EMAIL_VERIFICATION_RESERVATION_ENDED", "email-verification-mail-timeout:verification_reservation_ended"],
      ["EMAIL_VERIFICATION_RESERVATION_INVALID", "email-verification-mail:email_verification_reservation_invalid"],
      ["EMAIL_VERIFICATION_MAIL_AMBIGUOUS", "email-verification-mail:ambiguous"],
      ["EMAIL_VERIFICATION_MAIL_REJECTED", "email-verification-mail:rejected"],
      ["VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED", "email-verification-admission:vnext_candidate_email_verification_not_declared"],
      ["VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED", "email-verification-admission:vnext_candidate_email_verification_shape_unsupported"],
      ["VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN", "email-verification-admission:vnext_adapter_email_verification_not_proven"],
    ])("stops for good, opening nothing, when the mail wait answers %s", async (code, diagnosticRef) => {
      const h = harness();
      h.repository.waitForVerification = vi.fn(async () => { throw apiRefusal("verification-artifact", code); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef, pageState: { observationId: registrationStateFixture().observationId } });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    });

    it.each([
      ["a code outside the list", "EMAIL_VERIFICATION_CLAIM_STALE"],
      ["a consume-only code", "EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED"],
    ])("keeps %s from the mail wait on its existing retry path", async (_label, code) => {
      const h = harness();
      h.repository.waitForVerification = vi.fn(async () => { throw apiRefusal("verification-artifact", code); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).rejects.toMatchObject({ name: "PlacementFulfillmentApiError", code: `API_409:${code}` });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
    });

    it("keeps a transport failure of the mail wait transient", async () => {
      const h = harness();
      h.repository.waitForVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-artifact", "TRANSIENT", "API_503:SERVICE_UNAVAILABLE", 503); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).rejects.toMatchObject({ name: "PlacementFulfillmentApiError", failureClass: "TRANSIENT" });
    });

    it.each([...EMAIL_VERIFICATION_TERMINAL_CODES])("settles an admission refusal %s as a final stop that consumes and follows nothing", async (code) => {
      const h = harness();
      h.repository.admit.mockRejectedValue(apiRefusal("admit", code));
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: `email-verification-admission:${code.toLowerCase()}` });
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual(["/"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("keeps an admission refusal outside the list on its existing path", async () => {
      const h = harness();
      h.repository.admit.mockRejectedValue(apiRefusal("admit", "CURRENT_DISPATCH_EVIDENCE_STALE"));
      await expect(h.runtime.execute(h.loaded, "worker-1")).rejects.toMatchObject({ name: "PlacementFulfillmentApiError" });
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual(["/"]);
    });

    // Read compatibility (served adapter rows): a KNOWN adapter whose stored declaration did not prove the shape is
    // refused at admission; the worker settles it as a truthful final stop, never a retry, before any consume.
    it("settles a KNOWN magic-link admission refused VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN as a final stop (no retry, nothing consumed)", async () => {
      const h = harness({ artifact: { kind: "URL", artifactId: ARTIFACT, url: LINK, route: "KNOWN" } });
      h.repository.admit.mockRejectedValue(apiRefusal("admit", "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN"));
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_adapter_email_verification_not_proven" });
      expect(h.repository.admit).toHaveBeenCalledOnce();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual(["/"]);
    });

    /**
     * PG-W5-R1-01: the durable layer's settlement fence (EMAIL_VERIFICATION_WORK_ALREADY_SETTLED, c86022e) is not a
     * terminal code. On the wait and on admission it stays on the existing retry path (nothing opened, admitted,
     * consumed or navigated); on consume it settles the admitted intent as not dispatched with the fixed consume code
     * and navigates nothing. No new fact is claimed for that work; the retry's claim answers COMPLETED.
     */
    it("keeps the settlement fence EMAIL_VERIFICATION_WORK_ALREADY_SETTLED off the final stops: the wait and admission rethrow, consume settles nothing dispatched", async () => {
      const code = "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED";
      const waited = harness();
      waited.repository.waitForVerification = vi.fn(async () => { throw apiRefusal("verification-artifact", code); });
      await expect(waited.runtime.execute(waited.loaded, "worker-1")).rejects.toMatchObject({ name: "PlacementFulfillmentApiError", code: `API_409:${code}` });
      expect(waited.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(waited.repository.admit).not.toHaveBeenCalled();
      const admitted = harness();
      admitted.repository.admit.mockRejectedValue(apiRefusal("admit", code));
      await expect(admitted.runtime.execute(admitted.loaded, "worker-1")).rejects.toMatchObject({ name: "PlacementFulfillmentApiError", code: `API_409:${code}` });
      expect(admitted.repository.consumeVerification).not.toHaveBeenCalled();
      expect(admitted.fixture.visited).toEqual(["/"]);
      const consumed = harness();
      consumed.repository.consumeVerification = vi.fn(async () => { throw apiRefusal("verification-consumed", code); });
      const result = await consumed.runtime.execute(consumed.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email-verification-consume:failed" });
      expect(consumed.fixture.visited).toEqual(["/"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("a core candidate receiving an OTP mail never fills a code: the wait answers SHAPE_UNSUPPORTED and nothing opens", async () => {
      const h = harness();
      h.repository.waitForVerification = vi.fn(async () => { throw apiRefusal("verification-artifact", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED"); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_shape_unsupported" });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.fixture.goto).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    it.each([
      ["an OTP code the route does not admit", { kind: "OTP", artifactId: ARTIFACT, otp: "482913", admittedShapes: ["MAGIC_LINK"] }],
      ["a magic link the route does not admit", { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["OTP"] }],
      ["any artifact when the route admits nothing", { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: [] }],
    ])("checks %s before any page action or fill (D6)", async (_label, artifact) => {
      const h = harness({ artifact });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_shape_unsupported" });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("482913");
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it.each([
      ["an unknown kind", { kind: "SMS", artifactId: ARTIFACT, code: "482913" }],
      ["a malformed code", { kind: "OTP", artifactId: ARTIFACT, otp: "48-29" }],
      ["a malformed admitted-shape list", { kind: "OTP", artifactId: ARTIFACT, otp: "482913", admittedShapes: "OTP" }],
      ["an unknown admitted shape", { kind: "OTP", artifactId: ARTIFACT, otp: "482913", admittedShapes: ["OTP", "SMS"] }],
    ])("refuses %s before it opens a browser", async (_label, artifact) => {
      const h = harness({ artifact });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_artifact_invalid" });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("482913");
    });

    it("acts on a magic link the route admits", async () => {
      const h = harness({ artifact: { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
    });
  });

  describe("every exit after a successful admit settles the intent (D8)", () => {
    const VERIFY_PATH = "/verify/fixture-token-alpha";
    function onLink(action: () => void | Promise<void>) {
      return { onGoto: async (url: string) => { if (new URL(url).pathname === VERIFY_PATH) await action(); } };
    }
    function liveGuard(h: ReturnType<typeof harness>) { return guardDouble.guards.get(guardDouble.install.mock.calls[0]![1] as object)!; }

    it.each([
      ["refused as not admitted", new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409), "email-verification-consume:email_verification_artifact_not_admitted"],
      ["refused with a code from the terminal list", new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_REUSED", 409), "email-verification-consume:email_verification_artifact_reused"],
      ["lost in transport", new PlacementFulfillmentApiError("verification-consumed", "TRANSIENT", "API_TRANSPORT:PLACEMENT_FULFILLMENT_VERIFICATION_CONSUMED_FAILED", null), "email-verification-consume:failed"],
    ])("settles the intent as not dispatched when consume is %s, and navigates nothing", async (_label, failure, diagnosticRef) => {
      const h = harness();
      h.repository.consumeVerification = vi.fn(async () => { throw failure; });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef });
      expect(h.fixture.visited).toEqual(["/"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("keeps a refused consume not dispatched even when the browser lease fails afterwards", async () => {
      const h = harness();
      h.repository.consumeVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409); });
      h.fixture.release.mockRejectedValueOnce(new Error("browser context close failed"));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", diagnosticRef: "email-verification-consume:email_verification_artifact_not_admitted" });
    });

    it("reports a guard refusal of the link after consume as uncertain, never a policy stop", async () => {
      let h!: ReturnType<typeof harness>;
      h = harness({ options: onLink(() => {
        const guard = liveGuard(h);
        guard.refusals += 1;
        guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID"));
        throw new Error(`page.goto: net::ERR_BLOCKED_BY_CLIENT at ${LINK}`);
      }) });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:navigation_refused" });
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("reports a guard lost during the navigation as uncertain", async () => {
      let h!: ReturnType<typeof harness>;
      h = harness({ options: onLink(() => {
        liveGuard(h).failed = true;
        guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_GUARD_FAILED"));
        throw new Error("page.goto: Target page, context or browser has been closed");
      }) });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:navigation_guard_failed" });
    });

    it("reports a cross-origin navigation the landing page starts after a same-origin verify as uncertain, not completed and not a policy stop", async () => {
      const h = harness({ options: onLink(() => {
        // The verify page loads on the canonical origin, then its script navigates elsewhere; that request is refused.
        guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID"));
      }) });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:navigation_refused" });
    });

    it("names a refusal the browser records just after the interrupted navigation was reported (meta refresh, script)", async () => {
      let h!: ReturnType<typeof harness>;
      h = harness({ options: onLink(() => {
        const guard = liveGuard(h);
        setTimeout(() => {
          guard.refusals += 1;
          guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID"));
        }, 60);
        throw new Error("page.goto: Navigation is interrupted by another navigation");
      }) });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:navigation_refused" });
    });

    it("reports a navigation timeout after consume as uncertain, with a fixed diagnostic", async () => {
      const h = harness({ options: onLink(() => { throw new Error(`page.goto: Timeout 30000ms exceeded. navigating to "${LINK}"`); }) });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:navigation_failed" });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("reports a failure of the browser lease after a consumed link as uncertain, never a retry", async () => {
      const h = harness();
      h.fixture.release.mockRejectedValueOnce(new Error("browser context close failed"));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1" });
    });

    it("stops before admission when the anchor navigation was refused", async () => {
      const h = harness({ options: { onGoto: (url: string) => {
        if (new URL(url).pathname === "/") guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID"));
      } } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "POLICY", diagnosticRef: "browser:fulfillment_navigation_redirect_invalid" });
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    });

    it("stops before admission when preflight refuses the link itself", async () => {
      const h = harness();
      h.fixture.preflight.assertAllowed.mockImplementation((async (url: string) => {
        if (new URL(url).pathname === VERIFY_PATH) throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
      }) as never);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "POLICY" });
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual(["/"]);
    });
  });

  /**
   * REG-W5-R0-03 (LEAD DECISIONS 14.4): the navigation watcher (the A5 URL list) adds a passive "request" listener before
   * the dispatch; every exit, early returns and the catch paths included, removes exactly that listener. Before this
   * repair only the path that read the landing removed it.
   */
  describe("the navigation watcher is removed on every exit (REG-W5-R0-03)", () => {
    const VERIFY_PATH = "/verify/fixture-token-alpha";
    function onLink(action: () => void | Promise<void>) {
      return { onGoto: async (url: string) => { if (new URL(url).pathname === VERIFY_PATH) await action(); } };
    }
    // withPage's captcha resource tracker keeps its own page-lifetime "request" listener; the watcher's is the last one
    // added (right before the dispatch), and it is the only one removed.
    function expectWatcherRemoved(h: ReturnType<typeof harness>) {
      const listeners = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.filter(([event]) => event === "request").map(([, listener]) => listener);
      const added = listeners(h.fixture.page.on);
      expect(added.length).toBeGreaterThan(0);
      expect(listeners(h.fixture.page.off)).toEqual([added.at(-1)]);
    }

    it.each([
      ["a completed verification", () => ({}), "EMAIL_VERIFICATION_COMPLETED", null],
      ["navigation_failed (the GET throws)", () => ({ options: onLink(() => { throw new Error("page.goto: net::ERR_CONNECTION_RESET"); }) }), "MUTATION_DISPATCH_UNCERTAIN", "email_verification:navigation_failed"],
      ["navigation_unbound", () => ({ options: { firstRequestUrl: (navigated: string) => new URL(navigated).pathname === "/" ? withoutFragment(navigated) : "https://site.test/other?token=other" } }), "MUTATION_DISPATCH_UNCERTAIN", "email_verification:navigation_unbound"],
      ["final_status_not_ok", () => ({ options: { statuses: { [VERIFY_PATH]: 500 } } }), "MUTATION_DISPATCH_UNCERTAIN", "email_verification:final_status_not_ok"],
      ["navigation_refused", () => ({ options: onLink(() => { guardDouble.onBlocked!(new BrowserExecutionPreflightError("POLICY_REJECTED", "FULFILLMENT_NAVIGATION_REDIRECT_INVALID")); }) }), "MUTATION_DISPATCH_UNCERTAIN", "email_verification:navigation_refused"],
    ] as const)("on %s", async (_label, input, kind, diagnosticRef) => {
      const h = harness(input() as Parameters<typeof harness>[0]);
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject(diagnosticRef ? { kind, diagnosticRef } : { kind });
      expectWatcherRemoved(h);
    });

    it("on result_observation_failed (the auth-state save after the landing fails)", async () => {
      const h = harness();
      h.authStates.save.mockResolvedValueOnce("fulfillment_auth_saved").mockRejectedValueOnce(new Error("auth-state store unavailable"));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:result_observation_failed" });
      expectWatcherRemoved(h);
    });
  });

  describe("reconciliation never reads or navigates a verification (design 4.5 item 8)", () => {
    function reconcileHarness(operation: string, prior: StructuredPageState, entryPath = "/login") {
      const fixture = browserFixture({ "/": page([]), [prior.site.location.path]: verifiedLandingPage() });
      const authStates = {
        load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 3, storageState: { cookies: [], origins: [] } })),
        save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
      };
      const runtime = new FulfillmentLiveBrowserRuntime(fixture.pool as never, repositoryFixture() as never, fixture.preflight as never, undefined, authStates as never);
      const loaded = {
        ...claim(),
        claim: { ...claim().claim, kind: "RECONCILE", fulfillmentRef: "fulfillment:123" },
        current: { pendingReconciliation: operation, latestPageState: prior, mailboxLeaseRef: "mailbox-1" },
        execution: { ...claim().execution, entryPath, authStateRef: "fulfillment_auth_prior", credential: { credentialId: "credential-1" } },
      };
      return { fixture, authStates, runtime, loaded };
    }

    it("reports an e-mail verification as indeterminate without opening a browser or loading the session", async () => {
      const prior = priorAt(MAILBOX_MAGIC_LINK_NAVIGATION_PATH);
      const h = reconcileHarness("EMAIL_VERIFICATION_SUBMIT", prior);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toEqual({ kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: prior, publicUrl: null });
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.authStates.load).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual([]);
    });

    it("does not read a verified-looking page as a proven verification, whatever page the prior state names", async () => {
      const prior = priorAt("/verify");
      const h = reconcileHarness("EMAIL_VERIFICATION_SUBMIT", prior);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ outcome: "INDETERMINATE" });
      expect(h.fixture.goto).not.toHaveBeenCalled();
    });

    it.each([
      ["REGISTRATION_SUBMIT", MAILBOX_MAGIC_LINK_NAVIGATION_PATH, "/login"],
      ["REGISTRATION_SUBMIT", MAILBOX_MAGIC_LINK_RESULT_PATH, "/login"],
      ["LOGIN_SUBMIT", "/verify", MAILBOX_MAGIC_LINK_RESULT_PATH],
      ["LOGIN_SUBMIT", "/verify", MAILBOX_MAGIC_LINK_NAVIGATION_PATH],
    ])("never navigates to a synthetic magic-link path while reconciling %s (prior %s, entry %s)", async (operation, priorPath, entryPath) => {
      const prior = priorAt(priorPath);
      const h = reconcileHarness(operation, prior, entryPath);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toEqual({ kind: "RECONCILIATION_COMPLETED", operation, outcome: "INDETERMINATE", pageState: prior, publicUrl: null });
      expect(h.fixture.goto).not.toHaveBeenCalled();
    });
  });

  describe("the link stays out of every worker-written surface (D18)", () => {
    const SAVE_KEYS = ["contextGeneration", "credentialRef", "fulfillmentRef", "siteId", "storageState"];

    it("writes only the fixed binding and the browser's own context state to the auth-state store", async () => {
      const h = harness();
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(h.authStates.save).toHaveBeenCalledTimes(2);
      for (const [input] of h.authStates.save.mock.calls as unknown as Array<[Record<string, unknown>]>) {
        expect(Object.keys(input).sort()).toEqual(SAVE_KEYS);
        // storageState is the context's cookies and storage, i.e. site data (the auth-state store is the third
        // persistence surface, D18); this fixture site sets only its session cookie, so nothing the worker wrote names
        // the link.
        expect(JSON.stringify(input)).not.toContain(TOKEN);
        expect(JSON.stringify(input)).not.toContain("/verify/");
      }
    });

    it("keeps a link shown as text on the landing page out of the stored result", async () => {
      const landing = { ...accountLandingPage(), links: [link("/verify/fixture-token-alpha/again", LINK)] };
      const h = harness({ pages: { "/verify/fixture-token-alpha": landing } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it.each([
      ["admission refusal", (h: ReturnType<typeof harness>) => { h.repository.admit.mockRejectedValue(new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", 409)); }],
      ["consume refusal", (h: ReturnType<typeof harness>) => { h.repository.consumeVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409); }); }],
      ["navigation error naming the link", (h: ReturnType<typeof harness>) => { h.fixture.goto.mockImplementation((async (url: string) => { if (url.includes(TOKEN)) throw new Error(`page.goto: net::ERR_CONNECTION_RESET at ${url}`); return { status: () => 200, request: () => ({ url: () => url, redirectedFrom: () => null }) }; }) as never); }],
      ["auth-state store failure after the link", (h: ReturnType<typeof harness>) => { h.authStates.save.mockResolvedValueOnce("fulfillment_auth_saved").mockRejectedValueOnce(new Error(`write failed for ${LINK}`)); }],
    ])("never puts the link into a result or a log line after a %s", async (_label, arrange) => {
      const h = harness();
      arrange(h);
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); }));
      try {
        const outcome = await h.runtime.execute(h.loaded, "worker-1").then((fact) => ({ fact }), (error: unknown) => ({ error: error instanceof Error ? { name: error.name, message: error.message } : String(error) }));
        expect(JSON.stringify(outcome)).not.toContain(TOKEN);
        expect(JSON.stringify(logged)).not.toContain(TOKEN);
        for (const [input] of h.authStates.save.mock.calls as unknown as Array<[unknown]>) expect(JSON.stringify(input)).not.toContain(TOKEN);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  describe("OTP keeps today's order on a KNOWN route, with the same plumbing (A4, D6, D8)", () => {
    const CODE = "482913";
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
    async function otpHarness(options: { afterText?: string; artifact?: unknown; beforeSignals?: Record<string, unknown>; afterSignals?: Record<string, unknown>; sessionCookie?: false } = {}) {
      const order: string[] = [];
      const codeState = await otpState("otp-code-page");
      const filledState = await otpState("otp-code-filled");
      const resultState = await otpState("otp-result");
      const signals = [
        { text: "Enter the code we sent you", codeControl: true, pendingMarker: false, verifiedMarker: false, challenge: false, ...options.beforeSignals },
        { text: options.afterText ?? "Your email address has been verified", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, ...options.afterSignals },
      ];
      const locators = [
        { count: vi.fn(async () => 1), fill: vi.fn(async (_value: string) => { order.push("fill"); }), click: vi.fn(async () => { order.push("unexpected-click"); }) },
        { count: vi.fn(async () => 1), fill: vi.fn(async (_value: string) => { order.push("unexpected-fill"); }), click: vi.fn(async () => { order.push("click"); }) },
      ];
      const page = {
        locator: observedControlLocators(codeState, (index) => locators[index]!),
        evaluate: vi.fn(async () => signals.shift() ?? signals[0]),
        waitForTimeout: vi.fn(async () => undefined),
        waitForLoadState: vi.fn(async () => undefined),
        url: () => "https://site.test/verify",
      };
      guardDouble.guards.set(page, { failed: false, refusals: 0, popupsBlocked: 0 });
      // C1: the submit signs the browser in (a new session cookie) unless the case says it does not.
      const sessionAfterSubmit = { name: "site_session", value: "fixture-session-after-otp", domain: "site.test", path: "/" };
      const context = { storageState: vi.fn(async () => ({ cookies: order.includes("click") && options.sessionCookie !== false ? [sessionAfterSubmit] : [], origins: [] })) };
      const repository = repositoryFixture();
      // Wave 5b: the legacy completion rule is the KNOWN route's; the artifact states it exactly.
      repository.waitForVerification = vi.fn(async () => (options.artifact ?? { kind: "OTP", artifactId: ARTIFACT, otp: CODE, route: "KNOWN" }));
      repository.admit.mockImplementation(async () => { order.push("admit"); return { mutationIntentRef: "verification-mutation-otp", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-otp", selectedActionId: "submit" }; });
      repository.consumeVerification = vi.fn(async () => { order.push("consume"); return { artifactRef: ARTIFACT, consumed: true }; });
      const authStates = {
        load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
        save: vi.fn(async () => "fulfillment_auth_saved"), remove: vi.fn(),
      };
      const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, { assertAllowed: vi.fn(async () => undefined) } as never, undefined, authStates as never);
      const withPage = vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => { order.push(`page:${args[2]?.mainFrameGuard ?? "none"}`); return args[3](page, context, { blockedNavigation: () => null }); }) as never);
      const goto = vi.spyOn(runtime as any, "goto").mockImplementation((async (_page: unknown, url: string) => { order.push(`goto:${new URL(url).pathname}`); return { status: () => 200 }; }) as never);
      vi.spyOn(runtime as any, "prepareCandidateOtpWindow").mockResolvedValue({
        prepare: async () => true, dispatch: async () => { await locators[0]!.fill(CODE); await locators[1]!.click(); },
        clean: async () => true, seal: () => undefined, dispose: () => undefined,
      });
      vi.spyOn(runtime as any, "observe").mockResolvedValueOnce(codeState).mockResolvedValueOnce(filledState).mockResolvedValueOnce(resultState);
      return { order, locators, page, repository, authStates, runtime, withPage, goto, loaded: verifyEmailClaim() };
    }

    it("visits the code page, fills, then admits with the issued code and its artifact ref, consumes and submits", async () => {
      const h = await otpHarness();
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-otp", artifactRef: ARTIFACT });
      expect(h.order).toEqual(["page:REQUIRED", "goto:/verify", "fill", "admit", "consume", "click"]);
      expect(h.locators[0]!.fill).toHaveBeenCalledWith(CODE);
      const request = h.repository.admit.mock.calls[0]![1] as { verificationArtifactRef?: string; verificationValue?: string; pageState: unknown };
      expect(request.verificationArtifactRef).toBe(ARTIFACT);
      expect(request.verificationValue).toBe(CODE);
      expect(JSON.stringify(request.pageState)).not.toContain(CODE);
      expect(JSON.stringify(result)).not.toContain(CODE);
    });

    it("does not verify an OTP page whose success text was not produced by the submit", async () => {
      const h = await otpHarness({ afterText: "Enter the code we sent you" });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:effect_unproven" });
    });

    // Repair round 1, review finding F1: KNOWN OTP keeps completing when the result page goes on with the next step.
    it.each([
      "Your account has been activated, you can now log in.",
      "Thanks, your email address has been verified and your account is ready to use.",
      "Email verified successfully - you can now sign in",
      "Your e-mail is confirmed, go to your profile",
      "Ваш аккаунт успешно активирован, теперь вы можете войти",
    ])("completes when the result page reads %s", async (afterText) => {
      const h = await otpHarness({ afterText });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-otp", artifactRef: ARTIFACT });
      expect(h.order).toEqual(["page:REQUIRED", "goto:/verify", "fill", "admit", "consume", "click"]);
      expect(JSON.stringify(result)).not.toContain(CODE);
    });

    it("completes the same way when the KNOWN route states both admitted shapes", async () => {
      const h = await otpHarness({ afterText: "Your account has been activated, you can now log in." });
      h.repository.waitForVerification = vi.fn(async () => ({ kind: "OTP", artifactId: ARTIFACT, otp: CODE, admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
    });

    it("settles a refused consume as not dispatched and never submits the code", async () => {
      const h = await otpHarness();
      h.repository.consumeVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED", 409); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-otp", diagnosticRef: "email-verification-consume:email_verification_artifact_not_admitted" });
      expect(h.locators[1]!.click).not.toHaveBeenCalled();
    });

    it("reports a submit failure after consume as uncertain with a fixed diagnostic", async () => {
      const h = await otpHarness();
      h.locators[1]!.click.mockRejectedValueOnce(new Error(`click failed while the field held ${CODE}`));
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-otp", diagnosticRef: "email_verification:code_submit_failed" });
      expect(JSON.stringify(result)).not.toContain(CODE);
    });

    it.each([
      ["a submit failure (code_submit_failed)", (h: Awaited<ReturnType<typeof otpHarness>>) => { h.locators[1]!.click.mockRejectedValueOnce(new Error("click failed")); }, "MUTATION_DISPATCH_UNCERTAIN"],
      ["a completed submit", () => undefined, "EMAIL_VERIFICATION_COMPLETED"],
    ] as const)("removes the navigation watcher's listener after %s (REG-W5-R0-03)", async (_label, arrange, kind) => {
      const h = await otpHarness();
      const events = { on: vi.fn(), off: vi.fn(), mainFrame: vi.fn(() => events) };
      Object.assign(h.page, events);
      arrange(h);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind });
      const listeners = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.filter(([event]) => event === "request").map(([, listener]) => listener);
      expect(listeners(events.on)).toHaveLength(1);
      expect(listeners(events.off)).toEqual(listeners(events.on));
    });

    // Repair round 1, review finding F4. The fill is before admission on KNOWN: nothing is admitted, consumed or
    // submitted. Changed on purpose: a failing fill was a final stop (email_verification_code_fill_failed), which ended
    // the run for a transient DOM detach; it is again retryable, as before this mission, but with one fixed code and
    // no message text or cause, because the raw failure's message can carry the code.
    async function fillFailure(arrange: (h: Awaited<ReturnType<typeof otpHarness>>) => void) {
      const h = await otpHarness();
      arrange(h);
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); }));
      try {
        const outcome = await h.runtime.execute(h.loaded, "worker-1").then((fact) => ({ fact, error: undefined }), (error: unknown) => ({ fact: undefined, error }));
        return { h, outcome, logged };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }
    function expectNothingAfterTheFill(h: Awaited<ReturnType<typeof otpHarness>>) {
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.locators[1]!.click).not.toHaveBeenCalled();
      expect(h.authStates.save).not.toHaveBeenCalled();
    }

    it("never puts the code into a diagnostic when the fill fails, admits nothing, and stays retryable", async () => {
      const { h, outcome, logged } = await fillFailure((harness) => { harness.locators[0]!.fill.mockRejectedValueOnce(new Error(`locator.fill: cannot type ${CODE}`)); });
      expect(outcome.fact).toBeUndefined();
      expect(outcome.error).toBeInstanceOf(FulfillmentRuntimeTransientError);
      const error = outcome.error as FulfillmentRuntimeTransientError & { cause?: unknown };
      expect(error.message).toBe("EMAIL_VERIFICATION_RUNTIME:email_verification_code_fill_transient");
      expect(error.cause).toBeUndefined();
      expect(`${error.message}\n${error.stack ?? ""}`).not.toContain(CODE);
      expect(JSON.stringify(logged)).not.toContain(CODE);
      expect(isBrowserInfrastructureError(error)).toBe(false);
      expectNothingAfterTheFill(h);
    });

    it("keeps a fill that failed on a detached element retryable, never a final stop", async () => {
      const { h, outcome } = await fillFailure((harness) => { harness.locators[0]!.fill.mockRejectedValueOnce(new Error("locator.fill: Element is not attached to the DOM")); });
      expect(outcome.fact).toBeUndefined();
      expect(outcome.error).toBeInstanceOf(FulfillmentRuntimeTransientError);
      expect((outcome.error as Error).message).toBe("EMAIL_VERIFICATION_RUNTIME:email_verification_code_fill_transient");
      expectNothingAfterTheFill(h);
    });

    it("still lets the pool retire the browser when the browser itself failed during the fill", async () => {
      const { h, outcome } = await fillFailure((harness) => { harness.locators[0]!.fill.mockRejectedValueOnce(new Error(`locator.fill: Target page, context or browser has been closed while typing ${CODE}`)); });
      expect(outcome.error).toBeInstanceOf(FulfillmentRuntimeTransientError);
      const error = outcome.error as Error;
      expect(error.message).toBe("EMAIL_VERIFICATION_RUNTIME:email_verification_code_fill_transient");
      expect(`${error.message}\n${error.stack ?? ""}`).not.toContain(CODE);
      expect(isBrowserInfrastructureError(error)).toBe(true);
      expectNothingAfterTheFill(h);
    });

    it("keeps today's final stop when the code control is not unique at fill time", async () => {
      const { h, outcome } = await fillFailure((harness) => { harness.locators[0]!.count.mockResolvedValueOnce(2); });
      expect(outcome.error).toBeUndefined();
      expect(outcome.fact).toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email_verification_runtime:current_control_not_unique" });
      expect(h.locators[0]!.fill).not.toHaveBeenCalled();
      expectNothingAfterTheFill(h);
    });

    it("settles an OTP admission refusal as a final stop that never submits", async () => {
      const h = await otpHarness();
      h.repository.admit.mockRejectedValue(new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED", 409));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_shape_unsupported" });
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.locators[1]!.click).not.toHaveBeenCalled();
    });

    it("settles a KNOWN OTP admission refused VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN as a final stop that never submits (read compatibility)", async () => {
      const h = await otpHarness();
      h.repository.admit.mockRejectedValue(new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN", 409));
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_adapter_email_verification_not_proven" });
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.locators[1]!.click).not.toHaveBeenCalled();
    });

    // Wave 5b (LEAD DECISIONS section 14, OTP): the same strict rule gates a CANDIDATE OTP completion. In core a CANDIDATE
    // OTP never reaches the worker (D6: the mail wait refuses it); this stubbed artifact stands for the P8 slice, so the
    // slice cannot complete on generic text. KNOWN OTP keeps the legacy rule (the cases above state route KNOWN).
    describe("a stubbed CANDIDATE OTP artifact is gated by the strict rule (R7)", () => {
      const candidateOtp = { kind: "OTP", artifactId: ARTIFACT, otp: CODE, admittedShapes: ["MAGIC_LINK", "OTP"], route: "CANDIDATE" };
      const accountSurface = { text: "Profile settings\nEmail address user@site.test confirmed.\nLogout", logoutControl: true, loginForm: false };

      it.each(["path", "cookie", "localStorage", "foreign-authority"] as const)("P8 preload refuses %s before context creation or any site request", async source => {
        const h = await otpHarness({ artifact: candidateOtp });
        if (source === "path" || source === "foreign-authority") {
          const prior = h.loaded.current.latestPageState;
          const { hashes, ...body } = prior;
          const changed = { ...body, site: { ...body.site, location: { ...body.site.location, path: source === "path" ? `/verify/${CODE}` : "//other.test/verify" } } };
          h.loaded.current.latestPageState = { ...changed, hashes: computeStructuredPageStateHashes(changed, hashes.familyFingerprint) };
        } else {
          const saved = await h.authStates.load();
          h.authStates.load.mockResolvedValue({ ...saved, storageState: source === "cookie"
            ? { cookies: [{ name: "otp", value: CODE, domain: "site.test", path: "/" }], origins: [] }
            : { cookies: [], origins: [{ origin: "https://site.test", localStorage: [{ name: "otp", value: CODE }] }] } } as never);
        }
        await h.runtime.execute(h.loaded, "worker-1");
        expect(h.withPage.mock.calls.length).toBe(0);
        expect(h.goto.mock.calls.length).toBe(0);
        expect(h.repository.admit.mock.calls.length).toBe(0);
        expect(h.locators[0]!.fill.mock.calls.length).toBe(0);
      });

      it.each(["admit", "consume"] as const)("P8 refuses %s before any code fill or submit", async (phase) => {
        const h = await otpHarness({ artifact: candidateOtp });
        const error = new PlacementFulfillmentApiError("admit", "DETERMINISTIC", phase === "admit" ? "EMAIL_VERIFICATION_ARTIFACT_INVALID" : "EMAIL_VERIFICATION_CLAIM_MISMATCH", 409);
        if (phase === "admit") h.repository.admit.mockRejectedValue(error);
        else h.repository.consumeVerification.mockRejectedValue(error);
        await h.runtime.execute(h.loaded, "worker-1");
        expect(h.locators[0]!.fill.mock.calls.length).toBe(0);
        expect(h.order).not.toContain("click");
      });

      it("does not complete on a generic result page: uncertain with account_status_unproven", async () => {
        const h = await otpHarness({ artifact: candidateOtp, afterText: "Your email address has been verified" });
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-otp", diagnosticRef: "email_verification:account_status_unproven" });
        expect(h.order).toEqual(["page:REQUIRED", "goto:/verify", "admit", "consume", "fill", "click"]);
        expect(JSON.stringify(result)).not.toContain(CODE);
      });

      it.each([
        ["a route the artifact does not state", { kind: "OTP", artifactId: ARTIFACT, otp: CODE }],
        ["a malformed route", { kind: "OTP", artifactId: ARTIFACT, otp: CODE, route: "known" }],
      ])("treats %s as CANDIDATE (R9)", async (_label, artifact) => {
        const h = await otpHarness({ artifact, afterText: "Your email address has been verified" });
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:account_status_unproven" });
      });

      it("completes on an authenticated account surface that states the bound e-mail is confirmed", async () => {
        const h = await otpHarness({ artifact: candidateOtp, afterSignals: accountSurface });
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-otp", artifactRef: ARTIFACT });
        expect(h.order).toEqual(["page:REQUIRED", "goto:/verify", "admit", "consume", "fill", "click"]);
        expect(JSON.stringify(result)).not.toContain(CODE);
        expect(JSON.stringify(result)).not.toContain("user@site.test");
      });

      it("does not complete when the submit changed no cookie (C1: session_unchanged)", async () => {
        const h = await otpHarness({ artifact: candidateOtp, afterSignals: accountSurface, sessionCookie: false });
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:session_unchanged" });
        expect(JSON.stringify(result)).not.toContain("fixture-session");
      });

      it("never completes when the code page was already an authenticated surface (M1)", async () => {
        const h = await otpHarness({ artifact: candidateOtp, beforeSignals: { logoutControl: true, loginForm: false }, afterSignals: accountSurface });
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:preexisting_session" });
      });

      it("does not complete when the result URL echoes the bound e-mail (A5)", async () => {
        const h = await otpHarness({ artifact: candidateOtp, afterSignals: accountSurface });
        let reads = 0;
        (h.page as { url: () => string }).url = () => (reads++ > 0 ? "https://site.test/verify?email=user%40site.test" : "https://site.test/verify");
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email_verification:account_status_unproven" });
      });

      // P0 OTP RED (docs/cloud/CURRENT-OTP-RED.md). Chromium records a cookie's expiry itself, as epoch SECONDS (a double:
      // creation time + Max-Age), and Playwright's storageState()/cookies() return that number unchanged. Every second in
      // 1793570000..1793579999 (2026-11-01T21:53:20Z..2026-11-02T00:39:59Z) starts "179357", so it holds the fixed
      // short code 9357. These fixed synthetic numbers make the guard decisions independent of the wall clock.
      describe("a browser-computed numeric cookie expiry is not a code (P0 OTP RED)", () => {
        const SHORT = "9357";
        const IN_WINDOW = 1793574366.25; // a Max-Age=3600 csrf cookie set at 2026-11-01T22:06:06.25Z
        const OUT_OF_WINDOW = 1793601234.25;
        const MAX_AGE_GAP = 3600 - 900; // the fixture's csrf and pending-verification cookie Max-Age values
        const cookie = (fields: Record<string, unknown> = {}) => ({ name: "fixture_csrf", value: "csrf_token.signature", domain: "site.test", path: "/", expires: IN_WINDOW, httpOnly: true, secure: true, sameSite: "Lax", ...fields });
        const registration = (expires: number) => ({ cookies: [cookie({ expires }), cookie({ name: "fixture_pending_verification", value: "user_ref.signature", expires: expires > 0 ? expires - MAX_AGE_GAP : expires })], origins: [] });
        async function preload(storageState: unknown) {
          const h = await otpHarness({ artifact: { ...candidateOtp, otp: SHORT } });
          const saved = await h.authStates.load();
          h.authStates.load.mockResolvedValue({ ...saved, storageState } as never);
          // Stop right after the preload decision: opening the context is the observable "not refused" signal here.
          h.withPage.mockImplementation((async () => { throw new Error("TEST_CONTEXT_OPENED"); }) as never);
          const result = await h.runtime.execute(h.loaded, "worker-1");
          return { h, result };
        }

        it.each([
          ["inside the 179357 clock window", IN_WINDOW, true],
          ["outside that window", OUT_OF_WINDOW, false],
          ["a session cookie (-1)", -1, false],
        ] as const)("P8 preload opens the code page when the only digit match would be a numeric cookie expiry %s", async (_label, expires, wholeObjectMatch) => {
          const storageState = registration(expires);
          // The whole-object scan the preload used to apply: it matched exactly the in-window numbers.
          expect(otpValuePresent(storageState, SHORT)).toBe(wholeObjectMatch);
          const { h, result } = await preload(storageState);
          expect(h.withPage.mock.calls.length).toBe(1);
          expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_otp_runtime_unsafe" });
          expect(h.repository.admit.mock.calls.length).toBe(0);
        });

        it.each([
          ["the code as a cookie value", { cookies: [cookie({ value: SHORT })], origins: [] }],
          ["the code inside a cookie value", { cookies: [cookie({ value: `otp-${SHORT}.signature` })], origins: [] }],
          ["the code in a cookie name", { cookies: [cookie({ name: `otp_${SHORT}` })], origins: [] }],
          ["the code in a cookie path", { cookies: [cookie({ path: `/verify/${SHORT}` })], origins: [] }],
          ["a base64 code in a cookie value", { cookies: [cookie({ value: Buffer.from(SHORT).toString("base64") })], origins: [] }],
          ["a base64url code in a cookie value", { cookies: [cookie({ value: Buffer.from(SHORT).toString("base64url") })], origins: [] }],
          ["a hex code in a cookie value", { cookies: [cookie({ value: Buffer.from(SHORT).toString("hex") })], origins: [] }],
          ["a percent-encoded code in a cookie value", { cookies: [cookie({ value: [...SHORT].map(c => `%${c.charCodeAt(0).toString(16)}`).join("") })], origins: [] }],
          ["a string expiry holding the code", { cookies: [cookie({ expires: String(IN_WINDOW) })], origins: [] }],
          ["an object expiry holding the code", { cookies: [cookie({ expires: { at: IN_WINDOW } })], origins: [] }],
          ["the same number in another cookie field", { cookies: [cookie({ maxAge: IN_WINDOW })], origins: [] }],
          ["the same number outside a cookie record", { cookies: [cookie()], origins: [], savedAt: IN_WINDOW }],
          ["the code as a localStorage value", { cookies: [cookie()], origins: [{ origin: "https://site.test", localStorage: [{ name: "otp", value: SHORT }] }] }],
          ["the code in a localStorage name", { cookies: [cookie()], origins: [{ origin: "https://site.test", localStorage: [{ name: `otp_${SHORT}`, value: "x" }] }] }],
        ] as const)("P8 preload still refuses %s before any context opens", async (_label, storageState) => {
          const { h, result } = await preload(storageState);
          expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_otp_preload_unsafe" });
          expect(h.withPage.mock.calls.length).toBe(0);
          expect(h.goto.mock.calls.length).toBe(0);
          expect(h.repository.admit.mock.calls.length).toBe(0);
          expect(JSON.stringify(result)).not.toContain(SHORT);
        });

        // The pre-fill snapshot (taken in the opened context, before admission) has the same leaf. The harness's 6-digit
        // code keeps the observed page state's computed hashes out of this decision; the number holds it in its digits.
        const EXPIRY_HOLDING_CODE = 1748291300.25;
        async function prefill(snapshotCookie: Record<string, unknown>) {
          const h = await otpHarness({ artifact: candidateOtp, afterSignals: accountSurface });
          const sessionAfterSubmit = { name: "site_session", value: "fixture-session-after-otp", domain: "site.test", path: "/", expires: -1 };
          const context = { storageState: vi.fn(async () => ({ cookies: [snapshotCookie, ...(h.order.includes("click") ? [sessionAfterSubmit] : [])], origins: [] })) };
          h.withPage.mockImplementation((async (...args: any[]) => args[3](h.page, context, { blockedNavigation: () => null })) as never);
          return { h, result: await h.runtime.execute(h.loaded, "worker-1") };
        }

        it("the pre-fill storage check admits a snapshot whose only match is a numeric cookie expiry", async () => {
          const snapshotCookie = cookie({ expires: EXPIRY_HOLDING_CODE });
          expect(otpValuePresent({ cookies: [snapshotCookie], origins: [] }, CODE)).toBe(true);
          const { h, result } = await prefill(snapshotCookie);
          expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
          expect(h.order).toEqual(["goto:/verify", "admit", "consume", "fill", "click"]);
          expect(JSON.stringify(result)).not.toContain(CODE);
        });

        it.each([
          ["the code as a cookie value", cookie({ value: CODE, expires: OUT_OF_WINDOW })],
          ["a string expiry holding the code", cookie({ expires: String(EXPIRY_HOLDING_CODE) })],
        ] as const)("the pre-fill storage check still refuses %s before admission or any fill", async (_label, snapshotCookie) => {
          const { h, result } = await prefill(snapshotCookie);
          expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_code_storage_unsafe" });
          expect(h.repository.admit.mock.calls.length).toBe(0);
          expect(h.locators[0]!.fill.mock.calls.length).toBe(0);
          expect(h.authStates.save.mock.calls.length).toBe(0);
          expect(JSON.stringify(result)).not.toContain(CODE);
        });
      });
    });
  });

  /**
   * Wave 5b, partition P4 (LEAD DECISIONS section 14 and 14.1; design section 4 and 12 R1-R9). The worker learns the
   * route from the mail wait's additive `route` field: exactly "KNOWN" keeps the legacy before/after rule; anything else
   * (absent, "candidate", 1, null) is the strict CANDIDATE rule. The identity comes only from the claim's non-secret
   * credential.email / credential.loginIdentifier; VERIFY_EMAIL never resolves a secret. Every non-completion keeps the
   * existing uncertain settle path with a fixed diagnostic. Synthetic identities and tokens only.
   */
  describe("the CANDIDATE confirmation-effect observer in the runtime (wave 5b)", () => {
    const VERIFY_PATH = "/verify/fixture-token-alpha";
    const GENERIC_DONE = { ...page([]), text: "Site\nYour account has been confirmed." };
    const FIXED = new Set(["email_verification:rejected", "email_verification:preexisting_session", "email_verification:account_status_unproven", "email_verification:effect_unproven", "email_verification:echo_unverifiable", "email_verification:session_unchanged"]);
    const candidate = (extra: Record<string, unknown> = {}) => ({ kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE", ...extra });

    function expectUncertain(result: unknown, diagnosticRef: string) {
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef, credentialRef: "credential-1", mailboxLeaseRef: "mailbox-1", pageState: { session: { emailVerification: "PENDING", auth: "UNPROVEN" }, progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", materialTransition: false } } });
      expect(FIXED.has(diagnosticRef)).toBe(true);
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    }

    it("R1: a CANDIDATE link landing on a generic done page ends uncertain (account_status_unproven), consumed once, visiting only the anchor and the link", async () => {
      const h = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: GENERIC_DONE } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expectUncertain(result, "email_verification:account_status_unproven");
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
    });

    it("R1: generic success on an authenticated page is still not this account's status", async () => {
      const h = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: { ...GENERIC_DONE, logoutControl: true, loginForm: false } } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it("R2: an answer without a route is strict", async () => {
      const h = harness({ artifact: { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"] }, pages: { [VERIFY_PATH]: GENERIC_DONE } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it("R3: the same landing on a route stated as exactly KNOWN completes (A4 pin: KNOWN keeps the legacy rule)", async () => {
      const h = harness({ artifact: candidate({ admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }), pages: { [VERIFY_PATH]: GENERIC_DONE } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT, pageState: { session: { emailVerification: "VERIFIED", auth: "UNPROVEN" } } });
    });

    it("R4: an authenticated account surface stating the bound e-mail is confirmed completes; auth stays UNPROVEN and no AUTH evidence is appended", async () => {
      const resolver = vi.fn();
      const h = harness({ artifact: candidate() });
      const runtime = new FulfillmentLiveBrowserRuntime(h.fixture.pool as never, h.repository as never, h.fixture.preflight as never, resolver as never, h.authStates as never);
      const result = await runtime.execute(h.loaded, "worker-1") as { pageState: StructuredPageState };
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: "verification-mutation-1", artifactRef: ARTIFACT, pageState: { stage: "VERIFYING_EMAIL", session: { emailVerification: "VERIFIED", auth: "UNPROVEN" }, progress: { businessCheckpoint: "EMAIL_VERIFIED", materialTransition: true } } });
      expect(result.pageState.evidence.filter((entry) => entry.class === "AUTH")).toEqual([]);
      expect(result.pageState.site.location).toMatchObject({ path: MAILBOX_MAGIC_LINK_RESULT_PATH, queryKeys: [] });
      // The identity is read from the claim's non-secret fields only: no secret is resolved in VERIFY_EMAIL.
      expect(resolver).not.toHaveBeenCalled();
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    });

    it("R5: the observer adds no navigation, click or repository call (only the wait, admit and consume)", async () => {
      const h = harness({ artifact: candidate() });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(h.fixture.goto).toHaveBeenCalledTimes(2);
      expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
      const calls = Object.entries(h.repository).filter(([, fn]) => vi.isMockFunction(fn) && fn.mock.calls.length > 0).map(([name, fn]) => [name, (fn as ReturnType<typeof vi.fn>).mock.calls.length]);
      expect(Object.fromEntries(calls)).toEqual({ waitForVerification: 1, admit: 1, consumeVerification: 1 });
    });

    it.each([
      ["\"candidate\"", "candidate"],
      ["\"known\"", "known"],
      ["\"KNOWN \"", "KNOWN "],
      ["1", 1],
      ["null", null],
      ["true", true],
      ["[\"KNOWN\"]", ["KNOWN"]],
      ["{ route: \"KNOWN\" }", { route: "KNOWN" }],
    ])("R9: a malformed route %s selects the strict rule", async (_label, route) => {
      const generic = harness({ artifact: candidate({ route }), pages: { [VERIFY_PATH]: GENERIC_DONE } });
      expectUncertain(await generic.runtime.execute(generic.loaded, "worker-1"), "email_verification:account_status_unproven");
      // Strict, not broken: the honest account surface still completes.
      const honest = harness({ artifact: candidate({ route }) });
      await expect(honest.runtime.execute(honest.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
    });

    it("M1: an anchor that already was an authenticated surface never completes (preexisting_session); the GET still happened once", async () => {
      const anchor = { ...page([]), text: "Site\nSigned in as user\nProfile settings\nLogout", logoutControl: true, loginForm: false };
      const h = harness({ artifact: candidate(), pages: { "/": anchor } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:preexisting_session");
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
    });

    it("M1 (J9c shape): a session-templated done page naming the bound e-mail after an authenticated anchor never completes", async () => {
      const anchor = { ...page([]), text: "Site\nLogout", logoutControl: true, loginForm: false };
      const done = { ...page([]), text: `Signed in as user\nYour e-mail ${ACCOUNT_EMAIL} has been confirmed.\nLog out`, logoutControl: true, loginForm: false };
      const h = harness({ artifact: candidate(), pages: { "/": anchor, [VERIFY_PATH]: done } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:preexisting_session");
    });

    it("A1: a status line on a page with a login form ends uncertain", async () => {
      const h = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: { ...accountLandingPage(), loginForm: true } } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it.each([
      ["the issued link", `${LINK}&email=${encodeURIComponent(ACCOUNT_EMAIL)}`, undefined],
      ["the issued link, base64url", `${LINK}&d=${Buffer.from(ACCOUNT_EMAIL).toString("base64url")}`, undefined],
      ["an intermediate redirect hop", LINK, ["https://site.test/c?email=" + encodeURIComponent(ACCOUNT_EMAIL), "https://site.test/settings/profile"]],
      ["the final URL", LINK, ["https://site.test/settings/profile?email=" + encodeURIComponent(ACCOUNT_EMAIL)]],
    ])("A5: the bound e-mail echoed by %s ends uncertain", async (_label, url, chain) => {
      const pages = { [VERIFY_PATH]: accountLandingPage(), "/settings/profile": accountLandingPage() };
      const h = harness({ url, artifact: candidate({ url }), pages, options: chain ? { redirectChain: (navigated) => new URL(navigated).pathname === VERIFY_PATH ? chain : undefined } : {} });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it("A5 control: the same redirect chain without the e-mail completes", async () => {
      const chain = ["https://site.test/c?next=profile", "https://site.test/settings/profile"];
      const h = harness({ artifact: candidate(), pages: { "/settings/profile": accountLandingPage() }, options: { redirectChain: (navigated) => new URL(navigated).pathname === VERIFY_PATH ? chain : undefined } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(h.fixture.visited).toEqual(["/", "/settings/profile"]);
    });

    it("J3d shape: an honest login=<username> in the link does not refuse a status that names the e-mail", async () => {
      const url = `${LINK}&login=user`;
      const h = harness({ url, artifact: candidate({ url }) });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
    });

    it("m3: a contradictory status line on the same page ends uncertain", async () => {
      const landing = accountLandingPage(`Profile settings\nEmail address confirmed.\n${ACCOUNT_STATUS}\nEmail address ${ACCOUNT_EMAIL} not confirmed yet.\nLogout`);
      const h = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: landing } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it("A4: a page signed in as another account ends uncertain", async () => {
      const landing = accountLandingPage(`Signed in as other@elsewhere.test\n${ACCOUNT_STATUS}\nLogout`);
      const h = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: landing } });
      expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:account_status_unproven");
    });

    it("keeps today's rejected diagnostic for a rejected link and effect_unproven for a page with no statement", async () => {
      const rejected = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: { ...page([]), text: "That confirmation link is invalid." } } });
      expectUncertain(await rejected.runtime.execute(rejected.loaded, "worker-1"), "email_verification:rejected");
      const silent = harness({ artifact: candidate(), pages: { [VERIFY_PATH]: { ...page([]), text: "Welcome", logoutControl: true } } });
      expectUncertain(await silent.runtime.execute(silent.loaded, "worker-1"), "email_verification:effect_unproven");
    });

    it("m7 receipt, STATE NOT CAUSATION (R5): a tracker link landing on an account already verified out of band completes", async () => {
      // Labelled on purpose: the observer reads the account's verified status after the one admitted GET; it cannot
      // tell whether that GET caused it. Here the opaque tracker hop signs the browser in (a cookie change, so C1 holds)
      // and the profile was verified before: C1 ties the status to a session change the GET caused, never the status.
      const url = "https://site.test/t/Zk9xV2pRbE1tN3RaUjJ5Qms4TmNfLWg?token=Zk9xV2pRbE1tN3RaUjJ5Qms4TmNfLWg";
      const h = harness({ url, artifact: candidate({ url }), pages: { "/settings/profile": accountLandingPage() }, options: { redirectChain: (navigated) => new URL(navigated).pathname.startsWith("/t/") ? ["https://site.test/settings/profile"] : undefined } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      // The same receipt through a hop that changes no cookie is now uncertain (C1's documented coverage cost).
      const silent = harness({ url, artifact: candidate({ url }), cookies: "none", pages: { "/settings/profile": accountLandingPage() }, options: { redirectChain: (navigated) => new URL(navigated).pathname.startsWith("/t/") ? ["https://site.test/settings/profile"] : undefined } });
      expectUncertain(await silent.runtime.execute(silent.loaded, "worker-1"), "email_verification:session_unchanged");
    });

    /**
     * C1 runtime matrix (LEAD DECISIONS 14.3 item 1b; SEC-W5-R0-02 (b), SEC-W5-R0-03). The runtime compares the
     * canonical origin's cookies in the storageState it captured before admission with the one after the landing, in
     * memory only; no cookie name or value reaches a result, a diagnostic or a log line.
     */
    describe("C1: the dispatch must change the canonical origin's cookies (refusal-only)", () => {
      const OTHER_ORIGIN_COOKIE: FixtureCookie = { name: "tracker", value: "other-origin-cookie-value", domain: "other.test", path: "/" };
      const PRIOR_SESSION: FixtureCookie = { ...SESSION_COOKIE, value: "fixture-session-before-verify" };

      it("an otherwise complete account landing that changed no cookie ends uncertain (session_unchanged), after one GET", async () => {
        const h = harness({ artifact: candidate(), cookies: "none" });
        expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:session_unchanged");
        expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
        expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
      });

      it("an unchanged cookie that was already there before dispatch does not count", async () => {
        const h = harness({ artifact: candidate(), cookies: "none", options: { initialStorageCookies: [PRIOR_SESSION] } });
        expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:session_unchanged");
      });

      it("a new cookie on the canonical origin completes", async () => {
        const h = harness({ artifact: candidate() });
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      });

      it("a changed cookie value on the canonical origin completes", async () => {
        const h = harness({ artifact: candidate(), options: { initialStorageCookies: [PRIOR_SESSION] } });
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      });

      it("another origin's new cookie does not count", async () => {
        const h = harness({ artifact: candidate(), cookies: "none", options: { storageCookies: (navigated, jar) => new URL(navigated).pathname === "/" ? jar : [...jar, OTHER_ORIGIN_COOKIE] } });
        expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:session_unchanged");
      });

      it("a cookie the anchor GET set (before admission) is part of the pre-dispatch state, not a change", async () => {
        const h = harness({ artifact: candidate(), cookies: "none", options: { storageCookies: (navigated, jar) => new URL(navigated).pathname === "/" ? [...jar, SESSION_COOKIE] : jar } });
        expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), "email_verification:session_unchanged");
      });

      it.each([
        ["a generic done page", { [VERIFY_PATH]: GENERIC_DONE }, "email_verification:account_status_unproven"],
        ["a rejected link", { [VERIFY_PATH]: { ...page([]), text: "That confirmation link is invalid." } }, "email_verification:rejected"],
        ["an authenticated anchor", { "/": { ...page([]), text: "Site\nLogout", logoutControl: true, loginForm: false } }, "email_verification:preexisting_session"],
        ["a page with no statement", { [VERIFY_PATH]: { ...page([]), text: "Welcome", logoutControl: true } }, "email_verification:effect_unproven"],
      ] as const)("keeps the existing code for %s when no cookie changed (14.3 item 5)", async (_label, pages, reason) => {
        const h = harness({ artifact: candidate(), cookies: "none", pages });
        expectUncertain(await h.runtime.execute(h.loaded, "worker-1"), reason);
      });

      it("KNOWN is untouched: the legacy landing completes without any cookie change", async () => {
        const h = harness({ artifact: candidate({ admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }), cookies: "none", pages: { [VERIFY_PATH]: GENERIC_DONE } });
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      });

      it("no cookie name or value reaches the result or a log line", async () => {
        const logged: unknown[] = [];
        const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); }));
        try {
          for (const input of [{}, { cookies: "none" as const, options: { initialStorageCookies: [PRIOR_SESSION] } }]) {
            const h = harness({ artifact: candidate(), ...input });
            const result = await h.runtime.execute(h.loaded, "worker-1");
            for (const needle of [SESSION_COOKIE.value, PRIOR_SESSION.value, SESSION_COOKIE.name]) expect(JSON.stringify(result)).not.toContain(needle);
          }
          for (const needle of [SESSION_COOKIE.value, PRIOR_SESSION.value]) expect(JSON.stringify(logged)).not.toContain(needle);
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      });
    });

    it("never logs the bound e-mail or login identifier, and reports only fixed codes", async () => {
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); }));
      try {
        const loginIdentifier = "al0123456789abcdef";
        for (const pages of [{ [VERIFY_PATH]: GENERIC_DONE }, { [VERIFY_PATH]: accountLandingPage(`Signed in as ${loginIdentifier}\n${ACCOUNT_STATUS}\nLogout`) }, { "/": { ...page([]), text: "Logout", logoutControl: true } }]) {
          const h = harness({ artifact: candidate(), pages });
          (h.loaded.execution.credential as { loginIdentifier: string }).loginIdentifier = loginIdentifier;
          const result = await h.runtime.execute(h.loaded, "worker-1") as { diagnosticRef?: string };
          if (result.diagnosticRef !== undefined) expect(FIXED.has(result.diagnosticRef)).toBe(true);
          for (const needle of [ACCOUNT_EMAIL, loginIdentifier, TOKEN]) {
            expect(JSON.stringify(result)).not.toContain(needle);
            for (const [input] of h.authStates.save.mock.calls as unknown as Array<[unknown]>) expect(JSON.stringify(input)).not.toContain(needle);
          }
        }
        for (const needle of [ACCOUNT_EMAIL, "al0123456789abcdef", TOKEN]) expect(JSON.stringify(logged)).not.toContain(needle);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  // Item 11 (session-less account activation; RULINGS section 4, R2-CONFLICT-2, R2-CONFLICT-3). The served
  // "owner-authorized account activation mail verification" cases, ported onto main's magic-link path: the selection is
  // the claim's exact execution.accountActivation; the completion rule is main's emailVerificationOutcome, unchanged.
  // Synthetic values only.
  describe("owner-authorized account activation mail verification (Item 11, SESSIONLESS_MAGIC_LINK)", () => {
    const VERIFY_PATH = "/verify/fixture-token-alpha";
    const FIXED = new Set(["email_verification:rejected", "email_verification:preexisting_session", "email_verification:account_status_unproven", "email_verification:effect_unproven", "email_verification:echo_unverifiable", "email_verification:session_unchanged"]);
    const candidate = (extra: Record<string, unknown> = {}) => ({ kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE", ...extra });
    const operatorStop = (diagnosticRef: string) => ({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "OPERATOR", diagnosticRef });

    function activation(input: Parameters<typeof harness>[0] & { maxPolls?: number; current?: Record<string, unknown>; marker?: unknown } = {}) {
      const h = harness(input);
      (h.loaded.execution as Record<string, unknown>).accountActivation = "marker" in input ? input.marker : "SESSIONLESS_MAGIC_LINK";
      Object.assign(h.loaded.current, input.current ?? {});
      h.loaded.claim.claimExpiresAt = new Date(Date.now() + 370_000).toISOString();
      h.authStates.load.mockImplementation(async () => { throw new Error("session must not be loaded"); });
      const runtime = new FulfillmentLiveBrowserRuntime(h.fixture.pool as never, h.repository as never, h.fixture.preflight as never, undefined, h.authStates as never, undefined, undefined, { fulfillmentEmailVerificationMaxPolls: input.maxPolls ?? 5 });
      const loadSession = vi.spyOn(runtime as any, "loadSession");
      const gotoLink = vi.spyOn(runtime as any, "gotoVerificationLink");
      return { ...h, runtime, loadSession, gotoLink };
    }

    it("required 1: account-bound happy path on CANDIDATE: no session loaded, a fresh empty guarded context, one wait with max polls 5, one guarded GET", async () => {
      const logged: unknown[] = [];
      const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); }));
      try {
        const h = activation({ artifact: candidate() });
        const result = await h.runtime.execute(h.loaded, "worker-1");

        expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT, mutationIntentRef: "verification-mutation-1" });
        expect(h.loadSession).not.toHaveBeenCalled();
        expect(h.authStates.load).not.toHaveBeenCalled();
        expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
        expect(h.fixture.pool.acquireContext).toHaveBeenCalledOnce();
        expect((h.fixture.pool.acquireContext.mock.calls[0] as unknown[]).some((arg) => arg !== null && typeof arg === "object" && "storageState" in (arg as object))).toBe(false);
        expect(guardDouble.install).toHaveBeenCalledOnce();
        expect(h.fixture.preflight.assertAllowed).toHaveBeenCalledWith(new URL(LINK).href, expect.any(Number));
        expect(h.authStates.save).toHaveBeenCalledWith(expect.objectContaining({ contextGeneration: 3, credentialRef: "credential-1", storageState: { cookies: [], origins: [] } }));
        expect(h.repository.admit).toHaveBeenCalledOnce();
        expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
        expect(h.gotoLink).toHaveBeenCalledOnce();
        expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
        for (const needle of [TOKEN, ACCOUNT_EMAIL]) {
          expect(JSON.stringify(result)).not.toContain(needle);
          expect(JSON.stringify(admitRequest(h).pageState)).not.toContain(needle);
          expect(JSON.stringify(logged)).not.toContain(needle);
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    // R2-CONFLICT-3: the served happy-path fixture (a generic "verified" text landing, the route unstated, so CANDIDATE)
    // completed on the served build; under main's account-bound rule it must end dispatched-uncertain, link opened once.
    it.each([
      ["the served fixture (route unstated, no cookie change)", { kind: "URL", artifactId: ARTIFACT, url: LINK }, "none" as const],
      ["route CANDIDATE, no cookie change", candidate(), "none" as const],
      ["route CANDIDATE, a new session cookie", candidate(), undefined],
    ])("required 2: the old generic-text landing ends UNCERTAIN on CANDIDATE: %s", async (_label, artifact, cookies) => {
      const h = activation({ artifact, cookies, pages: { [VERIFY_PATH]: verifiedLandingPage() } });
      const result = await h.runtime.execute(h.loaded, "worker-1") as { diagnosticRef?: string };
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", credentialRef: "credential-1", diagnosticRef: "email_verification:account_status_unproven" });
      expect(FIXED.has(result.diagnosticRef!)).toBe(true);
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(h.gotoLink).toHaveBeenCalledOnce();
      expect(h.fixture.visited).toEqual(["/", VERIFY_PATH]);
      expect(h.loadSession).not.toHaveBeenCalled();
      for (const needle of [TOKEN, ACCOUNT_EMAIL]) expect(JSON.stringify(result)).not.toContain(needle);
    });

    it("accepted consequence: an account landing whose link verifies without signing in (no cookie change) ends uncertain, opened once", async () => {
      const h = activation({ artifact: candidate(), cookies: "none" });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email_verification:session_unchanged" });
      expect(h.gotoLink).toHaveBeenCalledOnce();
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
    });

    it("required 3: a KNOWN-route activation completes as served (the transition rule, no cookie check)", async () => {
      const h = activation({ artifact: candidate({ admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }), cookies: "none", pages: { [VERIFY_PATH]: verifiedLandingPage() } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT, mutationIntentRef: "verification-mutation-1" });
      expect(h.loadSession).not.toHaveBeenCalled();
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
      expect(h.gotoLink).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    // R2-CONFLICT-2 (served: "never opens the link when the dispatch marker is refused"): main's D8 holds, so a refused
    // consume before any navigation is MUTATION_DISPATCH_NOT_STARTED (served: UNCERTAIN). Fixture adapted to the error
    // the repository really throws (PlacementFulfillmentApiError); the served plain Error is kept as its own case.
    it.each([
      ["the repository's 409 EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", () => new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", 409), "email-verification-consume:email_verification_activation_window_ended"],
      ["the repository's 409 EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID", () => new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID", 409), "email-verification-consume:email_verification_activation_authority_invalid"],
      ["the served fixture's plain Error", () => new Error("API_409:EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED"), "email-verification-consume:failed"],
      ["a transport failure", () => new PlacementFulfillmentApiError("verification-consumed", "TRANSIENT", "API_503:SERVICE_UNAVAILABLE", 503), "email-verification-consume:failed"],
    ])("never opens the link when consume is refused before any navigation (%s): not dispatched, no retry", async (_label, make, diagnosticRef) => {
      const h = activation({ artifact: candidate() });
      h.repository.consumeVerification = vi.fn(async () => { throw make(); });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef });
      expect(h.repository.admit).toHaveBeenCalledOnce();
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(h.gotoLink).not.toHaveBeenCalled();
      expect(h.fixture.visited).toEqual(["/"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it("names an activation consume refusal only on an activation: the ordinary run keeps main's generic consume code (R1)", async () => {
      const h = harness({ artifact: candidate() });
      h.repository.consumeVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", 409); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", diagnosticRef: "email-verification-consume:failed" });
    });

    it("a failure at the start of the navigation stays MUTATION_DISPATCH_UNCERTAIN (it reconciles)", async () => {
      const h = activation({ artifact: candidate(), options: { onGoto: (navigated) => { if (new URL(navigated).pathname === VERIFY_PATH) throw new Error("page.goto: net::ERR_CONNECTION_RESET"); } } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", mutationIntentRef: "verification-mutation-1", diagnosticRef: "email_verification:navigation_failed" });
      expect(h.repository.consumeVerification).toHaveBeenCalledOnce();
      expect(h.gotoLink).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it.each([
      ["EMAIL_VERIFICATION_ACTIVATION_SUBMIT_ALREADY_USED", "email-verification-activation:submit-already-used"],
      ["EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID", "email-verification-activation:authority-invalid"],
      ["EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", "email-verification-activation:window-ended"],
      ["EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", "email-verification-admission:email_verification_artifact_value_mismatch"],
    ])("settles an admission refusal %s as an operator stop, before anything is consumed or navigated", async (code, diagnosticRef) => {
      const h = activation({ artifact: candidate() });
      h.repository.admit.mockImplementation(async () => { throw new PlacementFulfillmentApiError("admit", "DETERMINISTIC", `API_409:${code}`, 409); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop(diagnosticRef));
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.gotoLink).not.toHaveBeenCalled();
    });

    it("settles a KNOWN-route activation admission refused VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN as an operator stop, before anything is consumed or navigated (read compatibility)", async () => {
      const h = activation({ artifact: candidate({ admittedShapes: ["MAGIC_LINK", "OTP"], route: "KNOWN" }) });
      h.repository.admit.mockImplementation(async () => { throw new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN", 409); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop("email-verification-admission:vnext_adapter_email_verification_not_proven"));
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.gotoLink).not.toHaveBeenCalled();
    });

    it("stops an OTP as unsupported before any page, admission or consumption (served)", async () => {
      const h = activation({ artifact: { kind: "OTP", artifactId: ARTIFACT, otp: "482913", route: "CANDIDATE" } });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject(operatorStop("email-verification-activation:otp-unsupported"));
      expect(JSON.stringify(result)).not.toContain("482913");
      expect(h.loadSession).not.toHaveBeenCalled();
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
    });

    it("settles a TIMEOUT as an operator stop after one wait, never transient (served)", async () => {
      const h = activation({ artifact: { kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message" } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop("email-verification-activation:mail-timeout"));
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
    });

    it("keeps the terminal mailbox diagnostic on a TIMEOUT, with next OPERATOR (served)", async () => {
      const h = activation({ artifact: { kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_auth_failed" } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop("email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed"));
    });

    it.each([
      ["EMAIL_VERIFICATION_ACTIVATION_WAIT_ALREADY_USED", "email-verification-activation:wait-already-used"],
      ["EMAIL_VERIFICATION_ACTIVATION_AUTHORITY_INVALID", "email-verification-activation:authority-invalid"],
      ["EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID", "email-verification-activation:reservation-invalid"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAILBOX_CONFLICT", "email-verification-activation:mailbox-conflict"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAIL_AMBIGUOUS", "email-verification-activation:mail-ambiguous"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAIL_UNSAFE", "email-verification-activation:mail-unsafe"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAIL_RECIPIENT_MISMATCH", "email-verification-activation:mail-recipient-mismatch"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAIL_STALE", "email-verification-activation:mail-stale"],
      ["EMAIL_VERIFICATION_ACTIVATION_MAIL_UNAVAILABLE", "email-verification-activation:mail-unavailable"],
      ["EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED", "email-verification-activation:window-ended"],
      ["EMAIL_VERIFICATION_ACTIVATION_OTP_UNSUPPORTED", "email-verification-activation:otp-unsupported"],
      ["EMAIL_VERIFICATION_RESERVATION_ENDED", "email-verification-mail-timeout:verification_reservation_ended"],
      ["EMAIL_VERIFICATION_RESERVATION_INVALID", "email-verification-mail:email_verification_reservation_invalid"],
    ])("maps the 409 %s to an operator stop (served)", async (code, diagnosticRef) => {
      const h = activation();
      h.repository.waitForVerification = vi.fn(async () => { throw new PlacementFulfillmentApiError("verification-artifact", "DETERMINISTIC", `API_409:${code}`, 409); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop(diagnosticRef));
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    it.each([
      ["a transient API error", () => new PlacementFulfillmentApiError("verification-artifact", "TRANSIENT", "API_503:SERVICE_UNAVAILABLE", 503)],
      ["an unmapped deterministic 409", () => new PlacementFulfillmentApiError("verification-artifact", "DETERMINISTIC", "API_409:SOMETHING_ELSE", 409)],
      ["a plain error", () => new Error("boom")],
    ])("turns %s into the mail-error operator stop, neither thrown nor transient (served)", async (_label, make) => {
      const h = activation();
      h.repository.waitForVerification = vi.fn(async () => { throw make(); });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject(operatorStop("email-verification-activation:mail-error"));
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
    });

    it("ordinary mode: any other marker still requires a session, honours max polls and keeps a timeout transient (served)", async () => {
      const noSession = activation({ marker: "SOMETHING_ELSE", artifact: { kind: "TIMEOUT" } });
      noSession.authStates.load.mockImplementation(async () => null as never);
      await expect(noSession.runtime.execute(noSession.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_session_required" });
      expect(noSession.repository.waitForVerification).not.toHaveBeenCalled();
      const withSession = harness({ artifact: { kind: "TIMEOUT" } });
      (withSession.loaded.execution as Record<string, unknown>).accountActivation = "SOMETHING_ELSE";
      withSession.loaded.claim.claimExpiresAt = new Date(Date.now() + 370_000).toISOString();
      const runtime = new FulfillmentLiveBrowserRuntime(withSession.fixture.pool as never, withSession.repository as never, withSession.fixture.preflight as never, undefined, withSession.authStates as never, undefined, undefined, { fulfillmentEmailVerificationMaxPolls: 3 });
      await expect(runtime.execute(withSession.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER" });
      expect(withSession.repository.waitForVerification).toHaveBeenCalledTimes(3);
    });

    it.each([
      ["a contradicting marker (ACCOUNT_ONLY)", { accountRecovery: { credentialId: "credential-1", mode: "ACCOUNT_ONLY" } }],
      ["a null marker", { accountRecovery: null }],
    ])("does not enter the session-less mode on %s in the claim's current state (stricter selection)", async (_label, current) => {
      const h = activation({ artifact: candidate(), current });
      h.authStates.load.mockImplementation(async () => null as never);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "email_verification_session_required" });
      expect(h.repository.waitForVerification).not.toHaveBeenCalled();
      expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
    });

    it("enters the session-less mode when the claim's current state carries the agreeing ACTIVATION_ONLY marker", async () => {
      const h = activation({ artifact: candidate(), current: { accountRecovery: { credentialId: "credential-1", mode: "ACTIVATION_ONLY", reservationLifecycleId: "mailbox-1" } } });
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", artifactRef: ARTIFACT });
      expect(h.loadSession).not.toHaveBeenCalled();
    });

    // Q12 (integrator decision, owner-delegated): the activation flag is explicit, every failure before the admit call is
    // a truthful operator stop (the single wait is spent, nothing was admitted or consumed), a DEFINITE admit refusal is
    // an operator stop, and an UNCERTAIN admit outcome keeps main's throw path into crash recovery. Ordinary runs keep
    // main's behaviour for the very same errors.
    describe("Q12: explicit activation flag, pre-admission failures and definite admit refusals", () => {
      const ANCHOR_RESET = (navigated: string) => { if (new URL(navigated).pathname === "/") throw new Error("page.goto: net::ERR_CONNECTION_RESET"); };
      const expectNothingAdmitted = (h: { repository: ReturnType<typeof harness>["repository"]; gotoLink?: { mock: { calls: unknown[] } } }) => {
        expect(h.repository.admit).not.toHaveBeenCalled();
        expect(h.repository.consumeVerification).not.toHaveBeenCalled();
        if (h.gotoLink) expect(h.gotoLink.mock.calls).toHaveLength(0);
      };
      const priorObservation = () => ({ pageState: { observationId: registrationStateFixture().observationId } });

      it.each([
        ["the anchor navigation fails", (h: ReturnType<typeof activation>) => { h.fixture.goto.mockImplementationOnce(async () => { throw new Error("page.goto: net::ERR_CONNECTION_RESET"); }); }, []],
        ["a transient preflight error refuses the anchor", (h: ReturnType<typeof activation>) => { h.fixture.preflight.assertAllowed.mockImplementationOnce(async () => { throw new BrowserExecutionPreflightError("POLICY_REJECTED", "BROWSER_EXECUTION_PREFLIGHT_TIMEOUT"); }); }, []],
        ["a transient preflight error refuses the link", (h: ReturnType<typeof activation>) => { h.fixture.preflight.assertAllowed.mockImplementation((async (url: string) => { if (new URL(url).pathname === VERIFY_PATH) throw new BrowserExecutionPreflightError("POLICY_REJECTED", "ROBOTS_POLICY_UNAVAILABLE"); }) as never); }, ["/"]],
        ["the pre-dispatch auth state cannot be saved", (h: ReturnType<typeof activation>) => { h.authStates.save.mockImplementationOnce(async () => { throw new Error("auth state store unavailable"); }); }, ["/"]],
        ["the browser context cannot be acquired", (h: ReturnType<typeof activation>) => { h.fixture.pool.acquireContext.mockImplementationOnce(async () => { throw new Error("browser launch failed"); }); }, []],
      ])("an activation whose %s stops for the operator at once: no admit, no consume, no navigation of the link, no throw", async (_label, arrange, visited) => {
        const h = activation({ artifact: candidate() });
        arrange(h);
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ ...operatorStop("email-verification-activation:pre-admission-failed"), ...priorObservation() });
        expectNothingAdmitted(h);
        expect(h.fixture.visited).toEqual(visited);
        expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      });

      it("keeps a permanent preflight refusal's browser code on an activation, as an operator stop", async () => {
        const h = activation({ artifact: candidate() });
        h.fixture.preflight.assertAllowed.mockImplementation((async (url: string) => { if (new URL(url).pathname === VERIFY_PATH) throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED"); }) as never);
        await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ ...operatorStop("browser:robots_blocked"), ...priorObservation() });
        expectNothingAdmitted(h);
      });

      describe("integrator ruling: a pre-admission secret resolution failure keeps main's secret diagnostic", () => {
        const PROXY = { proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: "secret://proxy", protocol: "http", host: "proxy.test", port: 8080 };
        const withProxyResolver = <T extends ReturnType<typeof harness>>(h: T, failureClass: "DETERMINISTIC" | "TRANSIENT", activationRun: boolean) => {
          const resolveProxy = vi.fn(async () => { throw new FulfillmentSecretResolutionError(failureClass === "DETERMINISTIC" ? "FULFILLMENT_SECRET_ACCESS_DENIED" : "FULFILLMENT_SECRET_BACKEND_TRANSIENT", failureClass); });
          (h.loaded.execution as Record<string, unknown>).proxy = PROXY;
          const runtime = new FulfillmentLiveBrowserRuntime(h.fixture.pool as never, h.repository as never, h.fixture.preflight as never, undefined, h.authStates as never, undefined, resolveProxy as never, activationRun ? { fulfillmentEmailVerificationMaxPolls: 5 } : undefined);
          return { runtime, resolveProxy };
        };

        it("an activation whose proxy secret is deterministically refused stops for the operator with secret:<code>, before any page or admit", async () => {
          const h = activation({ artifact: candidate() });
          const { runtime, resolveProxy } = withProxyResolver(h, "DETERMINISTIC", true);
          const result = await runtime.execute(h.loaded, "worker-1");
          expect(result).toMatchObject({ ...operatorStop("secret:fulfillment_secret_access_denied"), ...priorObservation() });
          expect(resolveProxy).toHaveBeenCalledOnce();
          expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
          expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
          expectNothingAdmitted(h);
        });

        it("an activation whose proxy secret backend is transiently unavailable stops for the operator as pre-admission-failed (the single wait is spent)", async () => {
          const h = activation({ artifact: candidate() });
          const { runtime } = withProxyResolver(h, "TRANSIENT", true);
          await expect(runtime.execute(h.loaded, "worker-1")).resolves.toMatchObject({ ...operatorStop("email-verification-activation:pre-admission-failed"), ...priorObservation() });
          expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
          expectNothingAdmitted(h);
        });

        it("an ordinary run keeps main's outcomes for the same secret failures (R1): secret:<code> NEW_INTENT, and a transient failure throws", async () => {
          const denied = harness();
          const deniedRun = withProxyResolver(denied, "DETERMINISTIC", false);
          await expect(deniedRun.runtime.execute(denied.loaded, "worker-1")).resolves.toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "secret:fulfillment_secret_access_denied" });
          expectNothingAdmitted(denied);
          const transient = harness();
          const transientRun = withProxyResolver(transient, "TRANSIENT", false);
          await expect(transientRun.runtime.execute(transient.loaded, "worker-1")).rejects.toMatchObject({ failureClass: "TRANSIENT", code: "FULFILLMENT_SECRET_BACKEND_TRANSIENT" });
          expectNothingAdmitted(transient);
        });
      });

      it("keeps main's behaviour for the same pre-admission failures on an ordinary run (R1)", async () => {
        const reset = harness({ options: { onGoto: ANCHOR_RESET } });
        await expect(reset.runtime.execute(reset.loaded, "worker-1")).rejects.toBeInstanceOf(FulfillmentRuntimeTransientError);
        expectNothingAdmitted(reset);
        const saved = harness();
        saved.authStates.save.mockImplementationOnce(async () => { throw new Error("auth state store unavailable"); });
        await expect(saved.runtime.execute(saved.loaded, "worker-1")).rejects.toBeInstanceOf(FulfillmentRuntimeTransientError);
        expectNothingAdmitted(saved);
        const robots = harness();
        robots.fixture.preflight.assertAllowed.mockImplementation((async (url: string) => { if (new URL(url).pathname === VERIFY_PATH) throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED"); }) as never);
        await expect(robots.runtime.execute(robots.loaded, "worker-1")).resolves.toEqual({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "browser:robots_blocked" });
        expectNothingAdmitted(robots);
      });

      it.each([
        ["an unlisted 409", "API_409:PLACEMENT_FULFILLMENT_ADMIT_FAILED", 409, "email-verification-activation:admit-refused"],
        ["a stale e-mail verification claim", "API_409:EMAIL_VERIFICATION_CLAIM_STALE", 409, "email-verification-activation:admit-refused:email-verification-claim-stale"],
        ["a stale mutation claim", "API_409:FULFILLMENT_MUTATION_CLAIM_STALE", 409, "email-verification-activation:admit-refused:fulfillment-mutation-claim-stale"],
        ["the recovery mutation fence", "API_409:ACCOUNT_RECOVERY_MUTATION_FORBIDDEN", 409, "email-verification-activation:admit-refused:account-recovery-mutation-forbidden"],
        ["a deterministic 400", "API_400:PLACEMENT_FULFILLMENT_ADMIT_FAILED", 400, "email-verification-activation:admit-refused"],
      ])("settles %s of an activation's admission as an operator stop: nothing consumed or navigated", async (_label, code, status, diagnosticRef) => {
        const h = activation({ artifact: candidate() });
        h.repository.admit.mockImplementation(async () => { throw new PlacementFulfillmentApiError("admit", "DETERMINISTIC", code, status); });
        const result = await h.runtime.execute(h.loaded, "worker-1");
        expect(result).toMatchObject({ ...operatorStop(diagnosticRef), pageState: { site: { location: { path: "/" } } } });
        expect(h.repository.admit).toHaveBeenCalledOnce();
        expect(h.repository.consumeVerification).not.toHaveBeenCalled();
        expect(h.gotoLink).not.toHaveBeenCalled();
        expect(h.fixture.visited).toEqual(["/"]);
        expect((result as { diagnosticRef: string }).diagnosticRef).toMatch(/^[a-z0-9][a-z0-9:_-]{0,159}$/u);
      });

      it.each([
        ["a timeout", () => new PlacementFulfillmentApiError("admit", "TRANSIENT", "API_TIMEOUT:PLACEMENT_FULFILLMENT_ADMIT_TIMED_OUT", null)],
        ["a transport failure", () => new PlacementFulfillmentApiError("admit", "TRANSIENT", "API_TRANSPORT:PLACEMENT_FULFILLMENT_ADMIT_FAILED", null)],
        ["a 503", () => new PlacementFulfillmentApiError("admit", "TRANSIENT", "API_503:PLACEMENT_FULFILLMENT_ADMIT_FAILED", 503)],
        ["a 429", () => new PlacementFulfillmentApiError("admit", "TRANSIENT", "API_429:PLACEMENT_FULFILLMENT_ADMIT_FAILED", 429)],
        ["the settlement fence EMAIL_VERIFICATION_WORK_ALREADY_SETTLED", () => new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:EMAIL_VERIFICATION_WORK_ALREADY_SETTLED", 409)],
        ["a deterministic error of another operation", () => new PlacementFulfillmentApiError("verification-consumed", "DETERMINISTIC", "API_409:PLACEMENT_FULFILLMENT_VERIFICATION_CONSUMED_FAILED", 409)],
      ])("keeps main's throw path for an uncertain or fenced admit outcome on an activation: %s", async (_label, make) => {
        const h = activation({ artifact: candidate() });
        const error = make();
        h.repository.admit.mockImplementation(async () => { throw error; });
        await expect(h.runtime.execute(h.loaded, "worker-1")).rejects.toBe(error);
        expect(h.repository.consumeVerification).not.toHaveBeenCalled();
        expect(h.gotoLink).not.toHaveBeenCalled();
      });

      it("keeps main's throw path for a definite unlisted admit refusal on an ordinary run (R1)", async () => {
        const h = harness();
        const error = new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:FULFILLMENT_MUTATION_CLAIM_STALE", 409);
        h.repository.admit.mockRejectedValue(error);
        await expect(h.runtime.execute(h.loaded, "worker-1")).rejects.toBe(error);
        expect(h.repository.consumeVerification).not.toHaveBeenCalled();
      });

      it.each([
        ["the activation flag with a saved session", true, { fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } }],
        ["the ordinary flow without a session", false, null],
      ])("refuses %s fail closed, before any page opens", async (_label, flag, session) => {
        const h = activation({ artifact: candidate() });
        const result = await (h.runtime as unknown as { verifyMagicLink: (...args: unknown[]) => Promise<unknown> })
          .verifyMagicLink(h.loaded, "worker-1", session, 3, ARTIFACT, LINK, LINK, { route: "CANDIDATE" }, flag);
        expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "email_verification_session_required", ...priorObservation() });
        expect(h.fixture.pool.acquireContext).not.toHaveBeenCalled();
        expect(h.fixture.visited).toEqual([]);
        expectNothingAdmitted(h);
      });
    });
  });
});
