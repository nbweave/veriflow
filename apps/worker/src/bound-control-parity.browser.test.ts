import { LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA, computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { hasCaptchaPostSolveMutationGuards, retainRegistrationStepMutationGuard, trackFulfillmentCaptchaResources } from "./captcha-challenge-executor";
import { FulfillmentLiveBrowserRuntime, locatorForAction, targetForAction } from "./fulfillment-live-browser-runtime";

/**
 * K6 I5 real-Chromium controls for extractor-bound DOM targeting (`BoundControl`):
 * 1. Ordinary-page target equality (`BoundControl` vs `locatorForAction`) across REGISTRATION, LOGIN,
 *    VERIFICATION (login-email-code), PLACEMENT, and loose controls when no hidden traps are present.
 * 2. Login-email-confirmation code fill and submit through the real `BoundControl` path (including an
 *    `opacity:0` trap before the code input and submit button).
 * 3. Placement (`PLACE`) fill and `PLACEMENT_WRITE` submit through the real `BoundControl` path.
 * 4. Conservative refusal (`CURRENT_CONTROL_IDENTITY_MISMATCH` / `MUTATION_DISPATCH_NOT_STARTED`) when
 *    a bound DOM node is replaced in place via `node.replaceWith(node.cloneNode(true))`.
 */

const ORIGIN = "https://site.test";

describe("K6 I5 real-Chromium bound-control targeting parity, login-email-code, placement, and node-replacement refusal", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}),
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const makeCommand = (path: string) => ({
    schemaVersion: "browser-execution-command/v1" as const,
    executionRef: "execution-k6-i5",
    operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1",
    runId: "run-1",
    intentId: "attempt-1",
    policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(),
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: ORIGIN, path },
  });

  it("ordinary pages without hidden traps: targetForAction returns BoundControl and resolves to the exact same DOM node as locatorForAction across REGISTRATION, LOGIN, VERIFICATION, PLACEMENT, and loose controls", async () => {
    const pages: Array<{ path: string; html: string; expectedIds: string[] }> = [
      {
        path: "/register",
        html: `<!doctype html><html><body>
          <form method="post" action="/register" id="reg_form">
            <label for="reg_u">Username</label><input type="text" id="reg_u" name="username" required>
            <label for="reg_e">Email</label><input type="email" id="reg_e" name="email" required>
            <label for="reg_p">Password</label><input type="password" id="reg_p" name="password" required>
            <label for="reg_country">Country</label>
            <select id="reg_country" name="country"><option value="">Select</option><option value="us">United States</option></select>
            <input type="checkbox" id="reg_terms" name="terms" required><label for="reg_terms">Agree to terms</label>
            <button type="submit" id="reg_submit">Create account</button>
          </form>
          <button type="button" id="loose_menu">Open menu</button>
        </body></html>`,
        expectedIds: ["reg_u", "reg_e", "reg_p", "reg_country", "reg_terms", "reg_submit", "loose_menu"],
      },
      {
        path: "/login",
        html: `<!doctype html><html><body>
          <form method="post" action="/login" id="login_form">
            <label for="login_e">Email</label><input type="email" id="login_e" name="email" autocomplete="username" required>
            <label for="login_p">Password</label><input type="password" id="login_p" name="password" autocomplete="current-password" required>
            <button type="submit" id="login_submit">Log in</button>
          </form>
        </body></html>`,
        expectedIds: ["login_e", "login_p", "login_submit"],
      },
      {
        path: "/login/confirm",
        html: `<!doctype html><html><body>
          <form method="post" action="/login/confirm" id="code_form">
            <label for="otp_code">Enter verification code</label>
            <input type="text" id="otp_code" name="code" autocomplete="one-time-code" required>
            <button type="submit" id="code_submit">Confirm code</button>
          </form>
        </body></html>`,
        expectedIds: ["otp_code", "code_submit"],
      },
      {
        path: "/profile/edit",
        html: `<!doctype html><html><body>
          <form method="post" action="/profile/edit" id="place_form">
            <label for="site_url">Website</label><input type="url" id="site_url" name="website">
            <label for="bio_text">Bio</label><textarea id="bio_text" name="bio"></textarea>
            <button type="submit" id="place_submit">Save profile</button>
          </form>
        </body></html>`,
        expectedIds: ["site_url", "bio_text", "place_submit"],
      },
    ];

    const context = await browser.newContext();
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        const found = pages.find((entry) => entry.path === url.pathname);
        return route.fulfill({ status: 200, contentType: "text/html", body: found?.html ?? "<!doctype html><html><body>not found</body></html>" });
      });
      const browserPage = await context.newPage();
      expect(typeof browserPage.mainFrame).toBe("function");
      expect(typeof browserPage.evaluateHandle).toBe("function");

      for (const spec of pages) {
        await browserPage.goto(`${ORIGIN}${spec.path}`);
        const state = await extractWorkerStructuredPageState(browserPage, makeCommand(spec.path) as never, new Date().toISOString());
        const controlActions = state.actions.filter((action) => Boolean(action.controlId));
        const seenIds = new Set<string>();

        for (let idx = 0; idx < controlActions.length; idx += 1) {
          const action = controlActions[idx]!;
          const bound = await targetForAction(browserPage, state, action);
          expect(bound.constructor.name).toBe("BoundControl");
          const locator = locatorForAction(browserPage, state, action);

          const token = `k6-node-${spec.path}-${idx}`;
          const boundId = await bound.evaluate((el, stamp) => {
            el.setAttribute("data-k6-probe", String(stamp));
            return el.id;
          }, token);
          const locatorProbe = await locator.evaluate((el) => ({ id: el.id, stamp: el.getAttribute("data-k6-probe") }));
          expect(locatorProbe).toEqual({ id: boundId, stamp: token });
          seenIds.add(boundId);
        }
        expect([...seenIds]).toEqual(expect.arrayContaining(spec.expectedIds));
      }
    } finally {
      await context.close();
    }
  }, 30_000);

  it("login-email-confirmation code fill and submit execute end-to-end through real BoundControl (with opacity:0 traps before code input and submit)", async () => {
    const requests: Array<{ method: string; path: string; body: string; query: string }> = [];
    let loggedInSubmitted = false;
    let codeConfirmed = false;

    const loginHtml = `<!doctype html><html><head><title>Sign in</title></head><body>
      <form method="post" action="/login" id="login_form">
        <input type="text" name="trap_login" style="opacity:0;position:absolute" tabindex="-1" autocomplete="off">
        <label for="login_email">Email</label><input type="email" id="login_email" name="email" autocomplete="username" required>
        <label for="login_pw">Password</label><input type="password" id="login_pw" name="password" autocomplete="current-password" required>
        <a href="/forgot">Forgot password</a>
        <button type="submit" id="login_btn">Sign in</button>
      </form>
      <script>
        document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a[href]")) fetch("/__probe/link-click"); }, true);
        document.getElementById("login_form").addEventListener("submit", (e) => {
          fetch("/__probe/login-submitter?id=" + encodeURIComponent((e.submitter && e.submitter.id) || "none"));
        }, true);
      </script>
    </body></html>`;

    const codeHtml = `<!doctype html><html><head><title>Confirm login code</title></head><body>
      <form method="post" action="/login/confirm" id="confirm_form">
        <input type="text" name="trap_code" style="opacity:0;position:absolute" tabindex="-1" autocomplete="off">
        <label for="otp_code">Confirmation code</label>
        <input type="text" id="otp_code" name="code" autocomplete="one-time-code" required>
        <input type="checkbox" name="trap_box" style="opacity:0;position:absolute">
        <a href="/help/otp">Trouble receiving code?</a>
        <button type="submit" id="verify_submit">Verify code</button>
      </form>
      <script>
        document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a[href]")) fetch("/__probe/link-click"); }, true);
        document.getElementById("confirm_form").addEventListener("submit", (e) => {
          fetch("/__probe/code-submitter?id=" + encodeURIComponent((e.submitter && e.submitter.id) || "none"));
        }, true);
      </script>
    </body></html>`;

    const accountHtml = `<!doctype html><html><head><title>Account</title></head><body>
      <nav><a href="/profile/edit">Edit profile</a><a href="/logout">Log out</a></nav>
    </body></html>`;

    const context = await browser.newContext();
    try {
      await context.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== ORIGIN) return route.abort();
        const body = req.postData() ?? "";
        requests.push({ method: req.method(), path: url.pathname, body, query: url.search });
        if (url.pathname.startsWith("/__probe/")) {
          return route.fulfill({ status: 204, body: "" });
        }
        if (req.method() === "POST" && url.pathname === "/login") {
          loggedInSubmitted = true;
          return route.fulfill({ status: 200, contentType: "text/html", body: codeHtml });
        }
        if (req.method() === "POST" && url.pathname === "/login/confirm") {
          const params = new URLSearchParams(body);
          if (params.get("code") === "482913") codeConfirmed = true;
          return route.fulfill({ status: 200, contentType: "text/html", body: codeConfirmed ? accountHtml : codeHtml });
        }
        if (url.pathname === "/login/confirm") {
          return route.fulfill({ status: 200, contentType: "text/html", body: codeConfirmed ? accountHtml : codeHtml });
        }
        if (url.pathname === "/account") {
          return route.fulfill({ status: 200, contentType: "text/html", body: codeConfirmed ? accountHtml : loginHtml });
        }
        return route.fulfill({ status: 200, contentType: "text/html", body: loggedInSubmitted && codeConfirmed ? accountHtml : loginHtml });
      });

      const browserPage = await context.newPage();
      const claimExpiresAt = new Date(Date.now() + 90_000).toISOString();
      const admitCalls: Array<Record<string, unknown>> = [];
      const repository = {
        admit: vi.fn(async (_workRef: string, payload: Record<string, unknown>) => {
          admitCalls.push(payload);
          return payload.verificationArtifactRef
            ? { mutationIntentRef: "confirm-mutation-1" }
            : { mutationIntentRef: "login-mutation-1" };
        }),
        leaseLoginEmailConfirmation: vi.fn(async () => ({
          kind: "READY" as const,
          claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        })),
        waitForLoginEmailConfirmation: vi.fn(async () => ({
          kind: "CODE" as const,
          artifactRef: "0123456789abcdef01234567",
          code: "482913",
        })),
        consumeLoginEmailConfirmation: vi.fn(async () => ({ consumed: true })),
        recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
      };
      const authStates = {
        save: vi.fn(async () => "fulfillment_auth_0123456789abcdef0123456789abcdef01234567"),
        load: vi.fn(),
        remove: vi.fn(),
      };
      const runtime = new FulfillmentLiveBrowserRuntime(
        {} as never,
        repository as never,
        undefined,
        vi.fn(async () => ({ loginIdentifier: "member@example.test", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never,
        authStates as never,
      );
      vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
      vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
      vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
      vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
        const state = args[2] as StructuredPageState;
        return state.actions.filter((action) =>
          (action.tool === "FILL" && ["EMAIL", "LOGIN_IDENTIFIER", "USERNAME", "PASSWORD"].includes(String(action.valueRef)))
          || action.derivedIntent === "LOGIN_SUBMIT");
      });

      const loaded = {
        claim: {
          workRef: "work_login_i5",
          fulfillmentRef: "fulfillment:login_i5",
          runId: "run-1",
          kind: "CLEAN_LOGIN",
          generation: 1,
          claimAttempt: 1,
          claimExpiresAt,
          allowedEffects: "LIVE",
        },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: ORIGIN, domain: "site.test" },
        execution: {
          conveyorAttemptId: "attempt-1",
          leaseOwner: "owner-1",
          leaseGeneration: 1,
          entryPath: "/login",
          accountRouteKind: "EXISTING_ACCOUNT",
          existingCredentialRef: "credential-1",
          targetLink: { id: "target-1", url: "https://target.example/guide", anchor: "Guide", linkFormat: "plain_url" },
          credential: {
            kind: "EXISTING_ACCOUNT",
            siteId: "site-1",
            credentialId: "credential-1",
            emailAccountId: "mail-1",
            email: "member@example.test",
            credentialSecretRef: "site-secret-1",
            emailSecretRef: "mail-secret-1",
          },
          loginEmailConfirmation: {
            schema: LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA,
            credentialRef: "credential-1",
            siteHost: "site.test",
            mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
            maxConfirmationSubmits: 1,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
        },
        current: {},
      };

      const result = await runtime.execute(loaded as never, "worker-1") as any;
      expect(result).toMatchObject({
        kind: "CLEAN_LOGIN_COMPLETED",
        credentialRef: "credential-1",
        mutationIntentRef: "login-mutation-1",
        loginEmailConfirmation: {
          state: "SUBMITTED",
          mutationIntentRef: "confirm-mutation-1",
          dispatch: "CONFIRMED",
          codeFormCleared: true,
        },
      });
      expect(repository.leaseLoginEmailConfirmation).toHaveBeenCalledTimes(1);
      expect(repository.waitForLoginEmailConfirmation).toHaveBeenCalledTimes(1);
      expect(repository.consumeLoginEmailConfirmation).toHaveBeenCalledTimes(1);
      expect(admitCalls).toHaveLength(2);
      expect(admitCalls[1]).toMatchObject({ verificationArtifactRef: "0123456789abcdef01234567", verificationValue: "482913" });

      expect(requests.filter((r) => r.path === "/__probe/link-click")).toEqual([]);
      expect(requests.filter((r) => r.path === "/__probe/login-submitter").map((r) => r.query)).toEqual(["?id=login_btn"]);
      expect(requests.filter((r) => r.path === "/__probe/code-submitter").map((r) => r.query)).toEqual(["?id=verify_submit"]);

      const loginPosts = requests.filter((r) => r.method === "POST" && r.path === "/login");
      expect(loginPosts).toHaveLength(1);
      const loginParams = new URLSearchParams(loginPosts[0]!.body);
      expect({ trap: loginParams.get("trap_login"), email: loginParams.get("email"), password: loginParams.get("password") })
        .toEqual({ trap: "", email: "member@example.test", password: "Aa1!correcthorsebatt" });

      const codePosts = requests.filter((r) => r.method === "POST" && r.path === "/login/confirm");
      expect(codePosts).toHaveLength(1);
      const codeParams = new URLSearchParams(codePosts[0]!.body);
      expect({ trap: codeParams.get("trap_code"), trapBox: codeParams.get("trap_box"), code: codeParams.get("code") })
        .toEqual({ trap: "", trapBox: null, code: "482913" });
    } finally {
      await context.close();
    }
  }, 30_000);

  it("placement (PLACE) fill and PLACEMENT_WRITE submit execute end-to-end through real BoundControl (with opacity:0 traps before website and submit)", async () => {
    const requests: Array<{ method: string; path: string; body: string; query: string }> = [];
    let savedWebsite = "";
    let savedBio = "";

    const renderEditHtml = () => `<!doctype html><html><head><title>Edit Profile</title></head><body>
      <nav><a href="/u/member">Public profile</a><a href="/logout">Log out</a></nav>
      <form method="post" action="/profile/edit" id="profile_form">
        <input type="text" name="trap_field" style="opacity:0;position:absolute" tabindex="-1" autocomplete="off">
        <label for="website_url">Website</label>
        <input type="url" id="website_url" name="website" value="${savedWebsite}">
        <label for="bio_text">Bio</label>
        <textarea id="bio_text" name="bio">${savedBio}</textarea>
        <input type="checkbox" name="trap_check" style="opacity:0;position:absolute">
        <a href="/terms">Community rules</a>
        <button type="submit" id="save_profile">Save profile</button>
      </form>
      <script>
        document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a[href]")) fetch("/__probe/link-click"); }, true);
        document.getElementById("profile_form").addEventListener("submit", (e) => {
          fetch("/__probe/place-submitter?id=" + encodeURIComponent((e.submitter && e.submitter.id) || "none"));
        }, true);
      </script>
    </body></html>`;

    const renderPublicHtml = () => `<!doctype html><html><head><title>Member Profile</title></head><body>
      <h1>Member</h1>
      ${savedWebsite ? `<p class="website"><a href="${savedWebsite}">${savedWebsite}</a></p>` : ""}
      <p class="bio">${savedBio}</p>
    </body></html>`;

    const context = await browser.newContext();
    try {
      await context.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== ORIGIN) return route.abort();
        const body = req.postData() ?? "";
        requests.push({ method: req.method(), path: url.pathname, body, query: url.search });
        if (url.pathname.startsWith("/__probe/")) {
          return route.fulfill({ status: 204, body: "" });
        }
        if (req.method() === "POST" && url.pathname === "/profile/edit") {
          const params = new URLSearchParams(body);
          savedWebsite = params.get("website") ?? "";
          savedBio = params.get("bio") ?? "";
          return route.fulfill({ status: 200, contentType: "text/html", body: renderPublicHtml() });
        }
        if (url.pathname === "/u/member") {
          return route.fulfill({ status: 200, contentType: "text/html", body: renderPublicHtml() });
        }
        return route.fulfill({ status: 200, contentType: "text/html", body: renderEditHtml() });
      });

      const browserPage = await context.newPage();
      const repository = {
        admit: vi.fn(async () => ({ mutationIntentRef: "place-mutation-1" })),
        recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
      };
      const authStates = {
        save: vi.fn(async () => "fulfillment_auth_0123456789abcdef0123456789abcdef01234567"),
        load: vi.fn(async () => ({ contextGeneration: 2, storageState: { cookies: [], origins: [] } })),
        remove: vi.fn(),
      };
      const runtime = new FulfillmentLiveBrowserRuntime(
        {} as never,
        repository as never,
        undefined,
        vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never,
        authStates as never,
      );
      vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
      vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
      vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
      vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
        const state = args[2] as StructuredPageState;
        return state.actions.filter((action) =>
          (action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)))
          || action.derivedIntent === "PLACEMENT_WRITE");
      });

      const loaded = {
        claim: {
          workRef: "work_place_i5",
          fulfillmentRef: "fulfillment:place_i5",
          runId: "run-1",
          kind: "PLACE",
          generation: 1,
          claimAttempt: 1,
          claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          allowedEffects: "LIVE",
        },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: ORIGIN },
        execution: {
          conveyorAttemptId: "attempt-1",
          leaseOwner: "owner-1",
          leaseGeneration: 1,
          entryPath: "/profile/edit",
          authStateRef: "fulfillment_auth_0123456789abcdef0123456789abcdef01234567",
          placementHint: { preferredEditUrl: `${ORIGIN}/profile/edit`, expectedPublicProfileUrl: `${ORIGIN}/u/member` },
          accountRouteKind: "EXISTING_ACCOUNT",
          existingCredentialRef: "credential-1",
          targetLink: { id: "target-1", url: "https://target.example/guide", anchor: "Guide", linkFormat: "plain_url" },
          credential: {
            kind: "EXISTING_ACCOUNT",
            siteId: "site-1",
            credentialId: "credential-1",
            emailAccountId: "mail-1",
            email: "member@example.test",
            credentialSecretRef: "site-secret-1",
            emailSecretRef: "mail-secret-1",
          },
        },
        current: { accountRoute: "ACCOUNT_REQUIRED", accountState: "CLEAN_LOGIN_PROVEN" },
      };

      const result = await runtime.execute(loaded as never, "worker-1") as any;
      expect(result).toMatchObject({
        kind: "PLACEMENT_COMPLETED",
        mutationIntentRef: "place-mutation-1",
        publicUrl: `${ORIGIN}/u/member`,
        persistence: "PROVEN",
        dispatch: "CONFIRMED",
      });
      expect(repository.admit).toHaveBeenCalledTimes(1);
      expect(requests.filter((r) => r.path === "/__probe/link-click")).toEqual([]);
      expect(requests.filter((r) => r.path === "/__probe/place-submitter").map((r) => r.query)).toEqual(["?id=save_profile"]);

      const placePosts = requests.filter((r) => r.method === "POST" && r.path === "/profile/edit");
      expect(placePosts).toHaveLength(1);
      const placeParams = new URLSearchParams(placePosts[0]!.body);
      expect({
        trapField: placeParams.get("trap_field"),
        trapCheck: placeParams.get("trap_check"),
        website: placeParams.get("website"),
      }).toEqual({
        trapField: "",
        trapCheck: null,
        website: "https://target.example/guide",
      });
    } finally {
      await context.close();
    }
  }, 30_000);

  it("replaced-node refusal control: in-place node.replaceWith(node.cloneNode(true)) causes BoundControl to refuse conservatively without filling or submitting", async () => {
    const regHtml = `<!doctype html><html><head><title>Register</title></head><body>
      <form method="post" action="/register" id="register">
        <label for="u">Username</label><input type="text" id="u" name="username" required>
        <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
        <label for="p">Password</label><input type="password" id="p" name="password" required>
        <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>
        <button type="submit" id="sign_submit">Let's Go !</button>
      </form>
      <script>
        document.getElementById("register").addEventListener("submit", () => { fetch("/__probe/submitted"); }, true);
      </script>
    </body></html>`;

    const requests: Array<{ method: string; path: string; body: string }> = [];
    const context = await browser.newContext();
    try {
      await context.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== ORIGIN) return route.abort();
        requests.push({ method: req.method(), path: url.pathname, body: req.postData() ?? "" });
        if (url.pathname.startsWith("/__probe/")) return route.fulfill({ status: 204, body: "" });
        return route.fulfill({ status: 200, contentType: "text/html", body: regHtml });
      });

      const browserPage = await context.newPage();
      await browserPage.goto(`${ORIGIN}/register`);
      const initial = await extractWorkerStructuredPageState(browserPage, makeCommand("/register") as never, new Date().toISOString());

      // 1. Direct targetForAction BoundControl bound before replaceWith refuses fill() on disconnected handle, leaving the clone untouched.
      const passwordAction = initial.actions.find((action) => action.tool === "FILL" && action.valueRef === "PASSWORD")!;
      const boundPassword = await targetForAction(browserPage, initial, passwordAction);
      await browserPage.evaluate(() => {
        const pw = document.getElementById("p")!;
        pw.replaceWith(pw.cloneNode(true));
      });
      await expect(boundPassword.fill("ShouldNeverLand1!")).rejects.toThrow("CURRENT_CONTROL_IDENTITY_MISMATCH");
      expect(await browserPage.locator("#p").inputValue()).toBe("");

      // 2. Full REGISTER runtime (guarded clickMutationAction): replacing #sign_submit with an identical clone
      //    (`btn.replaceWith(btn.cloneNode(true))`) AFTER BoundControl binds `target` (during FormData contract inspection,
      //    which fires `formdata` right before `clickIfStillObserved`) causes `clickIfStillObserved` to see `isConnected === false`
      //    and refuse with `MUTATION_DISPATCH_NOT_STARTED` (0 POSTs), whereas a positional/label locator would click the clone.
      await browserPage.goto(`${ORIGIN}/register`);
      const observed = await extractWorkerStructuredPageState(browserPage, makeCommand("/register") as never, new Date().toISOString());
      const { hashes: _hashes, ...body } = observed;
      const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
      const state = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
      const deadlineAt = Date.now() + 60_000;
      let guardActive = false;

      const repository = {
        renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
        bindRegistrationResources: vi.fn(async () => ({
          credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
          mailReservationRef: "mailbox-1",
        })),
        admit: vi.fn(async () => {
          await browserPage.evaluate(() => {
            document.getElementById("register")!.addEventListener("formdata", () => {
              const btn = document.getElementById("sign_submit")!;
              btn.replaceWith(btn.cloneNode(true));
              fetch("/__probe/replaced-on-formdata");
            }, { once: true });
          });
          return { mutationIntentRef: "reg-mutation-1" };
        }),
        markRegistrationSubmitted: vi.fn(),
        recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
      };
      const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
      const runtime = new FulfillmentLiveBrowserRuntime(
        {} as never,
        repository as never,
        undefined,
        vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never,
        authStates as never,
      );
      vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => args[3](browserPage, context));
      vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => browserPage.goto(args[1] as string));
      vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => {
        await trackFulfillmentCaptchaResources(browserPage);
        await retainRegistrationStepMutationGuard(browserPage, deadlineAt);
        guardActive = hasCaptchaPostSolveMutationGuards(browserPage);
        return { kind: "CLEARED", state: args[3] };
      });
      vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
        const s = args[2] as StructuredPageState;
        const fills = s.actions.filter((a) => a.tool === "FILL" && ["USERNAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION"].includes(String(a.valueRef)));
        const submit = s.actions.filter((a) => a.derivedIntent === "REGISTRATION_SUBMIT");
        return s.controls.some((c) => c.semanticRole === "PASSWORD" && c.completion === "EMPTY") ? fills : submit;
      });

      const result = await runtime.execute({
        claim: {
          workRef: "work_reg_replace",
          fulfillmentRef: "fulfillment:reg_replace",
          runId: "run-1",
          kind: "REGISTER",
          generation: 1,
          claimAttempt: 1,
          claimExpiresAt: new Date(deadlineAt).toISOString(),
          allowedEffects: "LIVE",
        },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: ORIGIN },
        execution: {
          conveyorAttemptId: "attempt-1",
          leaseOwner: "owner-1",
          leaseGeneration: 1,
          entryPath: "/register",
          accountRouteKind: "FRESH_REGISTRATION",
          existingCredentialRef: null,
          targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
        },
        current: { latestPageState: state },
      } as never, "worker-1") as any;

      expect(guardActive).toBe(true);
      expect(requests.filter((r) => r.path === "/__probe/replaced-on-formdata")).toHaveLength(1);
      expect(result).toMatchObject({
        kind: "MUTATION_DISPATCH_NOT_STARTED",
        operation: "REGISTRATION_SUBMIT",
        diagnosticRef: "captcha_canonical:registration_submit:not_dispatched:action_failed:none",
      });
      expect(repository.markRegistrationSubmitted).not.toHaveBeenCalled();
      expect(requests.filter((r) => r.method === "POST")).toEqual([]);
      expect(requests.filter((r) => r.path === "/__probe/submitted")).toEqual([]);
    } finally {
      await context.close();
    }
  }, 30_000);
});
