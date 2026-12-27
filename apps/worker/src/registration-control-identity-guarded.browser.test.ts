import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { hasCaptchaPostSolveMutationGuards, retainRegistrationStepMutationGuard, trackFulfillmentCaptchaResources } from "./captcha-challenge-executor";

/**
 * clickMutationAction's GUARDED branch (hasCaptchaPostSolveMutationGuards(page) true): a captcha post-solve mutation
 * guard is installed with the same exported, provider-free helpers the real solve step uses (no synthetic solver, no
 * network beyond the intercepted fixture origin). Exact control identity still governs: a mismatch found before the
 * click is a preparation failure (nothing sent); a navigation that starts once the click is under way is not turned
 * into that same "nothing sent" verdict, because the click may already have happened.
 */
const FIELDS = `
  <label for="u">Username</label><input type="text" id="u" name="username" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
  <label for="p">Password</label><input type="password" id="p" name="password" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>`;
const REGISTER_PAGE = `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="/register" id="register">${FIELDS}
  <button type="submit" id="sign_submit">Let's Go !</button>
</form>
<script>
  document.addEventListener("click", (event) => { if (event.target.closest && event.target.closest("a[href]")) fetch("/__probe/link-click"); }, true);
  document.getElementById("register").addEventListener("submit", (event) => { fetch("/__probe/submitter?id=" + encodeURIComponent((event.submitter && event.submitter.id) || "none")); }, true);
</script></body></html>`;

describe("exact control identity, guarded branch: the post-solve mutation guard is really taken", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });
  afterEach(() => { vi.restoreAllMocks(); });

  async function site(opts: { redirectAfterSubmit?: boolean } = {}) {
    const requests: Array<{ method: string; path: string; body: string; query?: string }> = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      requests.push({ method: request.method(), path: url.pathname, body: request.postData() ?? "", query: url.search });
      if (request.method() === "POST" && url.pathname === "/register") {
        if (opts.redirectAfterSubmit) return route.fulfill({ status: 302, headers: { location: `${origin}/after-submit` } });
        return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div role=\"status\">Your account has been created</div><a href=\"/logout\">Log out</a></body></html>" });
      }
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? REGISTER_PAGE : "<!doctype html><html><body>other page</body></html>" });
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
  function harness(browserPage: Page, context: BrowserContext, guardedFlag: { installed: boolean | null; activeBeforeSubmit: boolean | null }, onAdmit?: () => Promise<void>) {
    const repository = {
      renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
      bindRegistrationResources: vi.fn(async () => ({ credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" }, mailReservationRef: "mailbox-1" })),
      admit: vi.fn(async () => { if (onAdmit) await onAdmit(); return { mutationIntentRef: "mutation-1" }; }),
      markRegistrationSubmitted: vi.fn(async () => ({ credentialRef: "credential-1", submittedAt: new Date().toISOString() })),
      recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
    };
    const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
      vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never, authStates as never);
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
    vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
    // The one place a real solve step would retain a post-solve guard: install it here, synthetically, with the
    // exported helpers, before any FILL or the submit itself. No solver, no provider, no network is used to do it.
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => {
      await trackFulfillmentCaptchaResources(browserPage);
      guardedFlag.installed = await retainRegistrationStepMutationGuard(browserPage, Date.parse(command.deadlineAt));
      guardedFlag.activeBeforeSubmit = hasCaptchaPostSolveMutationGuards(browserPage);
      return { kind: "CLEARED", state: args[3] };
    });
    vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const fills = state.actions.filter((action) => action.tool === "FILL"
        && ["USERNAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(String(action.valueRef)));
      const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      return state.controls.some((control) => control.semanticRole === "PASSWORD" && control.completion === "EMPTY") ? fills : submit;
    });
    const loaded = (latestPageState: StructuredPageState) => ({
      claim: { workRef: "work_1", fulfillmentRef: "fulfillment:1", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
      execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/register", accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
      current: { latestPageState },
    });
    return { runtime, repository, loaded };
  }
  async function run(opts: { redirectAfterSubmit?: boolean } = {}, onAdmit?: (page: Page) => Promise<void>) {
    const { context, browserPage, requests } = await site(opts);
    const guardedFlag: { installed: boolean | null; activeBeforeSubmit: boolean | null } = { installed: null, activeBeforeSubmit: null };
    try {
      const observed = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
      const { hashes: _hashes, ...body } = observed;
      const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
      const state = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
      const { runtime, loaded } = harness(browserPage, context, guardedFlag, onAdmit ? () => onAdmit(browserPage) : undefined);
      const result = await runtime.execute(loaded(state) as never, "worker-1").catch((error: unknown) => ({ kind: "THREW", error: String(error) })) as any;
      return { result, requests, guardedFlag, browserPage };
    } finally { await context.close(); }
  }
  const posts = (requests: Array<{ method: string; path: string; body: string }>) => requests.filter((request) => request.method === "POST");
  const linkClicks = (requests: Array<{ path: string }>) => requests.filter((request) => request.path === "/__probe/link-click").length;

  it("(a) the guarded path is really taken: hasCaptchaPostSolveMutationGuards(page) is true before the submit", async () => {
    const { result, guardedFlag } = await run({});
    expect(guardedFlag.installed).toBe(true);
    expect(guardedFlag.activeBeforeSubmit).toBe(true);
    expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
  });

  it("(b) identity mismatch before the click, on the guarded path: MUTATION_DISPATCH_NOT_STARTED, zero POSTs, zero link clicks", async () => {
    const { result, requests, guardedFlag } = await run({}, async (page) => {
      await page.evaluate(() => document.getElementById("sign_submit")!.insertAdjacentHTML("beforebegin", '<button type="button" id="help">Help</button>'));
    });
    expect(guardedFlag.installed).toBe(true);
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT" });
    expect(posts(requests)).toEqual([]);
    expect(linkClicks(requests)).toBe(0);
  });

  it("(d) identity lost AFTER binding, inside the guarded callback (the submit is hidden while the contract is inspected): clickIfStillObserved refuses, NOT_STARTED, zero POSTs", async () => {
    const { result, requests, guardedFlag } = await run({}, async (page) => {
      // The contract inspection builds FormData(form, submitter), which fires "formdata": after binding, before the click.
      await page.evaluate(() => document.getElementById("register")!.addEventListener("formdata", () => {
        document.getElementById("sign_submit")!.style.visibility = "hidden";
        fetch("/__probe/formdata");
      }, { once: true }));
    });
    expect(guardedFlag.installed).toBe(true);
    expect(requests.filter((request) => request.path === "/__probe/formdata")).toHaveLength(1);   // the change happened after binding
    // The refusal inside the guarded callback itself (not a request that simply never came, which is request_missing).
    expect(result.diagnosticRef).toBe("captcha_canonical:registration_submit:not_dispatched:action_failed:none");
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT" });
    expect(posts(requests)).toEqual([]);
  });

  it("(e) the submitter type changes AFTER the contract inspection (type=button set on formdata): the guarded click rechecks it, NOT_STARTED, zero POSTs", async () => {
    const { result, requests, guardedFlag } = await run({}, async (page) => {
      await page.evaluate(() => document.getElementById("register")!.addEventListener("formdata", () => {
        (document.getElementById("sign_submit") as HTMLButtonElement).type = "button";
        fetch("/__probe/formdata");
      }, { once: true }));
    });
    expect(guardedFlag.installed).toBe(true);
    expect(requests.filter((request) => request.path === "/__probe/formdata")).toHaveLength(1);
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT", diagnosticRef: "captcha_canonical:registration_submit:not_dispatched:action_failed:none" });
    expect(posts(requests)).toEqual([]);
  });

  // Observed actual result.kind: MUTATION_DISPATCH_UNCERTAIN. The POST response (a 302 redirect, as a real
  // registration endpoint might issue) makes the browser navigate away right after the click's canonical mutation
  // request was confirmed. That is not turned into "nothing was sent": the guarded action ran through, exactly one
  // POST happened, and the ambiguity of what the redirected page shows is reported as MUTATION_DISPATCH_UNCERTAIN,
  // never as MUTATION_DISPATCH_NOT_STARTED.
  it("(c) navigation begins right after the click (POST response redirects): not MUTATION_DISPATCH_NOT_STARTED, exactly one POST", async () => {
    const { result, requests, guardedFlag } = await run({ redirectAfterSubmit: true });
    expect(guardedFlag.installed).toBe(true);
    expect(result.kind).not.toBe("MUTATION_DISPATCH_NOT_STARTED");
    expect(result.kind).toBe("MUTATION_DISPATCH_UNCERTAIN");
    expect(posts(requests)).toHaveLength(1);
  }, 15_000);
});
