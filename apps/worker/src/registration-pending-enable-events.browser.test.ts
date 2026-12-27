import { computeStructuredPageStateHashes, registrationSubmitPending, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * Which page scripts let the worker's fill enable a pending "Let's Go !" submit, in a real Chromium (the 2026-09-28
 * canary stopped with registration_submit_not_unique). The form is the O1 fixture shape: four credential fields with
 * no required marking, a Gender select with Female preselected, terms links, and one disabled named submit. Only the
 * event the page's script listens to differs. The worker fills with Playwright's locator.fill() and then blurs
 * (settleCredentialPrefill). Every request is intercepted and every POST counted; a stuck case must reach no admission
 * and no POST.
 */
const FIELDS = `
  <input type="text" name="username" autocomplete="username" aria-label="Username">
  <input type="email" name="email" autocomplete="email" aria-label="E-mail address">
  <input type="password" name="password" autocomplete="new-password" aria-label="Password">
  <input type="password" name="password_confirmation" autocomplete="new-password" aria-label="Confirm Password">
  <select name="gender" aria-label="Gender"><option value="female" selected>Female</option><option value="male">Male</option></select>`;
const page = (script: string) => `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="/register" id="f">${FIELDS}
  <button type="submit" id="go" disabled>Let's Go !</button>
  <p>By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a></p>
</form>
<script>
  const form = document.getElementById("f"), go = document.getElementById("go");
  const filled = () => [...form.querySelectorAll("input")].every((i) => i.value.length > 0);
  ${script}
</script></body></html>`;

const SCRIPTS: Array<{ name: string; script: string; enables: boolean }> = [
  { name: "enabled on input", script: `form.addEventListener("input", () => { go.disabled = !filled(); });`, enables: true },
  { name: "enabled on change (fires on blur after fill)", script: `form.addEventListener("change", () => { go.disabled = !filled(); });`, enables: true },
  { name: "enabled on keyup only", script: `form.addEventListener("keyup", () => { go.disabled = !filled(); });`, enables: false },
  { name: "enabled on keydown only", script: `form.addEventListener("keydown", () => { setTimeout(() => { go.disabled = !filled(); }, 0); });`, enables: false },
  { name: "enabled only after the Gender select changes", script: `form.gender.addEventListener("change", () => { go.disabled = !filled(); });`, enables: false },
  { name: "never enabled by the page", script: ``, enables: false },
];

describe("pending registration submit: which enabling events the worker's fill reaches", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function siteContext(script: string) {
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
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? page(script) : "<!doctype html><html><body></body></html>" });
    });
    return { context, posts };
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
      vi.fn(async () => ({ loginIdentifier: "member", password: "correct horse battery 42", email: "member@example.test" })) as never, authStates as never);
    vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
    vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
    // The draft's route: the four FILLs while the submit is pending, then the one submit. Gender is not in the route.
    vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
      return submit.length ? submit : state.actions.filter((action) => action.tool === "FILL");
    });
    const loaded = (latestPageState: StructuredPageState) => ({
      claim: { workRef: "work_pending", fulfillmentRef: "fulfillment:pending", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
      intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
      execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/register", accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
      current: { latestPageState },
    });
    return { runtime, repository, loaded };
  }

  for (const variant of SCRIPTS) {
    it(`${variant.name}: ${variant.enables ? "submits once after admission" : "stops with registration_submit_not_unique, no admission, no POST"}`, async () => {
      const { context, posts } = await siteContext(variant.script);
      try {
        const browserPage = await context.newPage();
        const durable = await pendingDurableState(browserPage);
        expect(registrationSubmitPending(durable)).toBe(true);   // the O1 shape is a pending submit at first view
        const { runtime, repository, loaded } = harness(browserPage, context);
        const result = await runtime.execute(loaded(durable) as never, "worker-1") as any;
        expect(repository.bindRegistrationResources).toHaveBeenCalledOnce();
        if (variant.enables) {
          expect(repository.admit).toHaveBeenCalledOnce();
          expect(posts).toEqual(["/register"]);
          expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
        } else {
          expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_submit_not_unique" });
          expect(registrationSubmitPending(result.pageState)).toBe(true);
          expect(repository.admit).not.toHaveBeenCalled();
          expect(posts).toEqual([]);
        }
      } finally { await context.close(); }
    });
  }
});
