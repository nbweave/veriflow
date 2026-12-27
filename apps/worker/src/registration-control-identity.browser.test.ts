import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime, targetForAction } from "./fulfillment-live-browser-runtime";

/**
 * Exact control identity. The extractor's visibility rule excludes opacity:0 and aria-hidden elements; Playwright's
 * :visible keeps them. A worker that locates the observed control by ":visible nth(i)" acts one element off after such
 * an element (reproduced 2026-09-28: the admitted "submit" click opened the Privacy Policy link). Real Chromium, request
 * interception only; every request is recorded, including GETs a wrong click would cause.
 */
const FIELDS = `
  <label for="u">Username</label><input type="text" id="u" name="username" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
  <label for="p">Password</label><input type="password" id="p" name="password" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>`;
const LINKS = `<p><a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a></p>`;
const page = (opts: { beforeForm?: string; beforeFields?: string; beforeSubmit?: string; onFirstInput?: string; onPasswordFocus?: string }) =>
  `<!doctype html><html><head><title>Register</title></head><body>${opts.beforeForm ?? ""}
<form method="post" action="/register" id="register">${opts.beforeFields ?? ""}${FIELDS}${opts.beforeSubmit ?? ""}${LINKS}
  <button type="submit" id="sign_submit">Let's Go !</button>
</form>
<script>
  // Probes: every link click, and the submitter of every submit, are reported, so both are measured directly.
  document.addEventListener("click", (event) => { if (event.target.closest && event.target.closest("a[href]")) fetch("/__probe/link-click"); }, true);
  document.getElementById("register").addEventListener("submit", (event) => { fetch("/__probe/submitter?id=" + encodeURIComponent((event.submitter && event.submitter.id) || "none")); }, true);
  let first = true;
  document.addEventListener("input", () => { if (!first) return; first = false; ${opts.onFirstInput ?? ""} }, true);
  let focused = false;
  document.getElementById("p").addEventListener("focus", () => { if (focused) return; focused = true; ${opts.onPasswordFocus ?? ""} });
</script></body></html>`;

describe("exact control identity: every action lands on the observed element, or nothing is done", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function site(html: string) {
    const requests: Array<{ method: string; path: string; body: string; query?: string }> = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      requests.push({ method: request.method(), path: url.pathname, body: request.postData() ?? "", query: url.search });
      if (request.method() === "POST") return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div role=\"status\">Your account has been created</div><a href=\"/logout\">Log out</a></body></html>" });
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? html : "<!doctype html><html><body>other page</body></html>" });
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
  function harness(browserPage: Page, context: BrowserContext, onAdmit?: () => Promise<void>) {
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
    vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
    // The route: the credential FILLs, then the submit.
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
  async function run(html: string, onAdmit?: (page: Page) => Promise<void>) {
    const { context, browserPage, requests } = await site(html);
    try {
      const observed = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
      const { hashes: _hashes, ...body } = observed;
      const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
      const state = { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
      const { runtime, loaded } = harness(browserPage, context, onAdmit ? () => onAdmit(browserPage) : undefined);
      const result = await runtime.execute(loaded(state) as never, "worker-1").catch((error: unknown) => ({ kind: "THREW", error: String(error) })) as any;
      const values = await browserPage.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll<HTMLInputElement>("input")).map((input) => [input.name || input.id, input.value])))
        .catch(() => ({ page: "navigated" }));
      return { result, requests, values };
    } finally { await context.close(); }
  }
  const posts = (requests: Array<{ method: string; path: string; body: string }>) => requests.filter((request) => request.method === "POST");
  const wrongGets = (requests: Array<{ method: string; path: string }>) => requests.filter((request) => request.method === "GET" && request.path !== "/register" && !request.path.startsWith("/__probe/"));
  const linkClicks = (requests: Array<{ path: string }>) => requests.filter((request) => request.path === "/__probe/link-click").length;
  const expectCleanSubmit = (requests: Array<{ method: string; path: string; body: string; query?: string }>, extra: Record<string, string | null> = {}) => {
    expect(wrongGets(requests)).toEqual([]);                          // no link was followed (Terms, Privacy Policy)
    expect(linkClicks(requests)).toBe(0);                             // and no link received a click at all
    expect(requests.filter((request) => request.path === "/__probe/submitter").map((request) => request.query)).toEqual(["?id=sign_submit"]); // the one submit came from the intended submit
    expect(posts(requests)).toHaveLength(1);                          // exactly one submission, by the intended submit
    const body = new URLSearchParams(posts(requests)[0]!.body);
    expect({ username: body.get("username"), email: body.get("email"), password: body.get("password"), confirm: body.get("confirm_password"), ...Object.fromEntries(Object.keys(extra).map((key) => [key, body.get(key)])) })
      .toEqual({ username: "member", email: "member@example.test", password: "Aa1!correcthorsebatt", confirm: "Aa1!correcthorsebatt", ...extra });
  };

  it("drift guard: every observed control of a form mixing every hidden kind binds to its own element (runtime rule = extractor rule)", async () => {
    const hidden = [`hidden`, `style="visibility:hidden"`, `style="display:none"`, `style="opacity:0"`, `aria-hidden="true"`, `style="width:0;height:0;padding:0;border:0;display:inline-block;overflow:hidden"`];
    const mixed = hidden.map((attrs, index) => `<input type="text" aria-label="hidden ${index}" ${attrs}><input type="text" aria-label="shown ${index}">`).join("")
      + `<div style="display:none"><input type="text" aria-label="in hidden ancestor"></div><button type="button" aria-label="shown button">b</button>`;
    const html = `<!doctype html><html><body><form method="post" action="/x" style="opacity:0;position:absolute"><input aria-label="ghost form field"></form>
      <form method="post" action="/register">${mixed}</form><button type="button" aria-label="loose shown">L</button></body></html>`;
    const { context, browserPage } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
      const observed = state.controls.filter((control) => control.accessibleName);
      // The extractor observes the zero-size field (it has a client rect) and none of the other hidden kinds.
      expect(observed.map((control) => control.accessibleName)).toEqual([
        "shown 0", "shown 1", "shown 2", "shown 3", "shown 4", "hidden 5", "shown 5", "shown button", "loose shown",
      ]);
      expect(observed.some((control) => /^hidden [0-4]$|ghost|ancestor/u.test(control.accessibleName!))).toBe(false);
      for (const control of observed) {
        const action = { controlId: control.controlId, tool: control.kind === "BUTTON" ? "CLICK" : "FILL", derivedIntent: "NON_MUTATING_CONTROL" } as StructuredPageState["actions"][number];
        const target = await targetForAction(browserPage, state, action);
        expect(await target.evaluate((element) => element.getAttribute("aria-label"))).toBe(control.accessibleName);
      }
    } finally { await context.close(); }
  });

  const traps: Array<[string, string]> = [
    ["an opacity:0 honeypot field", `<input type="text" name="website" style="opacity:0;position:absolute" tabindex="-1" autocomplete="off">`],
    ["an aria-hidden field", `<input type="text" name="website" aria-hidden="true" tabindex="-1">`],
    ["a field inside an aria-hidden ancestor", `<div aria-hidden="true"><input type="text" name="website" tabindex="-1"></div>`],
    ["a display:none field", `<input type="text" name="website" style="display:none">`],
    ["a field inside a display:none ancestor", `<div style="display:none"><input type="text" name="website"></div>`],
  ];
  for (const [name, trap] of traps) {
    it(`${name} before the real fields: every fill lands on its own field, one clean submit`, async () => {
      const { result, requests } = await run(page({ beforeFields: trap }));
      expectCleanSubmit(requests, { website: "" });
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
  }
  it("an opacity:0 checkbox just before the links and the submit: the Privacy Policy link gets zero clicks and the POST comes from the submit", async () => {
    const { result, requests } = await run(page({ beforeSubmit: `<input type="checkbox" name="newsletter" style="opacity:0;position:absolute">` }));
    expectCleanSubmit(requests, { newsletter: null });
    expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
  });
  it("surface indexing: an opacity:0 search form before the registration form does not shift the form", async () => {
    const { result, requests } = await run(page({ beforeForm: `<form action="/search" style="opacity:0;position:absolute"><input type="search" name="q"><button>Go</button></form>` }));
    expectCleanSubmit(requests);
    expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
  });
  it("DOM changed after observation, before resolution (a field inserted before the password on the first input): nothing is typed into it, nothing is submitted", async () => {
    const { requests, values } = await run(page({ onFirstInput: `document.getElementById("p").insertAdjacentHTML("beforebegin", '<label for="promo">Promo code</label><input type="text" id="promo" name="promo">');` }));
    expect(posts(requests)).toEqual([]);
    expect((values as Record<string, string>).promo ?? "").toBe("");
  });
  it("form ownership changed before the action (the password is moved out of the form by an earlier fill): the password is not filled, nothing is submitted", async () => {
    const { requests, values } = await run(page({ onFirstInput: `document.body.appendChild(document.getElementById("p"));` }));
    expect((values as Record<string, string>).password).toBe("");
    expect(posts(requests)).toEqual([]);
    expect(wrongGets(requests)).toEqual([]);
  });
  it("RESIDUAL, pinned: ownership changed BY the action itself (the page moves the password out on its own focus event, inside the fill): the intended element gets its value, the next step's revalidation stops, nothing is submitted", async () => {
    const { requests, values } = await run(page({ onPasswordFocus: `document.body.appendChild(document.getElementById("p"));` }));
    expect((values as Record<string, string>).password).toBe("Aa1!correcthorsebatt");   // the same, intended element
    expect(posts(requests)).toEqual([]);
    expect(wrongGets(requests)).toEqual([]);
  });
  it("kind changed at the same position with the same name (after admission the submit becomes a link \"Let's Go !\" to the Privacy Policy): NOT STARTED, the link is never clicked", async () => {
    const { result, requests } = await run(page({}), async (browserPage) => {
      await browserPage.evaluate(() => { document.getElementById("sign_submit")!.outerHTML = '<a href="/terms/privacy-policy" id="sign_submit">Let\'s Go !</a>'; });
    });
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED" });
    expect(linkClicks(requests)).toBe(0);
    expect(wrongGets(requests)).toEqual([]);
    expect(posts(requests)).toEqual([]);
  });
  it("identity changed at the submit, after admission (a button inserted before it): the submit is NOT STARTED, not uncertain, and nothing is sent", async () => {
    const { result, requests } = await run(page({}), async (browserPage) => {
      await browserPage.evaluate(() => document.getElementById("sign_submit")!.insertAdjacentHTML("beforebegin", '<button type="button" id="help">Help</button>'));
    });
    expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT" });
    expect(posts(requests)).toEqual([]);
    expect(linkClicks(requests)).toBe(0);
  });
  it("DOM changed between resolution and action (a field inserted before the password when it is focused): the bound element itself is filled, never the new one", async () => {
    const { requests, values } = await run(page({ onPasswordFocus: `document.getElementById("p").insertAdjacentHTML("beforebegin", '<input type="text" id="promo" name="promo">');` }));
    expect((values as Record<string, string>).promo ?? "").toBe("");
    for (const request of posts(requests)) expect(new URLSearchParams(request.body).get("promo") ?? "").toBe("");
    expect(wrongGets(requests)).toEqual([]);
  });
  for (const type of ["button", "reset"] as const) {
    it(`the same submit element becomes type=${type} after admission (same name, same place): NOT STARTED, nothing clicked or sent`, async () => {
      const { result, requests } = await run(page({}), async (browserPage) => {
        await browserPage.evaluate((to) => {
          const submit = document.getElementById("sign_submit") as HTMLButtonElement;
          submit.type = to;
          submit.addEventListener("click", () => { fetch("/__probe/changed-submit-click"); });
        }, type);
      });
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT" });
      expect(requests.filter((request) => request.path === "/__probe/changed-submit-click")).toEqual([]);
      expect(posts(requests)).toEqual([]);
    });
  }
  // RACE on the plain (unguarded) submit path, characterized: the page changes DURING Playwright's own click, after the
  // runtime's revalidation. Playwright's hit-target check cancels a press that lands on another element, so no other
  // element is activated. The click then fails (bounded here by a 2 s action timeout), and because the click may have
  // started, the outcome is UNCERTAIN, never NOT_STARTED and never a completed registration.
  for (const [name, on, change] of [
    ["a link is put over the submit on the mouse move", "mousemove", `const r = submit.getBoundingClientRect(); document.body.insertAdjacentHTML("beforeend", '<a href="/terms/privacy-policy" style="position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;z-index:10;background:#fff">Privacy</a>');`],
    ["the submit is replaced by a link on the press", "mousedown", `submit.outerHTML = '<a href="/terms/privacy-policy" id="sign_submit">Let&#39;s Go !</a>';`],
  ] as const) {
    it(`RACE, characterized: ${name}: no link is followed, nothing is posted, and the submit is UNCERTAIN`, async () => {
      const { result, requests } = await run(page({}), async (browserPage) => {
        browserPage.setDefaultTimeout(2_000);
        await browserPage.evaluate(({ on, change }) => {
          const submit = document.getElementById("sign_submit")!;
          submit.addEventListener(on, new Function("submit", "event", change).bind(null, submit) as EventListener, { once: true });
        }, { on, change });
      });
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT" });
      expect(linkClicks(requests)).toBe(0);
      expect(wrongGets(requests)).toEqual([]);
      expect(posts(requests)).toEqual([]);
    }, 15_000);
  }
});
