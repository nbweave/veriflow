import { computeStructuredPageStateHashes, inspectCurrentRegistrationCapability, registrationSubmitPending, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * The pending-submit registration lifecycle in a real Chromium, against an intercepted fixture origin only.
 * The /register form's one submit is disabled until every required field has a value; a script enables it on input,
 * exactly like fixture.example's "Let's Go !" (O1, 2026-09-25). /register-stuck never enables it.
 * Every request is intercepted and every POST counted, so "no submit before admission" is measured, not assumed.
 */
const FIELDS = `
  <input type="text" name="username" autocomplete="username" required aria-label="Username">
  <input type="email" name="email" autocomplete="email" required aria-label="E-mail">
  <input type="password" name="password" autocomplete="new-password" required aria-label="Password">
  <input type="password" name="password_confirmation" autocomplete="new-password" required aria-label="Confirm Password">`;
const page = (action: string, enables: boolean) => `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="${action}" id="f">${FIELDS}
  <button type="submit" id="go" disabled>Let's Go !</button>
</form>
<script>
  const form = document.getElementById("f"), go = document.getElementById("go");
  ${enables ? `form.addEventListener("input", () => { go.disabled = ![...form.querySelectorAll("input[required]")].every((i) => i.value.length > 0); });` : ""}
</script></body></html>`;

describe("pending-submit registration in a real browser", () => {
  let browser: Browser;
  const origin = "https://site.test";

  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  // The site is served by request interception only: nothing leaves the process, and every request the page makes is
  // seen here, so "no submit before admission" is measured, not assumed.
  async function siteContext() {
    const posts: string[] = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.method() === "POST") {
        posts.push(url.pathname);
        return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div role=\"status\">Your account has been created</div><a href=\"/logout\">Log out</a></body></html>" });
      }
      const html = url.pathname === "/register" ? page("/register", true) : url.pathname === "/register-stuck" ? page("/register-stuck", false) : "<!doctype html><html><body></body></html>";
      return route.fulfill({ status: 200, contentType: "text/html", body: html });
    });
    return { context, posts };
  }

  const command = (path: string) => ({
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path },
  });

  async function pendingDurableState(browserPage: Page, path: string): Promise<StructuredPageState> {
    await browserPage.goto(`${origin}${path}`);
    const observed = await extractWorkerStructuredPageState(browserPage, command(path) as never, new Date().toISOString());
    const { hashes: _hashes, ...body } = observed;
    const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
    return { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
  }

  function harness(browserPage: Page, context: BrowserContext, posts: string[], path: string) {
    const repository = {
      renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
      bindRegistrationResources: vi.fn(async () => ({
        credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
        mailReservationRef: "mailbox-1",
      })),
      // Records how many POSTs had reached the site at the moment admission was requested.
      admit: vi.fn(async () => { postsAtAdmit.push(posts.length); return { mutationIntentRef: "mutation-1" }; }),
      markRegistrationSubmitted: vi.fn(async () => ({ credentialRef: "credential-1", submittedAt: new Date().toISOString() })),
      recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
    };
    const postsAtAdmit: number[] = [];
    const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime(
      {} as never,
      repository as never,
      undefined,
      vi.fn(async () => ({ loginIdentifier: "member", password: "correct horse battery 42", email: "member@example.test" })) as never,
      authStates as never,
    );
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
    vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
    // The planner's contract, reduced to this form: the fill stage while the submit is pending, then the one submit.
    vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      return submit.length ? submit : state.actions.filter((action) => action.tool === "FILL");
    });
    return { runtime, repository, postsAtAdmit, loaded: (latestPageState: StructuredPageState) => ({
      claim: { workRef: "work_pending", fulfillmentRef: "fulfillment:pending", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
      execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: path, accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
      current: { latestPageState },
    }) };
  }

  it("fills while the submit is disabled, re-observes it enabled, and submits exactly once after admission", async () => {
    const { context, posts } = await siteContext();
    try {
      const browserPage = await context.newPage();
      const durable = await pendingDurableState(browserPage, "/register");
      expect(registrationSubmitPending(durable)).toBe(true);
      expect(inspectCurrentRegistrationCapability(durable)).toMatchObject({ ready: false });
      expect(durable.actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(false);

      const { runtime, repository, postsAtAdmit, loaded } = harness(browserPage, context, posts, "/register");
      const result = await runtime.execute(loaded(durable) as never, "worker-1") as any;

      expect(repository.bindRegistrationResources).toHaveBeenCalledOnce();
      expect(repository.admit).toHaveBeenCalledOnce();
      expect(postsAtAdmit).toEqual([0]);           // nothing reached the site before admission
      expect(posts).toEqual(["/register"]);        // exactly one submission, after admission
      const admitted = (repository.admit.mock.calls[0] as any[])[1];
      const submitAction = (admitted.pageState as StructuredPageState).actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      expect(submitAction).toHaveLength(1);
      expect(admitted.selectedActionId).toBe(submitAction[0]!.actionId);
      expect(inspectCurrentRegistrationCapability(admitted.pageState)).toMatchObject({ ready: true, contract: { commitMode: "SUBMIT" } });
      expect(repository.markRegistrationSubmitted).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED", credentialRef: "credential-1", mailboxLeaseRef: "mailbox-1", mutationIntentRef: "mutation-1" });
    } finally { await context.close(); }
  });

  it("stops cleanly, without admission or any POST, when the submit stays disabled after the fills", async () => {
    const { context, posts } = await siteContext();
    try {
      const browserPage = await context.newPage();
      const durable = await pendingDurableState(browserPage, "/register-stuck");
      expect(registrationSubmitPending(durable)).toBe(true);

      const { runtime, repository, loaded } = harness(browserPage, context, posts, "/register-stuck");
      const stop = await runtime.execute(loaded(durable) as never, "worker-1") as any;
      expect(stop).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration_submit_not_unique" });
      expect(registrationSubmitPending(stop.pageState)).toBe(true);           // the stop reports the still-disabled submit
      expect(repository.bindRegistrationResources).toHaveBeenCalledOnce();  // resources were bound for the fill…
      expect(repository.admit).not.toHaveBeenCalled();                       // …but nothing was admitted
      expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();
      expect(posts).toEqual([]);                                             // and nothing reached the site
    } finally { await context.close(); }
  });
});
