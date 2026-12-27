import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * A registration form that LOOKS native (method=post action=/register, one type=submit) but is submitted by script
 * (fixture's jQuery ajaxForm, O2 2026-09-28): the submit event is prevented and the fields are POSTed to
 * /requests.php?f=register; the page then follows a JSON reply. Synthetic: it pins the worker's semantics against such a
 * page, and does NOT prove the real site's response contract. Every request is recorded.
 */
const page = (reply: "success" | "rejected" | "lost") => `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="/register" id="register">
  <label for="u">Username</label><input type="text" id="u" name="username" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
  <label for="p">Password</label><input type="password" id="p" name="password" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>
  <input type="checkbox" name="accept_terms" id="accept_terms" onchange="activateButton(this)" style="display:none">
  <label for="accept_terms">By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a></label>
  <div class="errors" role="alert"></div>
  <button type="submit" id="sign_submit" disabled>Let's Go !</button>
</form>
<script>
  function activateButton(element) { document.getElementById("sign_submit").disabled = !element.checked; }
  const form = document.getElementById("register");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    form.querySelector("button").disabled = true;
    try {
      const response = await fetch("/requests.php?f=register", { method: "POST", body: new FormData(form) });
      const data = await response.json();
      if (data.status == 200) window.location.href = data.location;
      else { form.querySelector("button").disabled = false; form.querySelector(".errors").textContent = data.errors; }
    } catch (error) { /* ${reply === "lost" ? "a lost reply: the page shows nothing" : "unused"} */ }
  });
</script></body></html>`;

describe("a script-submitted (ajaxForm-like) registration: one POST, no success from form metadata", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function site(reply: "success" | "rejected" | "lost") {
    const requests: Array<{ method: string; path: string }> = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      requests.push({ method: request.method(), path: url.pathname });
      if (request.method() === "POST" && url.pathname === "/requests.php") {
        if (reply === "lost") return route.abort("connectionreset");
        return route.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify(reply === "success" ? { status: 200, location: "/start-up" } : { status: 400, errors: "This username is already taken" }) });
      }
      if (request.method() === "POST") return route.fulfill({ status: 405, contentType: "text/plain", body: "native form POST is not how this site registers" });
      if (url.pathname === "/start-up") return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><h1>Welcome, member</h1><a href=\"/logout\">Log out</a></body></html>" });
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? page(reply) : "<!doctype html><html><body></body></html>" });
    });
    const browserPage = await context.newPage();
    await browserPage.goto(`${origin}/register`);
    return { context, browserPage, requests };
  }

  const command = {
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path: "/register" },
  };

  function harness(browserPage: Page, context: BrowserContext) {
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
    vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      return submit.length ? submit : state.actions.filter((action) => action.tool === "FILL" || action.tool === "CHECK");
    });
    const loaded = (latestPageState: StructuredPageState) => ({
      claim: { workRef: "work_pending", fulfillmentRef: "fulfillment:pending", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
      execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/register", accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
      current: { latestPageState },
    });
    return { runtime, repository, loaded };
  }

  async function run(reply: "success" | "rejected" | "lost") {
    const { context, browserPage, requests } = await site(reply);
    try {
      const observed = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
      const { hashes: _hashes, ...body } = observed;
      const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
      const state = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
      const { runtime, repository, loaded } = harness(browserPage, context);
      const result = await runtime.execute(loaded(state) as never, "worker-1") as any;
      const posts = requests.filter((request) => request.method === "POST").map((request) => request.path);
      return { result, repository, posts };
    } finally { await context.close(); }
  }

  it("success reply and redirect: exactly one script POST, no native POST, and completion only from the account page's own evidence", async () => {
    const { result, repository, posts } = await run("success");
    expect(posts).toEqual(["/requests.php"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(repository.markRegistrationSubmitted).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
  });

  for (const reply of ["rejected", "lost"] as const) {
    it(`${reply} reply: exactly one script POST, no second submit, and the attempt is NOT reported as a registration`, async () => {
      const { result, repository, posts } = await run(reply);
      expect(posts).toEqual(["/requests.php"]);
      expect(repository.admit).toHaveBeenCalledOnce();
      expect(result.kind).not.toBe("REGISTRATION_COMPLETED");
      // The page's own error text is read as a rejection; a lost reply leaves nothing to read, so it stays unknown.
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: reply === "rejected" ? "registration_submit:response_rejected:none" : "registration_submit:response_unknown:none" });
    });
  }
});
