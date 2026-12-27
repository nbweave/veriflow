import { computeStructuredPageStateHashes, registrationSubmitPending, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * Offline reproduction of the enabling condition observed anonymously on fixture.example/register on 2026-09-28 (O2):
 * four required fields, a Gender select with Female preselected, a terms checkbox that is NOT VISIBLE (CSS-hidden, its
 * label visible) whose onchange runs activateButton(), and one disabled submit "Let's Go !" that only activateButton
 * enables. Served by request interception in a real Chromium; every POST is counted. The planner is reduced to the
 * route: the draft's REGISTRATION route has four FILLs and the submit, and no CHECK. With CHECK_VIA_LABEL the hidden
 * checkbox is observed and can be checked through its label, but only when the route carries a CHECK for it.
 */
const page = (checkboxStyle: string) => `<!doctype html><html><head><title>Register</title>
<style>.visually-hidden { position: absolute; opacity: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }</style></head><body>
<form method="post" action="/register" id="register">
  <label for="u">Username</label><input type="text" id="u" name="username" autocomplete="off" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" autocomplete="off" required>
  <label for="password">Password</label><input type="password" id="password" name="password" autocomplete="off" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" autocomplete="off" required>
  <label for="gender">Gender</label><select name="gender" id="gender"><option value="female" selected>Female</option><option value="male">Male</option></select>
  <input type="checkbox" name="accept_terms" id="accept_terms" onchange="activateButton(this)" ${checkboxStyle}>
  <label for="accept_terms">By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a></label>
  <button type="submit" id="sign_submit" disabled>Let's Go !</button>
</form>
<script>
  function activateButton(element) { if (element.checked) { document.getElementById("sign_submit").disabled = false; } else { document.getElementById("sign_submit").disabled = true; } }
</script></body></html>`;

describe("fixture O2 enabling condition: a hidden terms checkbox gates the pending submit", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function siteContext(checkboxStyle: string) {
    const posts: string[] = [];
    const gets: string[] = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.method() === "POST") {
        posts.push(url.pathname);
        return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div role=\"status\">Your account has been created</div><a href=\"/logout\">Log out</a></body></html>" });
      }
      gets.push(url.pathname);
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? page(checkboxStyle) : "<!doctype html><html><body></body></html>" });
    });
    return { context, posts, gets };
  }

  const command = {
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path: "/register" },
  };

  async function pendingDurableState(browserPage: Page): Promise<StructuredPageState> {
    await browserPage.goto(`${origin}/register`);
    const observed = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
    const { hashes: _hashes, ...body } = observed;
    const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
    return { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
  }

  function harness(browserPage: Page, context: BrowserContext, routeTools: string[]) {
    const repository = {
      renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
      bindRegistrationResources: vi.fn(async () => ({ credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" }, mailReservationRef: "mailbox-1" })),
      admit: vi.fn(async () => ({ mutationIntentRef: "mutation-1" })),
      markRegistrationSubmitted: vi.fn(async () => ({ credentialRef: "credential-1", submittedAt: new Date().toISOString() })),
      recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
    };
    const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
      vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never, authStates as never);
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
    vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
    // Route replay reduced to its tools: the submit once it is offered, else the route's fill-stage tools.
    vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      return submit.length ? submit : state.actions.filter((action) => routeTools.includes(action.tool));
    });
    const loaded = (latestPageState: StructuredPageState) => ({
      claim: { workRef: "work_pending", fulfillmentRef: "fulfillment:pending", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
      execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/register", accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
      current: { latestPageState },
    });
    return { runtime, repository, loaded };
  }

  async function run(checkboxStyle: string, routeTools: string[]) {
    const { context, posts, gets } = await siteContext(checkboxStyle);
    const browserPage = await context.newPage();
    try {
      const durable = await pendingDurableState(browserPage);
      const checkboxes = durable.controls.filter((control) => control.kind === "CHECKBOX");
      const { runtime, repository, loaded } = harness(browserPage, context, routeTools);
      const result = await runtime.execute(loaded(durable) as never, "worker-1") as any;
      return { durable, checkboxes, result, repository, posts, gets };
    } finally { await context.close(); }
  }

  for (const [name, style] of [["display:none (the site's checkbox is not visible)", `style="display:none"`], ["visually hidden by opacity and clip", `class="visually-hidden"`]] as const) {
    it(`${name}, route WITHOUT a CHECK: observed as CHECK_VIA_LABEL but never checked; REGISTER stops with registration_submit_not_unique before any POST`, async () => {
      const { durable, checkboxes, result, repository, posts } = await run(style, ["FILL"]);
      expect(registrationSubmitPending(durable)).toBe(true);
      expect(checkboxes.map((control) => control.capabilities)).toEqual([["CHECK_VIA_LABEL"]]);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_submit_not_unique" });
      expect(repository.admit).not.toHaveBeenCalled();
      expect(posts).toEqual([]);
    });
    it(`${name}, route WITH a CHECK: checked through its label, the submit is enabled, admitted and sent once, and no terms link is opened`, async () => {
      const { result, repository, posts, gets } = await run(style, ["FILL", "CHECK"]);
      expect(repository.admit).toHaveBeenCalledOnce();
      expect(posts).toEqual(["/register"]);
      expect(gets.filter((path) => path.startsWith("/terms"))).toEqual([]);
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
  }

  it("a VISIBLE checkbox is observed with a CHECK action, but a route with no CHECK step still stops the same way", async () => {
    const { durable, checkboxes, result, repository, posts } = await run("", ["FILL"]);
    expect(registrationSubmitPending(durable)).toBe(true);
    expect(checkboxes).toHaveLength(1);
    expect(durable.actions.some((action) => action.tool === "CHECK" && action.controlId === checkboxes[0]!.controlId)).toBe(true);
    expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_submit_not_unique" });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });

  it("a VISIBLE checkbox with a route that includes its CHECK: the fill stage checks it, the submit is enabled, admitted, and sent exactly once", async () => {
    const { result, repository, posts } = await run("", ["FILL", "CHECK"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(posts).toEqual(["/register"]);
    expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
  });
});
