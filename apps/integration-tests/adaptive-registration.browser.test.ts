import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "@playwright/test";
import { inspectCurrentRegistrationCapability, type StructuredPageState } from "../../packages/shared/src/index";
import { FulfillmentLiveBrowserRuntime, selectCurrentOption } from "../worker/src/fulfillment-live-browser-runtime";
import { ExecutionPlanner } from "../api/src/platform/platform-placement-fulfillment";
import { registrationPlanFromCurrentState } from "../api/src/platform/platform-fulfillment-registration-resource.service";
import { emailVerificationEffect } from "../worker/src/email-verification-evidence";
import { trackFulfillmentCaptchaResources } from "../worker/src/captcha-challenge-executor";

describe("adaptive registration on isolated browser pages", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
  afterAll(async () => { await browser?.close(); });

  async function fixture(html: string, postHtml = html) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    let writes = 0;
    await context.route("**/*", async (route) => {
      if (route.request().method() !== "GET") writes += 1;
      await route.fulfill({ status: 200, contentType: "text/html", body: route.request().method() === "POST" ? postHtml : html });
    });
    const page = await context.newPage();
    await trackFulfillmentCaptchaResources(page);
    await page.goto("https://adaptive.example/register");
    const planner = new ExecutionPlanner();
    const repository = { recordSemanticTransition: vi.fn(async () => ({ recorded: true })) };
    const credential = { email: "test@example.invalid", loginIdentifier: "test-member", password: "LocalTestPassword123!" };
    const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, { assertAllowed: vi.fn(async () => undefined) } as never,
      vi.fn(async () => credential) as never, { save: vi.fn(async () => "auth-test"), load: vi.fn(async () => null), remove: vi.fn(async () => undefined) }) as any;
    vi.spyOn(runtime, "plannedActions").mockImplementation(async (...args: any[]) => {
      const state = args[2] as StructuredPageState;
      const planned = await planner.plan({ state, planType: args[3] ?? "REGISTRATION", modelContext: null });
      return planned.plan.nodes.flatMap((node) => node.kind === "BROWSER_ACTION" ? state.actions.filter((action) => action.actionId === node.actionId) : []);
    });
    const loaded = { claim: { workRef: "test-work", runId: "test-run", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() },
      intent: { siteId: "test-site", ref: "test-intent", policyVersion: "test-v1", canonicalOrigin: "https://adaptive.example" },
      execution: { conveyorAttemptId: "test-attempt", leaseOwner: "test-worker", leaseGeneration: 1 } };
    const observe = () => runtime.observe(page, loaded, 1, "REGISTERING", { mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN" }) as Promise<StructuredPageState>;
    return { context, page, runtime, loaded, observe, writes: () => writes, repository };
  }

  it("passes the native wizard to one canonical registration submit and email waiting", async () => {
    const f = await fixture(`<form method="post" action="/register"><label>Email<input type=email name=email required></label>
      <button type=button onclick="const email=this.form.email.value;this.parentElement.innerHTML='<input type=hidden name=email><label>Password<input type=password name=password required></label><button type=submit>Create account</button>';document.querySelector('[name=email]').value=email">Next</button></form>`,
      `<p>Your account has been created. Please verify your email address.</p>`);
    try {
      const { restateWorkerStructuredPageState } = await import("../worker/src/browser-structured-page-state");
      const loaded = { ...f.loaded, claim: { ...f.loaded.claim, fulfillmentRef: "fulfillment-test" }, current: {
        latestPageState: restateWorkerStructuredPageState(await f.observe(), { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } }) } };
      const admit = vi.fn(async (_ref, input) => {
        expect(inspectCurrentRegistrationCapability(input.pageState)).toMatchObject({ ready: true, contract: { commitMode: "SUBMIT" } });
        expect(f.writes()).toBe(0);
        return { mutationIntentRef: "mutation-test" };
      });
      const submitted = vi.fn(async () => undefined);
      Object.assign(f.repository, { bindRegistrationResources: vi.fn(async () => ({ credential: { credentialId: "credential-test" }, mailReservationRef: "mailbox-test" })), admit, markRegistrationSubmitted: submitted });
      vi.spyOn(f.runtime, "withPage").mockImplementation(async (...args: any[]) => args[3](f.page, f.context));
      vi.spyOn(f.runtime, "goto").mockResolvedValue(null);
      const bodies: string[] = [];
      f.page.on("request", (request) => { if (request.method() === "POST") bodies.push(request.postData() ?? ""); });
      const result = await f.runtime.register(loaded, "test-worker");
      expect(result.diagnosticRef).toBeUndefined();
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED", verificationRequired: true, credentialRef: "credential-test", mailboxLeaseRef: "mailbox-test" });
      expect(admit).toHaveBeenCalledOnce();
      expect(submitted).toHaveBeenCalledOnce();
      expect(f.writes()).toBe(1);
      expect(new URLSearchParams(bodies[0]).get("email")).toBe("test@example.invalid");
      expect(new URLSearchParams(bodies[0]).get("password")).toBe("LocalTestPassword123!");
    } finally { await f.context.close(); }
  });

  it("publishes a titled article and supplies its link from a fresh anonymous context", async () => {
    const f = await fixture(`<form method=post action=/publish><label>Title<input type=text name=title required></label><label>Content<textarea name=body required></textarea></label><button type=submit>Publish</button></form>`,
      `<p>Published</p><a href="/posts/one">View post</a>`);
    const target = { url: "https://target.example/article", title: "Test article", description: "Local publication fixture", anchor: "Target", linkFormat: "anchor_html" };
    const publicHtml = `<h1>Test article</h1><a href="${target.url}">Target</a>`;
    try {
      await f.page.route("**/posts/one", (route) => route.fulfill({ status: 200, contentType: "text/html", body: publicHtml }));
      const admit = vi.fn(async () => ({ mutationIntentRef: "mutation-publication" }));
      const verify = vi.fn(async (_ref, input) => {
        expect(input.verification).toMatchObject({ publicUrl: "https://adaptive.example/posts/one", observedHref: target.url, observedAnchor: "Target",
          context: { mode: "ANONYMOUS", initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false } });
        return { kind: "PUBLIC_VERIFICATION_COMPLETED", evidenceId: "isolated-public-evidence" };
      });
      Object.assign(f.repository, { admit, verify, renewPublicVerification: vi.fn(async () => ({ claimExpiresAt: f.loaded.claim.claimExpiresAt })) });
      const withPage = vi.spyOn(f.runtime, "withPage").mockImplementation(async (...args: any[]) => args[3](f.page, f.context));
      vi.spyOn(f.runtime, "goto").mockImplementation(async (...args: any[]) => args[0].goto(args[1]));
      const bodies: string[] = [];
      f.page.on("request", (request) => { if (request.method() === "POST") bodies.push(request.postData() ?? ""); });
      const loaded = { ...f.loaded, current: { accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" },
        execution: { ...f.loaded.execution, targetLink: target, entryPath: "/register", accountRouteKind: "ACCOUNTLESS" } };
      const result = await f.runtime.place(loaded, "test-worker");
      expect(result.diagnosticRef).toBeUndefined();
      expect(result).toMatchObject({ kind: "PLACEMENT_COMPLETED", persistence: "PROVEN", publicUrl: "https://adaptive.example/posts/one" });
      expect(f.writes()).toBe(1);
      expect(admit).toHaveBeenCalledOnce();
      expect(new URLSearchParams(bodies[0]).get("title")).toBe("Test article");
      expect(new URLSearchParams(bodies[0]).get("body")).toContain(target.url);
      withPage.mockImplementation(async (...args: any[]) => {
        const context = await browser.newContext({ serviceWorkers: "block" });
        await context.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: publicHtml }));
        const page = await context.newPage();
        try { return await args[3](page, context); } finally { await context.close(); }
      });
      expect(await f.runtime.verifyPublic({ ...loaded, current: { ...loaded.current, candidatePublicUrl: result.publicUrl } }, "test-worker"))
        .toMatchObject({ kind: "PUBLIC_VERIFICATION_COMPLETED" });
      expect(verify).toHaveBeenCalledOnce();
    } finally { await f.context.close(); }
  });

  it("fills a two-screen form with the same identity and observes the final submit", async () => {
    const f = await fixture(`<form method="post" action="/register">
      <input disabled required aria-label="Invitation"><label>Email<input type="email" name="email" required></label>
      <button type="button" onclick="this.parentElement.innerHTML='<label>Password<input type=password name=password required></label><label>Confirm password<input type=password name=password2 required></label><label>Category<select name=category required><option value></option><option value=tech>Technology</option></select></label><button type=submit>Create account</button>'">Next</button></form>`);
    try {
      const initial = await f.observe();
      expect(inspectCurrentRegistrationCapability(initial)).toMatchObject({ ready: true, contract: { commitMode: "CLIENT_STEP", mailboxRequired: true } });
      const { restateWorkerStructuredPageState } = await import("../worker/src/browser-structured-page-state");
      expect(registrationPlanFromCurrentState(restateWorkerStructuredPageState(initial, { progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } }), "adaptive.example").secretRequirements).toContain("PASSWORD_SECRET_REQUIRED");
      const result = await f.runtime.prepareRegistrationForm(f.page, f.loaded, "test-worker", 1, initial, { email: "test@example.invalid", loginIdentifier: "test-member", password: "LocalTestPassword123!" });
      expect(result.stop?.diagnosticRef).toBeUndefined();
      expect(result.kind).toBe("READY");
      expect(inspectCurrentRegistrationCapability(result.state)).toMatchObject({ ready: true, contract: { commitMode: "SUBMIT" } });
      expect(await f.page.locator("select").inputValue()).toBe("tech");
      expect(await f.page.locator('input[name="password2"]').inputValue()).toBe("LocalTestPassword123!");
      expect(f.writes()).toBe(0);
      expect(f.repository.recordSemanticTransition).toHaveBeenCalledOnce();
    } finally { await f.context.close(); }
  });

  it("blocks a client Next button that secretly sends registration data", async () => {
    const f = await fixture(`<form method="post"><label>Email<input type="email" name="email" required></label><button type="button" onclick="fetch('/register',{method:'POST',body:'registration'}).catch(()=>{})">Next</button></form>`);
    try {
      const result = await f.runtime.prepareRegistrationForm(f.page, f.loaded, "test-worker", 1, await f.observe(), { email: "test@example.invalid", loginIdentifier: "member", password: "LocalTestPassword123!" });
      expect(result.kind).toBe("STOPPED");
      expect(result.stop.diagnosticRef).toMatch(/step_requires_mutation_contract|form_no_progress/);
      expect(f.writes()).toBe(0);
    } finally { await f.context.close(); }
  });

  it("rejects a changed option rather than selecting by a stale index", async () => {
    const f = await fixture(`<form method="post"><label>Email<input type=email name=email required></label><label>Password<input type=password name=password required></label><label>Category<select required><option value></option><option value=tech>Technology</option></select></label><button type=submit>Create account</button></form>`);
    try {
      const state = await f.observe();
      const action = state.actions.find((candidate) => candidate.tool === "SELECT_OPTION")!;
      expect(action.selection?.label).toBe("Technology");
      await f.page.locator('option[value="tech"]').evaluate((node) => node.setAttribute("value", "changed"));
      await expect(selectCurrentOption(f.page, state, action)).rejects.toThrow("SELECT_OPTION_NOT_CURRENT");
    } finally { await f.context.close(); }
  });

  it.each([["Authenticator code", "totp", "text", "MFA"], ["Mobile number", "phone", "tel", "PHONE"]])("reports a missing resource for %s", async (label, name, type, blocker) => {
    const f = await fixture(`<form method=post><label>${label}<input type="${type}" name="${name}" required></label><button type=submit>Verify</button></form>`);
    try { expect((await f.observe()).blockers.some((item) => item.code === blocker)).toBe(true); expect(f.writes()).toBe(0); }
    finally { await f.context.close(); }
  });

  it("does not block registration because a phone field is optional", async () => {
    const f = await fixture(`<form method=post><label>Email<input type=email name=email required></label><label>Password<input type=password name=password required></label><label>Phone<input type=tel name=phone></label><button type=submit>Create account</button></form>`);
    try { expect(inspectCurrentRegistrationCapability(await f.observe()).ready).toBe(true); }
    finally { await f.context.close(); }
  });

  it.each([
    ["<p>Your email address has been verified.</p>", true],
    ["<p>Invalid activation link</p>", false],
    ["<p>Please verify your email</p>", false],
    ["<p>Account not activated</p>", false],
    ["<p>Welcome</p>", false],
    ["<p>Your email will be verified after you enter the code.</p>", false],
    ["<p>Your email must be verified.</p>", false],
    ["<p>Your email address has been successfully verified.</p>", true],
  ])("checks the actual activation effect: %s", async (html, expected) => {
    const f = await fixture(html as string);
    try { expect((await emailVerificationEffect(f.page)).verified).toBe(expected); }
    finally { await f.context.close(); }
  });
});
