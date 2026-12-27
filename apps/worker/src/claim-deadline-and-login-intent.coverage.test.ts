import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P1 clock/intent falsifier), worker side, with a fake clock and mocked transport:
 * - the mail wait never polls past its claim (expiry, no hidden extension);
 * - a renewed claim deadline is accepted only up to one hour from now, whatever the API answers (the API's eligible
 *   post-placement 24 h window bounds the attempt lease, never a single worker claim);
 * - one admitted LOGIN_SUBMIT intent is one click, not one HTTP request: every login request the page sends after
 *   that click is counted and reported, never assumed to be the only one.
 * Synthetic identities only; no secret or value is printed.
 */
const T0 = new Date("2026-11-01T10:00:00.000Z").getTime();

function useFakeClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
}

function priorState(): StructuredPageState {
  const body = { schemaVersion: "structured-page-state/v1" as const, observationId: "prior-observation", capturedAt: "2026-08-18T05:00:00.000Z", site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https" as const, origin: "https://site.test", path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] } }, stage: "VERIFYING_EMAIL" as const, page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] }, session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "LINK_AVAILABLE" as const }, surfaces: [], controls: [], actions: [], blockers: [], progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION" as const, placementPersistence: "NOT_STARTED" as const }, evidence: [] };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) } as StructuredPageState;
}

function baseClaim(kind: string, claimExpiresAt: number) {
  return {
    claim: { workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind, generation: 1, claimAttempt: 1, claimExpiresAt: new Date(claimExpiresAt).toISOString(), allowedEffects: "LIVE" },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/", accountRouteKind: null, existingCredentialRef: "credential-1",
      authStateRef: "fulfillment_auth_prior", targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
      credential: { kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@example.test", credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref" },
    },
    current: {} as Record<string, unknown>,
  };
}

describe("worker claim clocks and the LOGIN intent (coverage audit)", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe("the mail wait never outlives its claim (fake clock)", () => {
    function mailWait(claimMsFromNow: number) {
      useFakeClock();
      const timeouts: number[] = [];
      const repository = {
        waitForVerification: vi.fn(async (_workRef: string, input: { timeoutMs: number }) => {
          timeouts.push(input.timeoutMs);
          vi.setSystemTime(Date.now() + input.timeoutMs);
          return { kind: "TIMEOUT" };
        }),
        admit: vi.fn(), consumeVerification: vi.fn(),
      };
      const pool = { acquireContext: vi.fn() };
      const authStates = { load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })), save: vi.fn(), remove: vi.fn() };
      const runtime = new FulfillmentLiveBrowserRuntime(pool as never, repository as never, { assertAllowed: vi.fn() } as never, undefined, authStates as never, undefined, undefined, { fulfillmentEmailVerificationMaxPolls: 20 });
      const loaded = baseClaim("VERIFY_EMAIL", T0 + claimMsFromNow);
      loaded.current = { latestPageState: priorState(), mailboxLeaseRef: "mailbox-1" };
      return { runtime, loaded, repository, pool, timeouts };
    }

    it.each([
      // remaining = claim - now - 30 s safety; each poll is min(90 s, remaining) and none starts under 5 s.
      ["a 140 s claim", 140_000, [90_000, 20_000]],
      ["a claim exactly 5 s past the safety margin", 35_000, [5_000]],
      ["a claim 1 ms short of it", 34_999, []],
    ] as const)("%s polls %j and then stops as a retryable timeout, without opening a browser", async (_label, claimMs, expected) => {
      const h = mailWait(claimMs);
      await expect(h.runtime.execute(h.loaded, "worker-1")).resolves.toEqual({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout", pageState: h.loaded.current.latestPageState });
      expect(h.timeouts).toEqual(expected);
      // No poll ends after the claim minus its safety margin.
      expect(Date.now()).toBeLessThanOrEqual(T0 + Math.max(claimMs - 30_000, 0));
      expect(h.pool.acquireContext).not.toHaveBeenCalled();
      expect(h.repository.admit).not.toHaveBeenCalled();
    });
  });

  describe("a renewed claim deadline is capped at one hour from now (fake clock)", () => {
    it.each([
      ["exactly one hour ahead", T0 + 60 * 60_000, T0 + 60 * 60_000],
      ["one hour and 1 ms ahead", T0 + 60 * 60_000 + 1, T0 + 60_000],
      ["the API's 24 h post-placement window", T0 + 24 * 60 * 60_000, T0 + 60_000],
      ["earlier than the current claim", T0 + 30_000, T0 + 60_000],
      ["unparseable", "not-a-date", T0 + 60_000],
    ] as const)("on VERIFY_PUBLIC renewal %s", async (_label, renewed, expected) => {
      useFakeClock();
      const repository = { renewPublicVerification: vi.fn(async () => ({ claimExpiresAt: typeof renewed === "number" ? new Date(renewed).toISOString() : renewed })) };
      const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never);
      vi.spyOn(runtime as any, "withPage").mockResolvedValue({ kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-link-not-observed" });
      const loaded = baseClaim("VERIFY_PUBLIC", T0 + 60_000);
      loaded.current = { candidatePublicUrl: "https://site.test/public" };
      await expect(runtime.execute(loaded, "worker-1")).resolves.toMatchObject({ kind: "PUBLIC_VERIFICATION_TRANSIENT" });
      expect(Date.parse(loaded.claim.claimExpiresAt)).toBe(expected);
    });
  });

  describe("one LOGIN_SUBMIT intent is not an HTTP request cap", () => {
    function loginState() {
      const surfaceId = "login-surface";
      return {
        observationId: "pre-submit-login", blockers: [] as Array<{ code: string }>, page: { kind: "LOGIN" }, site: { location: { path: "/login" } }, session: { credentialPath: "EXISTING_ACCOUNT" },
        surfaces: [{ surfaceId, active: true, role: "LOGIN", commit: { kind: "SUBMIT" }, blockers: [] as string[] }],
        controls: [
          { controlId: "identifier-control", surfaceId, kind: "INPUT", accessibleName: null },
          { controlId: "password-control", surfaceId, kind: "INPUT", accessibleName: null },
          { controlId: "commit-control", surfaceId, kind: "BUTTON", accessibleName: null },
        ],
        actions: [
          { actionId: "identifier-action", controlId: "identifier-control", tool: "FILL", valueRef: "LOGIN_IDENTIFIER", derivedIntent: "FIELD_INPUT" },
          { actionId: "password-action", controlId: "password-control", tool: "FILL", valueRef: "PASSWORD", derivedIntent: "FIELD_INPUT" },
          { actionId: "login-commit", controlId: "commit-control", tool: "CLICK", derivedIntent: "LOGIN_SUBMIT" },
        ],
      };
    }

    /** A synthetic form matching the observed controls; the runtime's real control-identity read runs against it. Each
     * control also answers its name attribute ("login", "password"), which the reply watch correlates bodies by. */
    function locators(state: ReturnType<typeof loginState>, onClick: () => void) {
      type Node = { tagName: string; type?: string; hidden: boolean; textContent: string; form: Node | null; children: Node[]; getAttribute(name: string): string | null; getClientRects(): unknown[]; closest(selector: string): Node | null; querySelectorAll(): Node[] };
      const element = (tagName: string, type?: string) => {
        const node: Node = { tagName, type, hidden: false, textContent: "", form: null, children: [], getAttribute: () => null, getClientRects: () => [{ width: 1, height: 1 }], closest: (selector) => selector !== "form" ? null : tagName === "FORM" ? node : node.form, querySelectorAll: () => node.children };
        return node;
      };
      const form = element("FORM");
      form.children = state.controls.map((control) => Object.assign(element(control.kind === "BUTTON" ? "BUTTON" : "INPUT", control.kind === "BUTTON" ? "submit" : "text"), { form }));
      const document = { querySelectorAll: (selector: string) => [form, ...form.children].filter((node) => selector.split(",").map((part) => part.trim()).includes(node.tagName === "FORM" ? "form" : "input")) };
      const names = ["login", "password", "submit"];
      const click = vi.fn(async () => { onClick(); });
      const fill = vi.fn(async () => undefined);
      const resolved = (controlIndex: number) => ({
        count: vi.fn(async () => 1), fill, click,
        evaluate: vi.fn(async (pageFunction: unknown, arg?: unknown) => {
          const source = typeof pageFunction === "function" ? Function.prototype.toString.call(pageFunction) : "";
          if (source.includes("readCurrentControlIdentity")) {
            return JSON.parse(JSON.stringify(runInNewContext(`(${source})(node, arg)`, { node: form.children[controlIndex], arg, document, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) }, { timeout: 1_000 })));
          }
          return names[controlIndex];
        }),
      });
      return { click, locator: vi.fn(() => ({ nth: vi.fn(() => ({ locator: vi.fn(() => ({ nth: vi.fn((controlIndex: number) => resolved(controlIndex)) })) })) })) };
    }

    it("counts and reports both login requests one click sent under the one admitted intent", async () => {
      useFakeClock();
      const listeners = new Map<string, Array<(value: unknown) => void>>();
      const emit = (event: string, value: unknown) => { for (const listener of listeners.get(event) ?? []) listener(value); };
      const request = (body: string) => ({
        isNavigationRequest: () => false, url: () => "https://site.test/login", method: () => "POST",
        postDataBuffer: () => Buffer.from(body), headers: () => ({ "content-type": "application/x-www-form-urlencoded" }),
        frame: () => ({}), response: async () => ({ status: () => 200 }),
      });
      const sent = [request("login=fixture-user&password=fixture-pass"), request("login=fixture-user&password=fixture-pass&retry=1"), request("event=submit")];
      const state = loginState();
      const controls = locators(state, () => {
        for (const value of sent) emit("request", value);
        for (const value of sent) emit("requestfinished", value);
      });
      const page = {
        locator: controls.locator,
        on: vi.fn((event: string, listener: (value: unknown) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), listener]); }),
        off: vi.fn((event: string, listener: (value: unknown) => void) => { listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== listener)); }),
        url: vi.fn(() => "https://site.test/login"), mainFrame: vi.fn(() => ({})),
        // The account evidence read: still a login form after the reply, so the login is not proven.
        evaluate: vi.fn(async (fn: unknown) => (typeof fn === "function" && Function.prototype.toString.call(fn).includes("passwordVisible") ? { passwordVisible: true, logoutVisible: false, path: "/login" } : undefined)),
        waitForTimeout: vi.fn(async (ms: number) => { vi.setSystemTime(Date.now() + ms); }),
        waitForLoadState: vi.fn(async () => undefined),
      };
      const repository = {
        preparePlan: vi.fn(async () => ({ claimExpiresAt: new Date(T0 + 60_000).toISOString() })), plan: vi.fn(),
        admit: vi.fn(async () => ({ mutationIntentRef: "login-mutation-1", operation: "LOGIN_SUBMIT" as const })),
      };
      const authStates = { save: vi.fn(async () => "fulfillment_auth_after_login"), load: vi.fn(), remove: vi.fn() };
      const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
        vi.fn(async () => ({ loginIdentifier: "fixture-user", password: "fixture-pass", email: "user@example.test" })) as never, authStates as never);
      vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) })) as never);
      vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
      vi.spyOn(runtime as any, "observe").mockResolvedValue(state as never);
      vi.spyOn(runtime as any, "plannedActions")
        .mockResolvedValueOnce(state.actions.filter((action) => action.derivedIntent !== "LOGIN_SUBMIT") as never)
        .mockResolvedValueOnce(state.actions as never);

      const result = await runtime.execute(baseClaim("CLEAN_LOGIN", T0 + 60_000), "worker-1") as Record<string, unknown>;

      expect(repository.admit).toHaveBeenCalledTimes(1);
      expect(controls.click).toHaveBeenCalledTimes(1);
      // Two login-bodied requests and one unrelated request followed the one click; all three were observed and the
      // receipt names both login requests: the intent bounded the click, not the site's HTTP traffic.
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "login-mutation-1", diagnosticRef: "login_submit:replied:2xx:2:1" });
      expect(JSON.stringify(result)).not.toContain("fixture-pass");
      expect(listeners.get("request") ?? []).toEqual([]);
    });
  });
});
