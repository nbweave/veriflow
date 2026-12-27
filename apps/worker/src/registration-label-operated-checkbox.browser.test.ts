import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";

/**
 * CHECK_VIA_LABEL: a checkbox that is itself not visible and is operated through its one visible label (fixture's
 * accept_terms, O2 2026-09-28), and the exact control identity the worker acts on. Real Chromium, request interception
 * only; every request is recorded. Observation cases pin what is and is not represented; runtime cases pin that a
 * check happens only with route CHECK authority, through a plain-text point of the label, on the observed control.
 */
const TERMS = `By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a>`;
const FIELDS = `
  <label for="u">Username</label><input type="text" id="u" name="username" autocomplete="off" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" autocomplete="off" required>
  <label for="p">Password</label><input type="password" id="p" name="password" autocomplete="off" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" autocomplete="off" required>`;
const SCRIPT = (afterFirstFill = "") => `<script>
  function activateButton(element) { document.getElementById("sign_submit").disabled = !element.checked; }
  const box = document.getElementById("accept_terms"); if (box && box.checked) document.getElementById("sign_submit").disabled = false;
  // Every label click is reported by a probe request, so "nothing was clicked" is measured.
  document.addEventListener("click", (event) => { if (event.target.closest && event.target.closest("label")) fetch("/__probe/label-click"); }, true);
  // A page change after observation: it runs on the first fill, between the plan and the CHECK.
  let changed = false;
  document.addEventListener("input", () => { if (changed) return; changed = true; ${afterFirstFill} }, true);
</script>`;
const STYLE = `<style>.visually-hidden { position: absolute; opacity: 0; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }</style>`;
const register = (inner: string, before = "", afterFirstFill = "") => `<!doctype html><html><head><title>Register</title>${STYLE}</head><body>
<form method="post" action="/register" id="register">${before}${FIELDS}${inner}
  <button type="submit" id="sign_submit" disabled>Let's Go !</button>
</form>${SCRIPT(afterFirstFill)}</body></html>`;
const styled = (attrs = `style="display:none"`, label = TERMS) =>
  `<input type="checkbox" name="accept_terms" id="accept_terms" onchange="activateButton(this)" ${attrs}><label for="accept_terms">${label}</label>`;

describe("CHECK_VIA_LABEL and exact control identity", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function site(html: string) {
    const requests: Array<{ method: string; path: string; body: string }> = [];
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      requests.push({ method: request.method(), path: url.pathname, body: request.postData() ?? "" });
      if (request.method() === "POST") {
        return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body><div role=\"status\">Your account has been created</div><a href=\"/logout\">Log out</a></body></html>" });
      }
      return route.fulfill({ status: 200, contentType: "text/html", body: url.pathname === "/register" ? html : "<!doctype html><html><body>other</body></html>" });
    });
    const page = await context.newPage();
    await page.goto(`${origin}/register`);
    return { context, page, requests };
  }

  const command = {
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path: "/register" },
  };
  async function observe(page: Page): Promise<StructuredPageState> {
    const observed = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
    const { hashes: _hashes, ...body } = observed;
    const durable = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
    return { ...durable, hashes: computeStructuredPageStateHashes(durable, observed.hashes.familyFingerprint) };
  }
  const checkboxes = (state: StructuredPageState) => state.controls.filter((control) => control.kind === "CHECKBOX");

  describe("observation", () => {
    async function checkboxShape(html: string) {
      const { context, page } = await site(html);
      try {
        const state = await observe(page);
        return checkboxes(state).map((control) => ({
          capabilities: control.capabilities, completion: control.completion,
          check: state.actions.some((action) => action.tool === "CHECK" && action.controlId === control.controlId),
        }));
      } finally { await context.close(); }
    }

    it("the O2 shape (display:none checkbox, visible label with two links) is one CHECK_VIA_LABEL control with a CHECK action", async () => {
      expect(await checkboxShape(register(styled()))).toEqual([{ capabilities: ["CHECK_VIA_LABEL"], completion: "UNCHECKED", check: true }]);
    });
    it("already checked: represented as CHECKED, with no CHECK action", async () => {
      expect(await checkboxShape(register(styled(`style="display:none" checked`)))).toEqual([{ capabilities: ["CHECK_VIA_LABEL"], completion: "CHECKED", check: false }]);
    });
    const absent: Array<[string, string]> = [
      ["a truly hidden checkbox with no label", `<input type="checkbox" name="accept_terms" id="accept_terms" style="display:none">`],
      ["an <input type=hidden> field", `<input type="hidden" name="accept_terms" value="1">`],
      ["a hidden checkbox whose label is hidden too", `<input type="checkbox" id="accept_terms" style="display:none"><label for="accept_terms" style="display:none">${TERMS}</label>`],
      ["an unrelated visible label (it labels another control)", `<input type="checkbox" id="accept_terms" style="display:none"><label for="u">${TERMS}</label>`],
      ["two labels for the one checkbox (ambiguous)", `${styled()}<label for="accept_terms">I agree</label>`],
      ["a label that holds another control (hostile)", `<input type="checkbox" id="accept_terms" style="display:none"><label for="accept_terms">I agree <input type="text" name="extra"></label>`],
      ["a label that is only a link (no plain-text point)", `<input type="checkbox" id="accept_terms" style="display:none"><label for="accept_terms"><a href="/terms/terms">Terms of Use</a></label>`],
      ["a label inside a link container", `<input type="checkbox" id="accept_terms" style="display:none"><a href="/terms/terms"><label for="accept_terms">${TERMS}</label></a>`],
      ["a label that is only link-like elements (role=link, onclick)", `<input type="checkbox" id="accept_terms" style="display:none"><label for="accept_terms"><span role="link" tabindex="0">Terms of Use</span> <span onclick="window.open('/terms/terms')">Privacy</span></label>`],
      ["a disabled checkbox", styled(`style="display:none" disabled`)],
      ["a checkbox inside a disabled fieldset", `<fieldset disabled>${styled()}</fieldset>`],
      ["a label inside an inert container", `<input type="checkbox" id="accept_terms" style="display:none"><div inert><label for="accept_terms">${TERMS}</label></div>`],
      ["an aria-disabled checkbox", styled(`style="display:none" aria-disabled="true"`)],
    ];
    for (const [name, inner] of absent) {
      it(`not represented: ${name}`, async () => {
        expect(await checkboxShape(register(inner))).toEqual([]);
      });
    }
    it("not represented: a label in ANOTHER form", async () => {
      const html = `<!doctype html><html><body><form method="post" action="/register">${FIELDS}<input type="checkbox" id="accept_terms" style="display:none"><button type="submit" disabled>Let's Go !</button></form>
        <form method="post" action="/other"><label for="accept_terms">${TERMS}</label><input type="text" name="q"></form></body></html>`;
      expect(await checkboxShape(html)).toEqual([]);
    });
    it("the visible controls keep their ids: the styled checkbox is appended after them", async () => {
      const ids = async (html: string) => { const { context, page } = await site(html); try { return (await observe(page)).controls.filter((control) => control.kind !== "CHECKBOX").map((control) => control.controlId); } finally { await context.close(); } };
      expect(await ids(register(styled()))).toEqual(await ids(register(`<label>${TERMS}</label>`)));
    });
  });

  describe("observation leaves the page's other meaning unchanged", () => {
    const shape = async (html: string) => {
      const { context, page } = await site(html);
      try {
        const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
        return {
          surfaces: state.surfaces.map(({ surfaceId, role, method, blockers, commit, formFingerprint }) => ({ surfaceId, role, method, blockers, commit, formFingerprint })),
          familyFingerprint: state.hashes.familyFingerprint,
          visible: state.controls.filter((control) => !control.capabilities?.includes("CHECK_VIA_LABEL")).map((control) => control.controlId),
          styled: state.controls.filter((control) => control.capabilities?.includes("CHECK_VIA_LABEL")).length,
        };
      } finally { await context.close(); }
    };
    const login = (inner: string) => `<!doctype html><html><body><form method="post" action="/login">
      <label for="u">E-mail</label><input type="email" id="u" name="email" required>
      <label for="p">Password</label><input type="password" id="p" name="password" required>${inner}
      <button type="submit">Log in</button></form></body></html>`;
    it("a login form with a styled \"Don't ask for two-factor codes\" checkbox: no MFA blocker, the same surface and family as without it", async () => {
      const styledBox = `<input type="checkbox" id="trust" name="trust" style="display:none"><label for="trust">Don't ask for two-factor codes on this device</label>`;
      const withBox = await shape(login(styledBox));
      const without = await shape(login(""));
      expect(withBox.styled).toBe(1);
      expect(withBox.surfaces[0]!.blockers).toEqual([]);
      expect({ ...withBox, styled: 0 }).toEqual({ ...without, styled: 0 });
    });
    it("a registration form: the terms checkbox changes no surface field, surface id or family fingerprint", async () => {
      const withBox = await shape(register(styled()));
      const without = await shape(register(`<label>${TERMS}</label>`));
      expect(withBox.styled).toBe(1);
      expect({ ...withBox, styled: 0 }).toEqual({ ...without, styled: 0 });
    });
    it("a styled \"Don't ask for a verification code on this device\" checkbox has no semantic role, and changes no surface or family", async () => {
      const verify = (inner: string) => `<!doctype html><html><body><form method="post" action="/verify">
        <label for="code">Verification code</label><input type="text" id="code" name="code" inputmode="numeric" required>${inner}
        <button type="submit">Verify</button></form></body></html>`;
      const box = `<input type="checkbox" id="remember" name="remember" style="display:none"><label for="remember">Don't ask for a verification code on this device</label>`;
      const { context, page } = await site(verify(box));
      try {
        const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
        expect(state.controls.filter((control) => control.capabilities?.includes("CHECK_VIA_LABEL")).map((control) => control.semanticRole)).toEqual(["UNKNOWN"]);
        expect(state.controls.filter((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE")).toHaveLength(1);
      } finally { await context.close(); }
      expect({ ...(await shape(verify(box))), styled: 0 }).toEqual({ ...(await shape(verify(""))), styled: 0 });
    });
    it("page-wide control cap: a styled checkbox never displaces a visible control outside any form", async () => {
      const inputs = (count: number) => Array.from({ length: count }, (_, index) => `<input type="text" name="f${index}" aria-label="Field ${index}">`).join("");
      const html = `<!doctype html><html><body><form method="post" action="/a">${inputs(94)}${styled(`style="display:none"`, "I agree to the terms")}</form>
        <input type="search" name="q" aria-label="Search"><button type="button">Menu</button></body></html>`;
      const full = await shape(html);
      expect(full.visible).toHaveLength(96);
      expect(full.styled).toBe(0);
    });
    it("page-wide action cap: a styled checkbox's CHECK never displaces a navigation action; if it does not fit, the checkbox is not observed", async () => {
      const links = Array.from({ length: 70 }, (_, index) => `<a href="/page-${index}">Page ${index}</a>`).join(" ");
      const page = (inner: string) => `<!doctype html><html><body><nav>${links}</nav>${register(inner).replace(/^<!doctype html><html><head>.*?<\/head><body>/su, "").replace("</body></html>", "")}</body></html>`;
      const actions = async (html: string) => {
        const { context, page: browserPage } = await site(html);
        try {
          const state = await extractWorkerStructuredPageState(browserPage, command as never, new Date().toISOString());
          return { navigation: state.actions.filter((action) => action.tool === "NAVIGATE").map((action) => action.actionId), styled: state.controls.filter((control) => control.capabilities?.includes("CHECK_VIA_LABEL")).length, blockers: state.blockers.map((blocker) => blocker.code) };
        } finally { await context.close(); }
      };
      const withBox = await actions(page(styled(`style="display:none" required`)));
      const without = await actions(page(`<label>${TERMS}</label>`));
      expect(withBox.navigation).toEqual(without.navigation);
      expect(withBox.styled).toBe(0);
      expect(withBox.blockers).toEqual(without.blockers);
    });
    it("page-wide control cap: a styled checkbox never displaces a visible control of another form; it is kept only while there is room", async () => {
      const inputs = (count: number) => Array.from({ length: count }, (_, index) => `<input type="text" name="f${index}" aria-label="Field ${index}">`).join("");
      const page = (first: number) => `<!doctype html><html><body><form method="post" action="/a">${inputs(first)}${styled(`style="display:none"`, "I agree to the terms")}</form>
        <form method="get" action="/search"><input type="search" name="q" aria-label="Search"></form></body></html>`;
      const full = await shape(page(95));     // 95 + 1 visible = the cap: the styled checkbox is left out, the search box kept
      expect(full.visible).toHaveLength(96);
      expect(full.styled).toBe(0);
      const room = await shape(page(94));     // 94 + 1 visible: room for the styled checkbox, appended after every visible one
      expect(room.visible).toHaveLength(95);
      expect(room.styled).toBe(1);
    });
  });

  describe("runtime", () => {
    function harness(page: Page, context: BrowserContext, chooseChecks: (state: StructuredPageState) => StructuredPageState["actions"], onAdmit?: (page: Page) => Promise<void>, failCommit: boolean | Error = false, afterCallback?: Error) {
      const repository = {
        renewRegistrationResourceClaim: vi.fn(async () => ({ claimExpiresAt: new Date(Date.now() + 90_000).toISOString() })),
        bindRegistrationResources: vi.fn(async () => ({ credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" }, mailReservationRef: "mailbox-1" })),
        admit: vi.fn(async () => { if (onAdmit) await onAdmit(page); return { mutationIntentRef: "mutation-1" }; }),
        markRegistrationSubmitted: vi.fn(async () => ({ credentialRef: "credential-1", submittedAt: new Date().toISOString() })),
        recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
      };
      const authStates = { save: vi.fn(async () => "auth-state-1"), load: vi.fn(), remove: vi.fn() };
      const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined,
        vi.fn(async () => ({ loginIdentifier: "member", password: "Aa1!correcthorsebatt", email: "member@example.test" })) as never, authStates as never);
      // withPage may itself fail after its page callback returned (a refused navigation); afterCallback models that.
      vi.spyOn(runtime as any, "withPage").mockImplementation(async (...args: any[]) => { const value = await args[3](page, context); if (afterCallback) throw afterCallback; return value; });
      vi.spyOn(runtime as any, "goto").mockImplementation(async (...args: any[]) => page.goto(args[1] as string));
      vi.spyOn(runtime as any, "solveCaptchaIfCurrent").mockImplementation(async (...args: any[]) => ({ kind: "CLEARED", state: args[3] }));
      // Route replay reduced to its authority: the four FILLs, the CHECKs the route declares, then the submit. The fills
      // come first while any of their fields is empty, as a route's do, even when the submit is already enabled (a
      // pre-checked box); otherwise the fields would reach the submit only through the validation-repair path.
      vi.spyOn(runtime as any, "plannedActions").mockImplementation(async (...args: any[]) => {
        const state = args[2] as StructuredPageState;
        const fills = state.actions.filter((action) => action.tool === "FILL");
        const unfilled = fills.some((action) => state.controls.find((control) => control.controlId === action.controlId)?.completion === "EMPTY");
        const submit = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
        if (submit.length && !unfilled && failCommit) throw failCommit instanceof Error ? failCommit : new Error("PLANNER_OFFLINE");
        return submit.length && !unfilled ? submit : [...fills, ...chooseChecks(state)];
      });
      const loaded = (latestPageState: StructuredPageState) => ({
        claim: { workRef: "work_pending", fulfillmentRef: "fulfillment:pending", runId: "run-1", kind: "REGISTER", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE" },
        intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: origin },
        execution: { conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/register", accountRouteKind: "FRESH_REGISTRATION", existingCredentialRef: null, targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" } },
        current: { latestPageState },
      });
      return { runtime, repository, loaded };
    }
    const allChecks = (state: StructuredPageState) => state.actions.filter((action) => action.tool === "CHECK");
    const termsCheck = (state: StructuredPageState) => state.actions.filter((action) => action.tool === "CHECK"
      && state.controls.find((control) => control.controlId === action.controlId)?.accessibleName?.startsWith("By creating"));

    async function run(html: string, chooseChecks: typeof allChecks, linger = 0, onAdmit?: (page: Page) => Promise<void>, failCommit: boolean | Error = false, afterCallback?: Error) {
      const { context, page, requests } = await site(html);
      try {
        const durable = await observe(page);
        const { runtime, repository, loaded } = harness(page, context, chooseChecks, onAdmit, failCommit, afterCallback);
        const result = await runtime.execute(loaded(durable) as never, "worker-1") as any;
        if (linger) await new Promise((resolve) => setTimeout(resolve, linger));
        const checked = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).map((box) => `${box.id}:${box.checked}`)).catch(() => ["page-gone"]);
        return { result, repository, requests, checked };
      } finally { await context.close(); }
    }
    const posts = (requests: Array<{ method: string; path: string; body: string }>) => requests.filter((request) => request.method === "POST");
    const termsGets = (requests: Array<{ method: string; path: string }>) => requests.filter((request) => request.method === "GET" && request.path.startsWith("/terms"));
    const labelClicks = (requests: Array<{ method: string; path: string }>) => requests.filter((request) => request.path === "/__probe/label-click").length;

    for (const [name, attrs] of [["display:none", `style="display:none"`], ["opacity and clip", `class="visually-hidden"`]] as const) {
      it(`${name}, route CHECK: checked through a plain-text point of its label, then one POST with the fields and accept_terms, and no terms link opened`, async () => {
        const { result, repository, requests } = await run(register(styled(attrs)), allChecks);
        expect(repository.admit).toHaveBeenCalledOnce();
        expect(posts(requests)).toHaveLength(1);
        const body = new URLSearchParams(posts(requests)[0]!.body);
        expect({ username: body.get("username"), email: body.get("email"), accept: body.get("accept_terms") }).toEqual({ username: "member", email: "member@example.test", accept: "on" });
        expect(termsGets(requests)).toEqual([]);
        expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
      });
    }
    it("no route CHECK authority: nothing is checked and REGISTER stops before any POST", async () => {
      const { result, requests, checked } = await run(register(styled()), () => []);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_submit_not_unique" });
      expect(checked).toEqual(["accept_terms:false"]);
      expect(posts(requests)).toEqual([]);
    });
    it("already checked: no CHECK is planned or clicked, and the enabled submit is sent once", async () => {
      const { result, requests } = await run(register(styled(`style="display:none" checked`)), allChecks);
      expect(labelClicks(requests)).toBe(0);
      expect(posts(requests)).toHaveLength(1);
      expect(new URLSearchParams(posts(requests)[0]!.body).get("accept_terms")).toBe("on");
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
    it("hostile: an element covers the label's text, so no plain-text point hits the label: abstain, nothing checked, no POST", async () => {
      const cover = `document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:#fff;z-index:10"></div>');`;
      const { result, requests, checked } = await run(register(styled(), "", cover), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_via_label_abstained" });
      expect(checked).toEqual(["accept_terms:false"]);
      expect(labelClicks(requests)).toBe(0);
      expect(posts(requests)).toEqual([]);
      expect(termsGets(requests)).toEqual([]);
    });
    it("stale DOM: the label text changed after observation: abstain, nothing checked, no POST", async () => {
      const change = `document.querySelector("label[for=accept_terms]").firstChild.textContent = "Send me marketing e-mail and ";`;
      const { result, requests, checked } = await run(register(styled(), "", change), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_via_label_abstained" });
      expect(checked).toEqual(["accept_terms:false"]);
      expect(labelClicks(requests)).toBe(0);
      expect(posts(requests)).toEqual([]);
    });
    it("reordered DOM: two styled checkboxes swap places after observation; the route's terms CHECK abstains rather than checking the other one", async () => {
      const two = `<input type="checkbox" id="news" style="display:none"><label for="news">Send me the newsletter</label>${styled()}`;
      const swap = `const form = document.getElementById("register"); const news = document.getElementById("news");
        for (const node of [document.getElementById("accept_terms"), document.querySelector("label[for=accept_terms]")]) form.insertBefore(node, news);`;
      const { result, requests, checked } = await run(register(two, "", swap), termsCheck);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_via_label_abstained" });
      expect(checked).toEqual(["accept_terms:false", "news:false"]);
      expect(labelClicks(requests)).toBe(0);
      expect(posts(requests)).toEqual([]);
    });
    it("plain text AFTER a link and a role=link span: the click lands on the plain text, no link or popup is opened", async () => {
      const label = `<a href="/terms/terms">Terms of Use</a> <span role="link" onclick="window.open('/terms/privacy-policy')">Privacy Policy</span> apply to this account`;
      const { result, requests } = await run(register(styled(`style="display:none"`, label)), allChecks);
      expect(termsGets(requests)).toEqual([]);
      expect(posts(requests)).toHaveLength(1);
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
    it("smooth scrolling with a newsletter label just above: the terms box is checked, the newsletter box is not", async () => {
      const spacer = `<div style="height:2400px"></div>`;
      const two = `${spacer}<input type="checkbox" id="news" style="display:none"><label for="news" style="display:block">Send me the newsletter</label>${styled()}`;
      const html = register(two).replace("<head>", "<head><style>html { scroll-behavior: smooth }</style>");
      const { result, requests } = await run(html, termsCheck);
      expect(posts(requests)).toHaveLength(1);
      const body = new URLSearchParams(posts(requests)[0]!.body);
      expect({ accept: body.get("accept_terms"), news: body.get("news") }).toEqual({ accept: "on", news: null });
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
    it("a label click that does not check the box (the page cancels it): NOT_CONFIRMED stop, no POST", async () => {
      const cancel = `document.querySelector("label[for=accept_terms]").addEventListener("click", (event) => event.preventDefault());`;
      const { result, requests, checked } = await run(register(styled(), "", cancel), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_check_not_confirmed" });
      expect(checked).toEqual(["accept_terms:false"]);
      expect(posts(requests)).toEqual([]);
    });
    it("a label click that also changes ANOTHER checkbox (the page ticks the newsletter too): NOT_CONFIRMED stop, no POST", async () => {
      const two = `<input type="checkbox" id="news" name="news" style="display:none"><label for="news">Send me the newsletter</label>${styled()}`;
      const also = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => { document.getElementById("news").checked = true; });`;
      const { result, requests } = await run(register(two, "", also), termsCheck);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_check_not_confirmed" });
      expect(posts(requests)).toEqual([]);
    });
    it("a label click whose script handler navigates away (addEventListener, not an onclick attribute): a deterministic NOT_CONFIRMED stop, never a retry", async () => {
      const away = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => location.assign("/elsewhere"));`;
      const { result, requests } = await run(register(styled(), "", away), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_not_confirmed" });
      expect(posts(requests)).toEqual([]);
    });
    it("a label click that opens a new window: NOT_CONFIRMED stop, no POST", async () => {
      const popup = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => window.open("/terms/terms", "_blank"));`;
      const { result, requests } = await run(register(styled(), "", popup), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "registration_check_not_confirmed" });
      expect(posts(requests)).toEqual([]);
    });
    it("identity: a visible field inserted before the password during the fills is not typed into; nothing is submitted", async () => {
      const insert = `document.getElementById("p").insertAdjacentHTML("beforebegin", '<label for="promo">Promo code</label><input type="text" id="promo" name="promo">');`;
      const { context, page, requests } = await site(register(styled(), "", insert));
      try {
        const durable = await observe(page);
        const { runtime, loaded } = harness(page, context, allChecks);
        await runtime.execute(loaded(durable) as never, "worker-1").catch(() => undefined);
        const promo = await page.evaluate(() => (document.getElementById("promo") as HTMLInputElement | null)?.value ?? "absent").catch(() => "page-gone");
        expect(promo).not.toBe("Aa1!correcthorsebatt");
        expect(promo).not.toBe("member@example.test");
        expect(posts(requests)).toEqual([]);
      } finally { await context.close(); }
    });
    for (const [name, trap] of [
      ["an opacity:0 honeypot text field", `<input type="text" name="website" style="opacity:0;position:absolute" tabindex="-1" autocomplete="off">`],
      ["an aria-hidden text field", `<input type="text" name="website" aria-hidden="true" tabindex="-1">`],
    ] as const) {
      it(`exact identity: ${name} BEFORE the real fields leaves every fill on its own field`, async () => {
        const { result, requests } = await run(register(styled(), trap), allChecks);
        expect(posts(requests)).toHaveLength(1);
        const body = new URLSearchParams(posts(requests)[0]!.body);
        expect({ website: body.get("website"), username: body.get("username"), email: body.get("email"), password: body.get("password") === "Aa1!correcthorsebatt" })
          .toEqual({ website: "", username: "member", email: "member@example.test", password: true });
        expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
      });
    }
    // The label moved into an interactive container AFTER observation (on the first fill, before the CHECK): the runtime
    // re-applies the extractor's rule, so the label no longer qualifies and nothing is clicked.
    for (const [name, wrap] of [
      ["a link", `const box = document.createElement("a"); box.href = "/terms/terms";`],
      ["a button", `const box = document.createElement("button"); box.type = "submit";`],
      ["an onclick element", `const box = document.createElement("div"); box.setAttribute("onclick", "fetch('/__probe/container-click')");`],
      ["a role=link element", `const box = document.createElement("span"); box.setAttribute("role", "link"); box.tabIndex = 0;`],
    ] as const) {
      it(`runtime: the label is moved into ${name} after observation: abstain, nothing checked or clicked, no request`, async () => {
        const move = `${wrap} const label = document.querySelector("label[for=accept_terms]"); label.replaceWith(box); box.appendChild(label);`;
        const { result, requests, checked } = await run(register(styled(), "", move), allChecks);
        expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_via_label_abstained" });
        expect(checked).toEqual(["accept_terms:false"]);
        expect(labelClicks(requests)).toBe(0);
        expect(requests.filter((request) => request.method !== "GET" || request.path !== "/register")).toEqual([]);
      });
    }
    // The page's OWN handler for a click on the label's plain text (allowed by the event guard) tries to send something:
    // the network fence aborts it before it leaves the browser, and the check is not confirmed.
    for (const [name, handler] of [
      ["submits the form (requestSubmit)", `document.getElementById("register").requestSubmit();`],
      ["sends an XHR POST", `const x = new XMLHttpRequest(); x.open("POST", "/api/consent"); x.send("accepted=1");`],
      ["sends a fetch POST", `fetch("/api/consent", { method: "POST", body: "accepted=1" });`],
      ["navigates to another page", `location.assign("/welcome");`],
    ] as const) {
      it(`a label click handler that ${name}: fenced, nothing leaves the browser, NOT_CONFIRMED`, async () => {
        const arm = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => { document.getElementById("sign_submit").disabled = false; ${handler} });`;
        const { result, requests } = await run(register(styled(), "", arm), allChecks, 1_500);
        expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_not_confirmed" });
        expect(requests.filter((request) => request.method !== "GET" || !["/register", "/__probe/label-click"].includes(request.path))).toEqual([]);
      }, 15_000);
    }
    // LATER requests from the page, after the check was confirmed and before the admitted submit: the pre-submit fence
    // is held until the submit, so a delayed page submit never leaves the browser, and the attempt stops before admission.
    for (const [name, later] of [
      ["submits the form 800 ms later", `setTimeout(() => document.getElementById("register").requestSubmit(), 800);`],
      ["sends a same-origin fetch POST 800 ms later", `setTimeout(() => fetch("/api/consent", { method: "POST", body: "accepted=1" }), 800);`],
      ["navigates the page 800 ms later (a GET)", `setTimeout(() => location.assign("/welcome"), 800);`],
    ] as const) {
      it(`a label click handler that ${name}: blocked; a deterministic stop before admission, nothing is posted`, async () => {
        const arm = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => { ${later} }, { once: true });`;
        const { result, requests, repository } = await run(register(styled(), "", arm), allChecks, 1_500);
        expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_pre_submit_request_blocked" });
        expect(repository.admit).not.toHaveBeenCalled();
        expect(requests.filter((request) => request.method !== "GET" || !["/register", "/__probe/label-click"].includes(request.path))).toEqual([]);
      }, 15_000);
    }
    it("a label click handler that sends a POST after an awaited GET: the GET is a read and passes; the POST is blocked; NOT_CONFIRMED", async () => {
      const arm = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => { fetch("/api/nonce").then(() => fetch("/api/consent", { method: "POST", body: "accepted=1" })); }, { once: true });`;
      const { result, requests, repository } = await run(register(styled(), "", arm), allChecks, 1_500);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_not_confirmed" });
      expect(repository.admit).not.toHaveBeenCalled();
      expect(requests.filter((request) => request.method !== "GET" || !["/register", "/__probe/label-click", "/api/nonce"].includes(request.path))).toEqual([]);
    }, 15_000);
    // After a label-operated click, a refusal found after admission is UNCERTAIN (credential and mailbox kept, manual
    // resolution), never a NOT_STARTED that would release them: the page may have acted on its own.
    for (const [name, onAdmit, code] of [
      ["a same-origin POST from the page between admission and the submit click", async (page: Page) => {
        await page.evaluate(() => fetch("/api/consent", { method: "POST", body: "accepted=1" }).catch(() => undefined));
        await new Promise((resolve) => setTimeout(resolve, 200));
      }, "pre_submit_request_blocked"],
      ["a button inserted before the submit after admission (identity mismatch)", async (page: Page) => {
        await page.evaluate(() => document.getElementById("sign_submit")!.insertAdjacentHTML("beforebegin", '<button type="button" id="help">Help</button>'));
      }, "identity_mismatch"],
      ["the submit becomes type=button after admission", async (page: Page) => {
        await page.evaluate(() => { (document.getElementById("sign_submit") as HTMLButtonElement).type = "button"; });
      }, "submitter_unproven"],
    ] as const) {
      it(`label-checked, ${name}: UNCERTAIN with the credential and mailbox kept, never NOT_STARTED; nothing is posted`, async () => {
        const { result, requests } = await run(register(styled()), allChecks, 0, onAdmit);
        expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT", mutationIntentRef: "mutation-1", credentialRef: "credential-1", mailboxLeaseRef: "mailbox-1",
          diagnosticRef: `label_checked:browser_mutation:registration_submit:not_dispatched:${code}` });
        expect(posts(requests)).toEqual([]);
      });
    }
    it("two label-operated checkboxes in one route: the first is clicked, the second is REFUSED (a consent click is never repeated); nothing is posted", async () => {
      const two = `<input type="checkbox" id="privacy" name="privacy" style="display:none"><label for="privacy">I accept the Privacy Policy</label>${styled()}`;
      const { result, requests } = await run(register(two), allChecks);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_via_label_repeat_refused" });
      expect(labelClicks(requests)).toBe(1);
      expect(posts(requests)).toEqual([]);
    });
    it("label-checked, admitted and submitted, then the page call fails AFTER it returned (a refused navigation): UNCERTAIN on the admitted intent, never a stop that leaves it open", async () => {
      const { result, requests, repository } = await run(register(styled()), allChecks, 0, undefined, false, new Error("NAVIGATION_BLOCKED"));
      expect(repository.admit).toHaveBeenCalledOnce();
      expect(posts(requests)).toHaveLength(1);
      expect(result).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT", mutationIntentRef: "mutation-1", credentialRef: "credential-1", mailboxLeaseRef: "mailbox-1",
        diagnosticRef: "label_checked:post_callback:post_callback_failed" });
    });
    it("a failure after the label click and before admission (the commit planner is unavailable): a non-retry stop, never a transient retry", async () => {
      const { result, requests, repository } = await run(register(styled()), allChecks, 0, undefined, true);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration_after_label_check:post_label_check_failed" });
      expect(repository.admit).not.toHaveBeenCalled();
      expect(posts(requests)).toEqual([]);
    });
    it("A3-03 adversarial: URLs, query tokens, fragments, page text and emails in post-label-check errors never enter the uncertain fact or stop diagnostic", async () => {
      const adversarial = new Error("Navigation failed at https://site.test/register?token=secret123&invite=alpha99#frag-leak for alice.private@site.test ('Welcome Secret Invite Banner')");
      const forbidden = ["secret123", "alpha99", "frag-leak", "alice.private", "Secret Invite Banner", "token=", "invite="];
      const postCallback = await run(register(styled()), allChecks, 0, undefined, false, adversarial);
      expect(postCallback.result).toMatchObject({
        kind: "MUTATION_DISPATCH_UNCERTAIN",
        operation: "REGISTRATION_SUBMIT",
        diagnosticRef: "label_checked:post_callback:post_callback_failed",
      });
      for (const needle of forbidden) {
        expect(JSON.stringify(postCallback.result)).not.toContain(needle);
      }
      const preAdmission = await run(register(styled()), allChecks, 0, undefined, adversarial);
      expect(preAdmission.result).toMatchObject({
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "NEW_INTENT",
        diagnosticRef: "registration_after_label_check:post_label_check_failed",
      });
      for (const needle of forbidden) {
        expect(JSON.stringify(preAdmission.result)).not.toContain(needle);
      }
    });
    it("a cross-origin beacon on the label click (analytics): aborted but not counted; the check stands and the one admitted submit is sent", async () => {
      const arm = `document.querySelector("label[for=accept_terms]").addEventListener("click", () => { fetch("https://analytics.example/collect", { method: "POST", body: "e=click", mode: "no-cors" }).catch(() => undefined); }, { once: true });`;
      const { result, requests } = await run(register(styled(), "", arm), allChecks);
      expect(posts(requests)).toHaveLength(1);
      expect(posts(requests)[0]!.path).toBe("/register");
      expect(result).toMatchObject({ kind: "REGISTRATION_COMPLETED" });
    });
    it("during the click, an iframe is put over the label point with a top-level link: the navigation is fenced; NOT_CONFIRMED, no link followed, nothing posted", async () => {
      const frame = `<iframe srcdoc="<a href='/terms/terms' target='_top' style='display:block;width:100vw;height:100vh'>x</a>" style="position:fixed;inset:0;width:100vw;height:100vh;z-index:10;border:0"></iframe>`;
      const arm = `document.querySelector("label[for=accept_terms]").addEventListener("mousemove", () => { document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(frame)}); }, { once: true });`;
      const { result, requests } = await run(register(styled(), "", arm), allChecks, 1_500);
      expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_not_confirmed" });
      expect(requests.filter((request) => request.method !== "GET" || !["/register", "/__probe/label-click"].includes(request.path))).toEqual([]);
    }, 15_000);
    // The page changes DURING the worker's own click, after the last hit test (on the mouse move or press the click
    // itself dispatches). The hit-target guard cancels every pointer event not aimed at the label's plain text: nothing
    // is activated, nothing is sent, and the stop is deterministic. The page is watched for 1.5 s after the stop.
    for (const [name, on, change] of [
      ["a submit button is put over the label point", "mousemove", `document.body.insertAdjacentHTML("beforeend", '<button type="submit" form="register" style="position:fixed;inset:0;z-index:10">x</button>');`],
      ["a link is put over the label point", "mousemove", `document.body.insertAdjacentHTML("beforeend", '<a href="/terms/terms" style="position:fixed;inset:0;z-index:10;background:#fff">x</a>');`],
      ["the label is wrapped in a link", "mousemove", `const label = event.currentTarget; const box = document.createElement("a"); box.href = "/terms/terms"; label.replaceWith(box); box.appendChild(label);`],
      ["the label is wrapped in a submit button", "mousemove", `const label = event.currentTarget; const box = document.createElement("button"); box.type = "submit"; label.replaceWith(box); box.appendChild(label);`],
      ["the label is wrapped in a link on the press", "mousedown", `const label = event.currentTarget; const box = document.createElement("a"); box.href = "/terms/terms"; label.replaceWith(box); box.appendChild(label);`],
      ["the form gains an onclick handler", "mousemove", `event.currentTarget.parentElement.setAttribute("onclick", "fetch('/__probe/container-click')");`],
    ] as const) {
      it(`during the click, ${name}: the guard cancels it; NOT_CONFIRMED, nothing checked, no POST, no link followed`, async () => {
        const arm = `document.querySelector("label[for=accept_terms]").addEventListener("${on}", (event) => { ${change} }, { once: true });`;
        const { result, requests, checked } = await run(register(styled(), "", arm), allChecks, 1_500);
        expect(result).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "registration_check_not_confirmed" });
        expect(checked).toEqual(["accept_terms:false"]);
        expect(labelClicks(requests)).toBe(0);
        expect(requests.filter((request) => request.method !== "GET" || request.path !== "/register")).toEqual([]);
      }, 15_000);
    }
  });
});
