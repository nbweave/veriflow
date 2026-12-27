import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { BrowserExecutionPreflightError } from "./browser-execution-preflight";
import { FulfillmentCaptchaBrokerError } from "./captcha-challenge-executor";
import { FulfillmentLiveBrowserRuntime, FulfillmentRuntimeTransientError } from "./fulfillment-live-browser-runtime";
import { FulfillmentSecretResolutionError } from "./fulfillment-secret-resolver";
import { PlacementFulfillmentApiError } from "./placement-fulfillment-api-repository";

const guardDouble = vi.hoisted(() => ({
  install: vi.fn(),
  guards: new WeakMap<object, { failed: boolean; refusals: number; popupsBlocked: number }>(),
}));

vi.mock("./fulfillment-main-frame-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fulfillment-main-frame-guard")>();
  return {
    ...actual,
    mainFrameGuardFor: (page: object) => guardDouble.guards.get(page),
    installMainFrameGuard: async (context: unknown, page: object, input: unknown) => {
      guardDouble.install(context, page, input);
      const guard = { failed: false, refusals: 0, popupsBlocked: 0 };
      guardDouble.guards.set(page, guard);
      return guard;
    },
  };
});

beforeEach(() => {
  guardDouble.install.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const ARTIFACT = "a1b2c3d4e5f6a7b8c9d0e1f2";
const TOKEN = "fixture-token-alpha";
const LINK = `https://site.test/verify/${TOKEN}?token=${TOKEN}`;
const ACCOUNT_EMAIL = "user@site.test";
const ACCOUNT_STATUS = `Email address ${ACCOUNT_EMAIL} confirmed.`;

type FixtureCookie = Readonly<{
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Lax" | "Strict" | "None";
}>;

const SESSION_COOKIE: FixtureCookie = {
  name: "site_session",
  value: "fixture-session-after-verify",
  domain: "site.test",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
};

function priorObservation(): StructuredPageState {
  const body = {
    schemaVersion: "structured-page-state/v1" as const,
    observationId: "prior-observation",
    capturedAt: "2026-08-18T05:00:00.000Z",
    site: {
      siteId: "site-1",
      canonicalHost: "site.test",
      location: { scheme: "https" as const, origin: "https://site.test", path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] },
    },
    stage: "VERIFYING_EMAIL" as const,
    page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "LINK_AVAILABLE" as const },
    surfaces: [],
    controls: [],
    actions: [],
    blockers: [],
    progress: {
      businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" as const,
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: false,
      registrationSubmitOutcome: "VERIFICATION" as const,
      placementPersistence: "NOT_STARTED" as const,
    },
    evidence: [],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function emptyPage(extra: Record<string, unknown> = {}) {
  return {
    frameworkHints: [],
    dialogs: [],
    forms: [],
    looseControls: [],
    links: [],
    captchaPresent: false,
    ...extra,
  };
}

function accountLandingPage() {
  return emptyPage({
    text: `Profile settings\nEmail address confirmed.\n${ACCOUNT_STATUS}\nView profile\nLogout`,
    logoutControl: true,
    loginForm: false,
  });
}

function makeVerificationHarness(options: {
  activation?: boolean;
  claimExpiresInMs?: number;
  artifact?: unknown;
  maxPolls?: number;
} = {}) {
  let currentUrl = "https://site.test/";
  let jar: ReadonlyArray<FixtureCookie> = [];
  const visited: string[] = [];
  const pages: Record<string, unknown> = {
    "/": emptyPage(),
    [`/verify/${TOKEN}`]: accountLandingPage(),
  };
  const pageObject = {
    addInitScript: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    route: vi.fn(async () => undefined),
    routeWebSocket: vi.fn(async () => undefined),
    url: () => currentUrl,
    goto: vi.fn(async (url: string) => {
      currentUrl = new URL(url).href;
      const pathname = new URL(currentUrl).pathname;
      visited.push(pathname);
      if (pathname !== "/") {
        jar = [SESSION_COOKIE];
      }
      const noFragment = new URL(url);
      noFragment.hash = "";
      return {
        status: () => 200,
        request: () => ({ url: () => noFragment.href, redirectedFrom: () => null }),
      };
    }),
    mainFrame: vi.fn(() => pageObject),
    evaluate: vi.fn(async () => pages[new URL(currentUrl).pathname] ?? emptyPage()),
    waitForTimeout: vi.fn(async () => undefined),
    waitForLoadState: vi.fn(async () => undefined),
  };
  const context = {
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    cookies: vi.fn(async () => []),
    newPage: vi.fn(async () => pageObject),
    storageState: vi.fn(async () => ({ cookies: jar.map((cookie) => ({ ...cookie })), origins: [] })),
  };
  const release = vi.fn(async () => undefined);
  const pool = {
    acquireContext: vi.fn(async () => ({ context, browserId: 1, markBrowserError: vi.fn(), release })),
  };
  const preflight = { assertAllowed: vi.fn(async () => undefined) };
  const repository = {
    waitForVerification: vi.fn(async () => options.artifact ?? { kind: "URL", artifactId: ARTIFACT, url: LINK, admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" }),
    admit: vi.fn(async () => ({ mutationIntentRef: "verification-mutation-1", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-1", selectedActionId: "action-1" })),
    consumeVerification: vi.fn(async () => ({ artifactRef: ARTIFACT, consumed: true })),
  };
  const authStates = {
    load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
    save: vi.fn(async () => "fulfillment_auth_saved"),
    remove: vi.fn(async () => undefined),
  };
  const prior = priorObservation();
  const loaded: any = {
    claim: {
      workRef: "work_123",
      fulfillmentRef: "fulfillment:123",
      runId: "run-1",
      kind: "VERIFY_EMAIL",
      generation: 1,
      claimAttempt: 1,
      claimExpiresAt: new Date(Date.now() + (options.claimExpiresInMs ?? 120_000)).toISOString(),
      allowedEffects: "LIVE",
    },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1",
      leaseOwner: "owner-1",
      leaseGeneration: 1,
      entryPath: "/",
      accountRouteKind: "EXISTING_CREDENTIAL",
      existingCredentialRef: "credential-1",
      authStateRef: "fulfillment_auth_prior",
      ...(options.activation ? { accountActivation: "SESSIONLESS_MAGIC_LINK" } : {}),
      credential: {
        kind: "REGISTRATION_PROVISIONING",
        siteId: "site-1",
        credentialId: "credential-1",
        emailAccountId: "mail-1",
        email: ACCOUNT_EMAIL,
        credentialSecretRef: "credential-ref",
        emailSecretRef: "email-ref",
        loginIdentifier: "user",
      },
      targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
    },
    current: { latestPageState: prior, authStateRef: "fulfillment_auth_prior", mailboxLeaseRef: "mailbox-1" },
  };
  if (options.activation) {
    authStates.load.mockImplementation(async () => {
      throw new Error("session must not be loaded on activation");
    });
  }
  const runtime = new FulfillmentLiveBrowserRuntime(
    pool as never,
    repository as never,
    preflight as never,
    undefined,
    authStates as never,
    undefined,
    undefined,
    { fulfillmentEmailVerificationMaxPolls: options.maxPolls ?? 3 },
  );
  return { runtime, loaded, repository, authStates, context, pool, visited };
}

describe("K5 worker truthful stops and value-free diagnostics (A3-01, A3-02, A3-03)", () => {
  describe("A3-01: abandoned activation before admitStarted never calls repository.admit", () => {
    it("aborts during authStates.save on claim deadline: returns pre-admission-failed and late save completion never calls repository.admit", async () => {
      vi.useFakeTimers();
      const h = makeVerificationHarness({ activation: true, claimExpiresInMs: 45_000 });
      let resolveSave!: (ref: string) => void;
      h.authStates.save.mockImplementationOnce(
        () => new Promise<string>((resolve) => {
          resolveSave = resolve;
        }),
      );

      const execution = h.runtime.execute(h.loaded, "worker-1");
      await vi.advanceTimersByTimeAsync(45_001);
      const result = await execution;

      expect(result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "OPERATOR",
        diagnosticRef: "email-verification-activation:pre-admission-failed",
      });
      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();

      // Resume the orphaned callback after outer catch already returned pre-admission-failed.
      resolveSave("fulfillment_auth_late");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    });

    it("aborts during context.storageState on claim deadline: returns pre-admission-failed and late storageState completion never calls authStates.save or repository.admit", async () => {
      vi.useFakeTimers();
      const h = makeVerificationHarness({ activation: true, claimExpiresInMs: 45_000 });
      let resolveStorage!: (state: { cookies: never[]; origins: never[] }) => void;
      h.context.storageState.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveStorage = resolve;
        }),
      );

      const execution = h.runtime.execute(h.loaded, "worker-1");
      await vi.advanceTimersByTimeAsync(45_001);
      const result = await execution;

      expect(result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "OPERATOR",
        diagnosticRef: "email-verification-activation:pre-admission-failed",
      });

      resolveStorage({ cookies: [], origins: [] });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.repository.admit).not.toHaveBeenCalled();
      expect(h.repository.consumeVerification).not.toHaveBeenCalled();
    });

    it("preserves non-abandoned activation happy path (R1): admits once, consumes once, completes", async () => {
      const h = makeVerificationHarness({ activation: true, claimExpiresInMs: 120_000 });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({
        kind: "EMAIL_VERIFICATION_COMPLETED",
        artifactRef: ARTIFACT,
        mutationIntentRef: "verification-mutation-1",
      });
      expect(h.repository.admit).toHaveBeenCalledTimes(1);
      expect(h.repository.consumeVerification).toHaveBeenCalledTimes(1);
    });
  });

  describe("A3-02: short-claim activation reports wait-not-started when poll count is 0, keeping mail-timeout for real post-poll timeouts", () => {
    it("activation with remainingMs < 5_000 before first poll: returns email-verification-activation:wait-not-started and calls waitForVerification 0 times", async () => {
      const h = makeVerificationHarness({ activation: true, claimExpiresInMs: 20_000 });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "OPERATOR",
        diagnosticRef: "email-verification-activation:wait-not-started",
      });
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(0);
      expect(h.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });

    it("activation with remainingMs >= 5_000 whose single poll times out: returns email-verification-activation:mail-timeout and calls waitForVerification 1 time", async () => {
      const h = makeVerificationHarness({
        activation: true,
        claimExpiresInMs: 60_000,
        artifact: { kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message" },
      });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "OPERATOR",
        diagnosticRef: "email-verification-activation:mail-timeout",
      });
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(1);
      expect(h.pool.acquireContext).not.toHaveBeenCalled();
    });

    it("ordinary (!activation) short-claim VERIFY_EMAIL keeps main's transient email-verification-mail-timeout behavior (R1)", async () => {
      const h = makeVerificationHarness({ activation: false, claimExpiresInMs: 20_000 });
      const result = await h.runtime.execute(h.loaded, "worker-1");
      expect(result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "TRANSIENT",
        next: "RETRY_LATER",
        diagnosticRef: "email-verification-mail-timeout",
      });
      expect(h.repository.waitForVerification).toHaveBeenCalledTimes(0);
    });
  });

  describe("A3-03: closed-set value-free diagnostics on post-label-check registration failures", () => {
    function makeLabelCheckedRegistrationState(): StructuredPageState {
      const surfaceId = "surface-reg";
      const nullAria = { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false };
      const body = {
        schemaVersion: "structured-page-state/v1" as const,
        observationId: "obs-reg-1",
        capturedAt: new Date().toISOString(),
        site: {
          siteId: "site-1",
          canonicalHost: "site.test",
          location: { scheme: "https" as const, origin: "https://site.test", path: "/register", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] },
        },
        stage: "REGISTERING" as const,
        page: { kind: "REGISTRATION" as const, frameworkHints: [], dialogs: [] },
        session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "PENDING" as const, emailVerification: "PENDING" as const },
        surfaces: [{
          surfaceId,
          role: "REGISTRATION" as const,
          formFingerprint: "sha256:0000000000000000000000000000000000000000000000000000000000000000" as const,
          active: true,
          method: "POST" as const,
          actionPath: "/register",
          readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true },
          commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [] },
          blockers: [],
        }],
        controls: [
          {
            controlId: "ctrl-email",
            surfaceId,
            kind: "INPUT" as const,
            ariaRole: "textbox" as const,
            accessibleName: toSafeAccessibleName("Email"),
            ariaState: nullAria,
            semanticRole: "EMAIL" as const,
            labelHash: "sha256:4444444444444444444444444444444444444444444444444444444444444444" as const,
            required: true,
            disabled: false,
            completion: "SATISFIED" as const,
            capabilities: ["FILL" as const],
            validation: [],
          },
          {
            controlId: "ctrl-password",
            surfaceId,
            kind: "INPUT" as const,
            ariaRole: "textbox" as const,
            accessibleName: toSafeAccessibleName("Password"),
            ariaState: nullAria,
            semanticRole: "PASSWORD" as const,
            labelHash: "sha256:5555555555555555555555555555555555555555555555555555555555555555" as const,
            required: true,
            disabled: false,
            completion: "SATISFIED" as const,
            capabilities: ["FILL" as const],
            validation: [],
          },
          {
            controlId: "ctrl-terms",
            surfaceId,
            kind: "CHECKBOX" as const,
            ariaRole: "checkbox" as const,
            accessibleName: toSafeAccessibleName("Accept Terms"),
            ariaState: { ...nullAria, checked: false },
            semanticRole: "UNKNOWN" as const,
            labelHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111" as const,
            required: true,
            disabled: false,
            completion: "UNCHECKED" as const,
            capabilities: ["CHECK_VIA_LABEL" as const],
            validation: [],
          },
          {
            controlId: "ctrl-submit",
            surfaceId,
            kind: "BUTTON" as const,
            ariaRole: "button" as const,
            accessibleName: toSafeAccessibleName("Create account"),
            ariaState: nullAria,
            semanticRole: "UNKNOWN" as const,
            labelHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222" as const,
            required: false,
            disabled: false,
            completion: "SATISFIED" as const,
            capabilities: ["CLICK" as const],
            validation: [],
          },
        ],
        actions: [
          {
            actionId: "act-check-terms",
            controlId: "ctrl-terms",
            tool: "CHECK" as const,
            navigationRef: null,
            navigation: null,
            valueRef: null,
            semanticFamily: "CHECK_VIA_LABEL:REQUIRED:sha256:1111111111111111111111111111111111111111111111111111111111111111",
            derivedIntent: "NON_MUTATING_CONTROL" as const,
            evidenceRefs: [],
          },
          {
            actionId: "act-submit",
            controlId: "ctrl-submit",
            tool: "CLICK" as const,
            navigationRef: null,
            navigation: null,
            valueRef: null,
            semanticFamily: "REGISTRATION_SUBMIT",
            derivedIntent: "REGISTRATION_SUBMIT" as const,
            evidenceRefs: [],
          },
        ],
        blockers: [],
        progress: {
          businessCheckpoint: "REGISTRATION_PREFILL_READY",
          completedSemanticActions: [],
          failedTransitionIds: [],
          materialTransition: false,
          registrationSubmitOutcome: "NOT_ATTEMPTED" as const,
          placementPersistence: "NOT_STARTED" as const,
        },
        evidence: [],
      };
      return { ...body, hashes: computeStructuredPageStateHashes(body, "sha256:3333333333333333333333333333333333333333333333333333333333333333") };
    }

    async function runLabelCheckedFailure(options: {
      mode: "post_callback" | "pre_admission";
      thrown: unknown;
    }) {
      const initial = makeLabelCheckedRegistrationState();
      let checked = false;
      const checkedState: StructuredPageState = (() => {
        const { hashes: _hashes, ...rest } = initial;
        const next = {
          ...rest,
          observationId: "obs-reg-2",
          controls: rest.controls.map((control) =>
            control.controlId === "ctrl-terms" ? { ...control, completion: "CHECKED" as const } : control),
          actions: rest.actions.filter((action) => action.actionId !== "act-check-terms"),
        };
        return { ...next, hashes: computeStructuredPageStateHashes(next, initial.hashes.familyFingerprint) };
      })();

      const contextObj = {
        on: vi.fn(),
        off: vi.fn(),
        storageState: vi.fn(async () => ({ cookies: [], origins: [] })),
      };
      const fakePage: any = {
        url: () => "https://site.test/register",
        mainFrame: () => fakePage,
        route: vi.fn(async () => undefined),
        unroute: vi.fn(async () => undefined),
        context: () => contextObj,
        mouse: { click: vi.fn(async () => { checked = true; }) },
        waitForTimeout: vi.fn(async () => undefined),
        evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
          if (typeof arg === "string") {
            return { armed: true, intercepted: false };
          }
          if (arg && typeof arg === "object" && "surfaceIndex" in (arg as Record<string, unknown>)) {
            return { checked, point: { x: 12, y: 12 }, others: [] };
          }
          return true;
        }),
        evaluateHandle: vi.fn(),
        locator: vi.fn(() => ({
          nth: () => ({
            locator: () => ({
              nth: () => ({
                count: async () => 1,
                click: async () => undefined,
                evaluate: async () => ({
                  kind: "BUTTON",
                  accessibleName: "Create account",
                  visible: true,
                  inExpectedSurface: true,
                  atExpectedIndex: true,
                  tag: "button",
                  type: "submit",
                }),
              }),
            }),
          }),
        })),
      };
      // Force locator branch for clickMutationAction while keeping checkThroughLabel's mainFrame + route requirement.
      delete fakePage.evaluateHandle;

      const repository = {
        renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
        bindRegistrationResources: vi.fn(async () => ({
          credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
          mailReservationRef: "mailbox-1",
        })),
        admit: vi.fn(async () => ({ mutationIntentRef: "mutation-1" })),
        markRegistrationSubmitted: vi.fn(async () => ({ credentialRef: "credential-1", submittedAt: new Date().toISOString() })),
        recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
      };
      const authStates = { save: vi.fn(async () => "fulfillment_auth_1"), load: vi.fn(), remove: vi.fn() };
      const runtime = new FulfillmentLiveBrowserRuntime(
        {} as never,
        repository as never,
        undefined,
        vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@site.test" })) as never,
        authStates as never,
      );
      vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => {
        const outcome = await args[3](fakePage, contextObj);
        if (options.mode === "post_callback") throw options.thrown;
        return outcome;
      });
      vi.spyOn(runtime as any, "goto").mockImplementation(async () => undefined);
      vi.spyOn(runtime as any, "observe").mockImplementation(async () => (checked ? checkedState : initial));
      vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
      vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
        const state = args[2] as StructuredPageState;
        const check = state.actions.filter((action) => action.tool === "CHECK");
        if (check.length) return check;
        if (options.mode === "pre_admission") throw options.thrown;
        return state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      });

      const loaded = {
        claim: {
          workRef: "work_reg_1",
          fulfillmentRef: "fulfillment:reg",
          runId: "run-1",
          kind: "REGISTER",
          generation: 1,
          claimAttempt: 1,
          claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          allowedEffects: "LIVE",
        },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
        execution: {
          conveyorAttemptId: "attempt-1",
          leaseOwner: "owner-1",
          leaseGeneration: 1,
          entryPath: "/register",
          accountRouteKind: "FRESH_REGISTRATION",
          existingCredentialRef: null,
          targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
        },
        current: { latestPageState: initial },
      };

      const result = await runtime.execute(loaded as never, "worker-1");
      return { result, repository };
    }

    const ADVERSARIAL_PAYLOADS: ReadonlyArray<[string, unknown, ReadonlyArray<string>]> = [
      [
        "URL with query token and fragment",
        new Error("Timeout navigating to https://site.test/register?token=secret123&code=998877#frag-private"),
        ["secret123", "998877", "frag-private", "token=", "code="],
      ],
      [
        "rendered page text and email address",
        new Error("Strict mode violation: 'Welcome alice.private@site.test — Private Invite Phrase' resolved to 2 elements"),
        ["alice.private", "Private Invite Phrase", "Strict", "violation"],
      ],
      [
        "free-text message embedding 'captcha' and credentials",
        new Error("Blocked at https://user: Hunter2Pass@site.test/captcha-wall?secret=xyz987"),
        ["Hunter2Pass", "captcha-wall", "xyz987", "captcha"],
      ],
      [
        "non-Error string throw containing URL and token",
        "https://site.test/register?token=secret123&email=leak@site.test",
        ["secret123", "leak@site.test", "token="],
      ],
    ];

    it.each(ADVERSARIAL_PAYLOADS)(
      "post-callback UNCERTAIN strips %s to fixed label_checked:post_callback:post_callback_failed",
      async (_label, thrown, forbidden) => {
        const { result, repository } = await runLabelCheckedFailure({ mode: "post_callback", thrown });
        expect(repository.admit).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
          kind: "MUTATION_DISPATCH_UNCERTAIN",
          operation: "REGISTRATION_SUBMIT",
          mutationIntentRef: "mutation-1",
          diagnosticRef: "label_checked:post_callback:post_callback_failed",
        });
        const serialized = JSON.stringify(result);
        for (const needle of forbidden) {
          expect(serialized).not.toContain(needle);
        }
      },
    );

    it.each(ADVERSARIAL_PAYLOADS)(
      "pre-admission WORK_STOPPED strips %s to fixed registration_after_label_check:post_label_check_failed",
      async (_label, thrown, forbidden) => {
        const { result, repository } = await runLabelCheckedFailure({ mode: "pre_admission", thrown });
        expect(repository.admit).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          kind: "WORK_STOPPED",
          disposition: "UNSUPPORTED",
          next: "NEW_INTENT",
          diagnosticRef: "registration_after_label_check:post_label_check_failed",
        });
        const serialized = JSON.stringify(result);
        for (const needle of forbidden) {
          expect(serialized).not.toContain(needle);
        }
      },
    );

    it.each([
      [
        "known BrowserExecutionPreflightError diagnostic message",
        new BrowserExecutionPreflightError("POLICY_REJECTED", "BROWSER_EXECUTION_PREFLIGHT_TIMEOUT"),
        "label_checked:post_callback:browser:browser_execution_preflight_timeout",
        "registration_after_label_check:browser:browser_execution_preflight_timeout",
      ],
      [
        "BrowserExecutionPreflightError carrying secret URL in message",
        new BrowserExecutionPreflightError("POLICY_REJECTED", "DNS_RESOLUTION_FAILED for https://site.test/register?token=secret123"),
        "label_checked:post_callback:browser:policy_rejected",
        "registration_after_label_check:browser:policy_rejected",
      ],
      [
        "FulfillmentCaptchaBrokerError",
        Object.assign(new FulfillmentCaptchaBrokerError("PROVIDER_FAILED", "AMBIGUOUS"), {
          message: "solver failed on https://site.test/register?token=secret123",
        }),
        "label_checked:post_callback:captcha_broker_failed",
        "registration_after_label_check:captcha_broker_failed",
      ],
      [
        "safe-listed PlacementFulfillmentApiError",
        new PlacementFulfillmentApiError("admit", "DETERMINISTIC", "API_409:REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX", 409),
        "label_checked:post_callback:api:registration_resource_no_claimable_mailbox",
        "registration_after_label_check:api:registration_resource_no_claimable_mailbox",
      ],
      [
        "unlisted PlacementFulfillmentApiError carrying free text",
        new PlacementFulfillmentApiError("plan", "TRANSIENT", "API_502:https://site.test/register?token=secret123", 502),
        "label_checked:post_callback:api_http_5xx",
        "registration_after_label_check:api_http_5xx",
      ],
      [
        "transient FulfillmentSecretResolutionError with custom code",
        new FulfillmentSecretResolutionError("https://site.test/register?token=secret123", "TRANSIENT"),
        "label_checked:post_callback:secret_resolution_failed",
        "registration_after_label_check:secret_resolution_failed",
      ],
      [
        "transient planning error wrapping free text",
        new FulfillmentRuntimeTransientError("FULFILLMENT_PLANNING_TRANSIENT:https://site.test/register?token=secret123"),
        "label_checked:post_callback:planning_transient",
        "registration_after_label_check:planning_transient",
      ],
      [
        "FulfillmentRuntimeTransientError wrapping free text",
        new FulfillmentRuntimeTransientError("REGISTRATION_RUNTIME:https://site.test/register?token=secret123"),
        "label_checked:post_callback:post_callback_failed",
        "registration_after_label_check:post_label_check_failed",
      ],
    ])(
      "maps structured error (%s) to closed value-free code without leaking message payload",
      async (_label, error, expectedPostCallback, expectedPreAdmission) => {
        const postCallback = await runLabelCheckedFailure({ mode: "post_callback", thrown: error });
        expect(postCallback.result).toMatchObject({
          kind: "MUTATION_DISPATCH_UNCERTAIN",
          diagnosticRef: expectedPostCallback,
        });
        expect(JSON.stringify(postCallback.result)).not.toContain("secret123");

        const preAdmission = await runLabelCheckedFailure({ mode: "pre_admission", thrown: error });
        expect(preAdmission.result).toMatchObject({
          kind: "WORK_STOPPED",
          diagnosticRef: expectedPreAdmission,
        });
        expect(JSON.stringify(preAdmission.result)).not.toContain("secret123");
      },
    );
  });
});
