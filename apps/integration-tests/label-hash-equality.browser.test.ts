import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "@playwright/test";
import { toSafeAccessibleName, type StructuredPageState } from "../../packages/shared/src/index";
import { extractWorkerStructuredPageState } from "../worker/src/browser-structured-page-state";
import { extractReadonlyFormEvidence } from "../api/src/platform/platform-readonly-form-evidence-extractor";
import { parsePage } from "../api/src/platform/platform-anonymous-enrichment.service";
import { stableSerialize } from "../api/src/platform/platform-domain";
import { classifyAgentSemanticRole } from "../api/src/platform/platform-dsl-runtime";
import type { PlatformModelRequest, PlatformModelRequestContext } from "../api/src/platform/platform-model-port";
import { ExecutionPlanner, planningDecisionProjection } from "../api/src/platform/platform-placement-fulfillment-planning";
import { planVNextCandidateSemanticReplay, type VNextCandidateSemanticRouteContract, type VNextSemanticAction } from "../api/src/platform/platform-vnext-semantic-adapter";

const runtimeLabelHash = (label: string) => `sha256:${createHash("sha256").update(stableSerialize(toSafeAccessibleName(label) ?? "")).digest("hex")}`;

/**
 * D3 offline, the matcher bridge: a candidate materialized from STATIC evidence names the fixture terms checkbox as
 * CHECK:CHECKBOX:<labelHash> (its label classifies as no role); the worker observes it as
 * CHECK_VIA_LABEL:OPTIONAL:<labelHash>. The label hashes must be equal (the product's own code on both sides, same
 * HTML), and the route step must name exactly one control on the page. Synthetic page; nothing is written.
 */
const origin = "https://site.test";
const TERMS = `By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a>`;
const FIELDS = `
  <label for="u">Username</label><input type="text" id="u" name="username" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
  <label for="p">Password</label><input type="password" id="p" name="password" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>`;
const TERMS_BOX = (id = "accept_terms", label = TERMS) => `<input type="checkbox" name="${id}" id="${id}" style="display:none"><label for="${id}">${label}</label>`;
const page = (inner: string, after = "") => `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="/register" id="register">${FIELDS}${inner}
  <button type="submit" id="sign_submit" disabled>Let's Go !</button>
</form>${after}</body></html>`;

describe("D3 offline: static evidence label hash = worker labelHash, and the CHECK:CHECKBOX bridge", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}),
    });
  });
  afterAll(async () => { await browser?.close(); });
  const command = (at: string) => ({
    schemaVersion: "browser-execution-command/v1", executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN", siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: at, deadlineAt: new Date(Date.parse(at) + 60_000).toISOString(), contextGeneration: 1,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 }, target: { canonicalOrigin: origin, path: "/register" },
  });
  async function observe(body: string): Promise<StructuredPageState> {
    const context = await browser.newContext();
    await context.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body }));
    const browserPage = await context.newPage();
    try { await browserPage.goto(`${origin}/register`); return await extractWorkerStructuredPageState(browserPage, command(new Date().toISOString()) as never, new Date().toISOString()); } finally { await context.close(); }
  }
  const staticLabel = (body: string, id = "accept_terms") => {
    const facts = extractReadonlyFormEvidence({ domain: "site.test", requestedUrl: `${origin}/register`, finalUrl: `${origin}/register`, contentType: "text/html", html: body, contentHash: `sha256:${"0".repeat(64)}`, sourceIdentity: "fixture" });
    return String(facts.find((fact) => fact.kind === "CONTROL" && fact.value.id === id)!.value.label ?? "");
  };
  const contract = (routes: VNextSemanticAction[]): VNextCandidateSemanticRouteContract => ({
    exactDomain: "site.test", candidateRef: "candidate-bridge-offline", candidateHash: `sha256:${"0".repeat(64)}`, planningMode: "STAGED",
    accountRoute: "ACCOUNT_REQUIRED", entrypoints: { register: `${origin}/register` }, routes: { REGISTRATION: routes },
  });
  const fills = ["USERNAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION"].map((valueRef): VNextSemanticAction => ({ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: valueRef as never, semanticFamily: `FILL:${valueRef}` }));
  const submit: VNextSemanticAction = { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "CLICK:BUTTON:sha256:0fc2eb557b61e384151523a48c60374317ef8efb947dc6bd9eb7c7aa21010b78" };
  // The materializer's family for a CHECK on a checkbox whose label has no role (platform-ai-adapter-candidate.service semanticFamily()).
  const materializedCheck = (label: string): VNextSemanticAction => ({ tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:CHECKBOX:${runtimeLabelHash(label)}` });
  const plannedChecks = (routeContract: VNextCandidateSemanticRouteContract, state: StructuredPageState) => {
    const plan = planVNextCandidateSemanticReplay(routeContract, state, "REGISTRATION") as { plan: { nodes: Array<{ kind: string; actionId?: string }> } };
    return plan.plan.nodes.filter((node) => node.kind === "BROWSER_ACTION").map((node) => state.actions.find((action) => action.actionId === node.actionId)!).filter((action) => action.tool === "CHECK");
  };

  it("the O2 label (with &amp; and two links): static evidence and the worker give the SAME label hash", async () => {
    const body = page(TERMS_BOX());
    const label = staticLabel(body);
    const state = await observe(body);
    const styled = state.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
    expect(label).toBe(styled.accessibleName);
    expect(runtimeLabelHash(label)).toBe(styled.labelHash);
    expect(classifyAgentSemanticRole(label, "checkbox")).toBe("UNKNOWN");   // so the materializer emits CHECK:CHECKBOX:<hash>
  }, 30_000);

  // The evidence that reaches a candidate in production comes from the anonymous HTTP enrichment lane (parsePage, then the
  // evidence package) or from a browser observation -- not from extractReadonlyFormEvidence, which no product path calls.
  // An isolated e2e found the lane's labels kept "&amp;" literal (anonymous-enrichment-v3); this pins the lane itself.
  it("the production HTTP lane (anonymous enrichment parsePage) gives the SAME label, hence the same hash, as the worker", async () => {
    const body = page(TERMS_BOX());
    const httpLabel = String(parsePage(`${origin}/register`, `${origin}/register`, 200, [], body).targets.find((target) => target.name === "accept_terms")?.label ?? "");
    const styled = (await observe(body)).controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
    expect(httpLabel).toBe(styled.accessibleName);
    expect(runtimeLabelHash(httpLabel)).toBe(styled.labelHash);
  }, 30_000);

  it("legacy v3 evidence (the label stored with a literal \"&amp;\") never matches: the fill stage checks nothing, and the submit-stage plan fails with NAMED_CHECK_UNMATCHED", async () => {
    const v3Label = "By creating your account, you agree to our Terms of Use &amp; Privacy Policy";
    expect(plannedChecks(contract([...fills, materializedCheck(v3Label), submit]), await observe(page(TERMS_BOX())))).toEqual([]);
    const enabledState = await observe(enabledPage(TERMS_BOX()));
    expect(() => plannedChecks(contract([...fills, materializedCheck(v3Label), submit]), enabledState)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);

  it("ordinary old evidence stays compatible: a label with no character reference reads the same in the HTTP lane and the worker, and its step plans the one box", async () => {
    const label = "I accept the Terms of Use and the Privacy Policy";
    const body = page(TERMS_BOX("accept_terms", label));
    const httpLabel = String(parsePage(`${origin}/register`, `${origin}/register`, 200, [], body).targets.find((target) => target.name === "accept_terms")?.label ?? "");
    const state = await observe(body);
    const styled = state.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
    expect(httpLabel).toBe(label);
    expect(runtimeLabelHash(httpLabel)).toBe(styled.labelHash);
    expect(plannedChecks(contract([...fills, materializedCheck(httpLabel), submit]), state)).toHaveLength(1);
  }, 30_000);

  it("bridge: the materialized CHECK:CHECKBOX step plans exactly the one styled terms checkbox; another hash plans nothing", async () => {
    const body = page(TERMS_BOX());
    const state = await observe(body);
    const checks = plannedChecks(contract([...fills, materializedCheck(staticLabel(body)), submit]), state);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.semanticFamily).toMatch(/^CHECK_VIA_LABEL:OPTIONAL:sha256:[a-f0-9]{64}$/u);
    // Another hash: the step abstains (fill stage: nothing is checked; a plan reaching the submit would fail).
    expect(plannedChecks(contract([...fills, materializedCheck("I want the newsletter"), submit]), state)).toEqual([]);
  }, 30_000);

  for (const [name, inner, after] of [
    ["two styled checkboxes with the same label", `${TERMS_BOX()}${TERMS_BOX("accept_terms_2")}`, ""],
    ["a visible checkbox with the same label in the same form", `${TERMS_BOX()}<input type="checkbox" id="visible_terms" name="visible_terms"><label for="visible_terms">${TERMS}</label>`, ""],
    ["a control with the same label in another form", TERMS_BOX(), `<form method="post" action="/newsletter"><input type="checkbox" id="other" name="other"><label for="other">${TERMS}</label><button type="submit">Join</button></form>`],
  ] as const) {
    it(`ambiguous, ${name}: the plan fails (CANDIDATE_REPLAY_ACTION_AMBIGUOUS), nothing is guessed`, async () => {
      const body = page(inner, after);
      const state = await observe(body);
      expect(() => plannedChecks(contract([...fills, materializedCheck(staticLabel(body)), submit]), state)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
    }, 30_000);
  }

  it("no guess between two boxes: the styled terms box's hash differs from the step's and a visible newsletter box is present: the step abstains, the newsletter box is never checked", async () => {
    const body = page(`${TERMS_BOX()}<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`);
    const state = await observe(body);
    expect(plannedChecks(contract([...fills, materializedCheck("By creating your account, you agree to our Terms of Use \u2019 Privacy Policy"), submit]), state)).toEqual([]);
    const enabledState = await observe(enabledPage(`${TERMS_BOX()}<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`));
    expect(() => plannedChecks(contract([...fills, materializedCheck("By creating your account, you agree to our Terms of Use \u2019 Privacy Policy"), submit]), enabledState)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  for (const [name, stepLabel] of [["named by the bridge", null], ["with a drifted hash", "I agree to something else"]] as const) {
    it(`second pass: the styled terms box is already CHECKED (no action) beside a visible newsletter box, step ${name}: the newsletter box is never checked`, async () => {
      const body = page(`${TERMS_BOX().replace('style="display:none"', 'style="display:none" checked')}<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`);
      const state = await observe(body);
      expect(state.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!.completion).toBe("CHECKED");
      const route = contract([...fills, materializedCheck(stepLabel ?? staticLabel(body)), submit]);
      // Named: satisfied. Drifted: abstains. Either way nothing is checked (and the drifted step fails once the submit is reached).
      expect(plannedChecks(route, state)).toEqual([]);
    }, 30_000);
  }
  it("the styled box alone, its hash drifted: never selected by drift; the fill stage checks nothing and the submit-stage plan fails", async () => {
    expect(plannedChecks(contract([...fills, materializedCheck("I agree to something else"), submit]), await observe(page(TERMS_BOX())))).toEqual([]);
    const enabledState = await observe(enabledPage(TERMS_BOX()));
    expect(() => plannedChecks(contract([...fills, materializedCheck("I agree to something else"), submit]), enabledState)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  it("an exactly named styled checkbox (CHECK_VIA_LABEL family) whose label hash is shared by another control: AMBIGUOUS", async () => {
    const body = page(`${TERMS_BOX()}<input type="checkbox" id="visible_terms" name="visible_terms"><label for="visible_terms">${TERMS}</label>`);
    const state = await observe(body);
    const styled = state.actions.find((action) => action.semanticFamily.startsWith("CHECK_VIA_LABEL:"))!;
    const exactStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: styled.semanticFamily };
    expect(() => plannedChecks(contract([...fills, exactStep, submit]), state)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  }, 30_000);
  for (const [name, inner] of [["", ""], [", while the registration form has a visible newsletter box", `<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`]] as const) {
    it(`the only checkbox with that label is on another surface (a login form)${name}: no other box stands in, and the plan fails (NAMED_CHECK_UNMATCHED)`, async () => {
      const login = `<form method="post" action="/login"><label for="le">E-mail</label><input type="email" id="le" name="email" required><label for="lp">Password</label><input type="password" id="lp" name="password" required>${TERMS_BOX("login_terms")}<button type="submit">Log in</button></form>`;
      // Fill stage (submit still disabled): no box stands in, nothing is checked.
      const pendingBody = page(inner, login);
      expect(plannedChecks(contract([...fills, materializedCheck(staticLabel(pendingBody, "login_terms")), submit]), await observe(pendingBody))).toEqual([]);
      // Once the plan would reach the submit: it fails instead of submitting without the named box.
      const body = enabledPage(inner, login);
      const state = await observe(body);
      expect(() => plannedChecks(contract([...fills, materializedCheck(staticLabel(body, "login_terms")), submit]), state)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
    }, 30_000);
  }
  it("an exactly named (CHECK_VIA_LABEL family) styled box on a login form, unchecked, while the registration form has a visible newsletter box: the plan fails, the newsletter box is never checked", async () => {
    const login = `<form method="post" action="/login"><label for="le">E-mail</label><input type="email" id="le" name="email" required><label for="lp">Password</label><input type="password" id="lp" name="password" required>${TERMS_BOX("login_terms")}<button type="submit">Log in</button></form>`;
    const news = `<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`;
    const pending = await observe(page(news, login));
    const styled = pending.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
    const exactStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK_VIA_LABEL:OPTIONAL:${styled.labelHash}` };
    expect(plannedChecks(contract([...fills, exactStep, submit]), pending)).toEqual([]);
    const state = await observe(enabledPage(news, login));
    expect(() => plannedChecks(contract([...fills, exactStep, submit]), state)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  for (const [name, checked] of [["already CHECKED", true], ["on another surface", false]] as const) {
    it(`N2: an exactly named styled box ${name}, with a second control sharing its label hash: AMBIGUOUS, never "done" and never a stand-in`, async () => {
      const box = checked ? TERMS_BOX().replace('style="display:none"', 'style="display:none" checked') : "";
      const other = `<form method="post" action="/login"><label for="le">E-mail</label><input type="email" id="le" name="email" required><label for="lp">Password</label><input type="password" id="lp" name="password" required>${checked ? "" : TERMS_BOX("login_terms")}<button type="submit">Log in</button></form>`;
      const body = page(`${box}<input type="checkbox" id="visible_terms" name="visible_terms"><label for="visible_terms">${TERMS}</label>`, other);
      const state = await observe(body);
      const styled = state.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
      const exactStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK_VIA_LABEL:OPTIONAL:${styled.labelHash}` };
      expect(() => plannedChecks(contract([...fills, exactStep, submit]), state)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
    }, 30_000);
  }
  // N1-bis regressions: an ENABLED submit is where a dropped CHECK step would have sent the form without consent.
  const enabledPage = (inner: string, after = "") => page(inner, after).replace('<button type="submit" id="sign_submit" disabled>', '<button type="submit" id="sign_submit">');
  for (const [name, inner, stepLabel, code] of [
    ["the styled terms box's hash differs (a v5 '&amp;amp;' label)", TERMS_BOX(), "By creating your account, you agree to our Terms of Use &amp;amp; Privacy Policy", "CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED"],
    ["the page has no checkbox at all", "", null, "CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED"],
  ] as const) {
    it(`enabled submit, ${name}: the named CHECK step fails the plan; the submit is never planned without it`, async () => {
      const state = await observe(enabledPage(inner));
      expect(state.actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
      const step = materializedCheck(stepLabel ?? staticLabel(page(TERMS_BOX())));
      expect(() => plannedChecks(contract([...fills, step, submit]), state)).toThrow(code);
    }, 30_000);
  }
  it("already checked and uniquely identified VISIBLE terms box (named by its hash), enabled submit: satisfied, the submit is planned", async () => {
    const visible = `<input type="checkbox" name="accept_terms" id="accept_terms" checked><label for="accept_terms">${TERMS}</label>`;
    const body = enabledPage(visible);
    const state = await observe(body);
    const plan = planVNextCandidateSemanticReplay(contract([...fills, materializedCheck(staticLabel(body)), submit]), state, "REGISTRATION") as { plan: { nodes: Array<{ kind: string; actionId?: string }> } };
    const actions = plan.plan.nodes.filter((node) => node.kind === "BROWSER_ACTION").map((node) => state.actions.find((action) => action.actionId === node.actionId)!);
    expect(actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
    expect(actions.some((action) => action.tool === "CHECK")).toBe(false);
  }, 30_000);
  const VISIBLE = (id: string, label: string, checked = false) => `<input type="checkbox" name="${id}" id="${id}"${checked ? " checked" : ""}><label for="${id}">${label}</label>`;
  const planOf = (routeContract: VNextCandidateSemanticRouteContract, state: StructuredPageState) => {
    const plan = planVNextCandidateSemanticReplay(routeContract, state, "REGISTRATION") as { plan: { nodes: Array<{ kind: string; actionId?: string }> } };
    return plan.plan.nodes.filter((node) => node.kind === "BROWSER_ACTION").map((node) => state.actions.find((action) => action.actionId === node.actionId)!);
  };
  // The family the real fixture export yields once the catalog keeps the registration form's checkbox.
  it("the real export's CHECK family plans exactly the one styled terms box of the fixture-shaped page, then, the box checked, the submit", async () => {
    const REAL_EXPORT_CHECK: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: "CHECK:CHECKBOX:sha256:bd922184aa92c9447c8db89fecf87cdd4d7521c7903f4efcaded5e7c455db0a9" };
    const first = await observe(page(TERMS_BOX()));
    const checks = plannedChecks(contract([...fills, REAL_EXPORT_CHECK, submit]), first);
    expect(checks).toHaveLength(1);
    expect(first.controls.find((control) => control.controlId === checks[0]!.controlId)?.capabilities).toContain("CHECK_VIA_LABEL");
    const second = await observe(enabledPage(VISIBLE("accept_terms", TERMS, true)));
    const actions = planOf(contract([...fills, REAL_EXPORT_CHECK, submit]), second);
    expect(actions.some((action) => action.tool === "CHECK")).toBe(false);
    expect(actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
  }, 30_000);
  it("second pass, a required terms box (named, now checked) and an unchecked optional newsletter box: the step is satisfied, the newsletter box is NEVER checked, the submit is planned", async () => {
    const body = enabledPage(`${VISIBLE("accept_terms", TERMS, true)}${VISIBLE("news", "Send me the newsletter")}`);
    const state = await observe(body);
    const actions = planOf(contract([...fills, materializedCheck(staticLabel(body)), submit]), state);
    expect(actions.some((action) => action.tool === "CHECK")).toBe(false);
    expect(actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
  }, 30_000);
  it("a drifted step and TWO boxes: the step abstains whether one or both are checked; the submit-stage plan fails; nothing is guessed", async () => {
    const drifted = materializedCheck("A label that has since changed");
    const one = await observe(enabledPage(`${VISIBLE("a", "Box A", true)}${VISIBLE("b", "Box B")}`));
    expect(() => planOf(contract([...fills, drifted, submit]), one)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
    const both = await observe(enabledPage(`${VISIBLE("a", "Box A", true)}${VISIBLE("b", "Box B", true)}`));
    expect(() => planOf(contract([...fills, drifted, submit]), both)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  it("a worker-visible CHECK:<REQUIRED|OPTIONAL>:<h> step whose label also appears on a FOOTER form: judged on the plan's form, the registration box is checked", async () => {
    const footer = `<form method="post" action="/newsletter"><input type="email" name="nl" aria-label="E-mail"><input type="checkbox" id="footer_terms" name="footer_terms"><label for="footer_terms">${TERMS}</label><button type="submit">Join</button></form>`;
    const state = await observe(enabledPage(VISIBLE("accept_terms", TERMS), footer));
    const box = state.actions.find((action) => action.tool === "CHECK" && state.controls.find((control) => control.controlId === action.controlId)?.surfaceId === state.surfaces.find((surface) => surface.active)?.surfaceId)!;
    const visibleStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: box.semanticFamily };
    expect(visibleStep.semanticFamily).toMatch(/^CHECK:OPTIONAL:sha256:/u);
    expect(planOf(contract([...fills, visibleStep, submit]), state).map((action) => action.actionId)).toContain(box.actionId);
  }, 30_000);
  it("the named styled box is on ANOTHER form and already CHECKED, the registration submit is enabled: not satisfied by it; the plan fails at the submit", async () => {
    const login = `<form method="post" action="/login"><label for="le">E-mail</label><input type="email" id="le" name="email" required><label for="lp">Password</label><input type="password" id="lp" name="password" required>${TERMS_BOX("login_terms").replace('style="display:none"', 'style="display:none" checked')}<button type="submit">Log in</button></form>`;
    const body = enabledPage("", login);
    const state = await observe(body);
    expect(() => planOf(contract([...fills, materializedCheck(staticLabel(body, "login_terms")), submit]), state)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  it("a styled (CHECK_VIA_LABEL) step whose box is gone, while one VISIBLE box is already checked: not satisfied by it; the plan fails at the submit", async () => {
    const state = await observe(enabledPage(VISIBLE("other", "Something else", true)));
    const styledStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK_VIA_LABEL:REQUIRED:${runtimeLabelHash("I accept the Terms")}` };
    expect(() => planOf(contract([...fills, styledStep, submit]), state)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  it("a role-family CHECK step (no label hash, e.g. CHECK:EMAIL) on a surface with a styled box: AMBIGUOUS, never dropped before an enabled submit", async () => {
    const state = await observe(enabledPage(TERMS_BOX()));
    const roleStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: "CHECK:EMAIL" };
    expect(() => planOf(contract([...fills, roleStep, submit]), state)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  }, 30_000);
  it("a drifted step never borrows the one remaining visible box, even an already checked one: the submit-stage plan fails", async () => {
    const visible = `<input type="checkbox" name="accept_terms" id="accept_terms" checked><label for="accept_terms">${TERMS}</label>`;
    const state = await observe(enabledPage(visible));
    expect(() => plannedChecks(contract([...fills, materializedCheck("A label that has since changed"), submit]), state)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  }, 30_000);
  it("an exactly named (CHECK_VIA_LABEL family) styled box that is already CHECKED beside a newsletter box: done, the newsletter box is never checked", async () => {
    const body = page(`${TERMS_BOX().replace('style="display:none"', 'style="display:none" checked')}<input type="checkbox" id="news" name="news"><label for="news">Send me the newsletter</label>`);
    const state = await observe(body);
    const styled = state.controls.find((control) => control.capabilities?.includes("CHECK_VIA_LABEL"))!;
    const exactStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK_VIA_LABEL:OPTIONAL:${styled.labelHash}` };
    expect(plannedChecks(contract([...fills, exactStep, submit]), state)).toEqual([]);
  }, 30_000);
  it("a VISIBLE terms checkbox is unchanged: the step still matches it through the ordinary CHECK authority", async () => {
    const body = page(`<input type="checkbox" name="accept_terms" id="accept_terms"><label for="accept_terms">${TERMS}</label>`);
    const state = await observe(body);
    const checks = plannedChecks(contract([...fills, materializedCheck(staticLabel(body)), submit]), state);
    expect(checks.map((action) => action.semanticFamily)).toEqual([expect.stringMatching(/^CHECK:OPTIONAL:sha256:/u)]);
  }, 30_000);
  it("I1: a worker-visible CHECK:<REQUIRED|OPTIONAL>:<h> step with a link-only label (<label><a href>Terms of Service</a></label>) resolves the checkbox when unchecked and is SATISFIED when checked, while CHECK:CHECKBOX:<h> keeps whole-page ambiguity", async () => {
    const linkOnly = (checked = false) =>
      `<input type="checkbox" name="accept_terms" id="accept_terms" required${checked ? " checked" : ""}><label for="accept_terms"><a href="/terms/tos">Terms of Service</a></label>`;
    const uncheckedState = await observe(enabledPage(linkOnly(false)));
    const activeSurfaceId = uncheckedState.surfaces.find((surface) => surface.active && surface.role === "REGISTRATION")!.surfaceId;
    const onSurface = uncheckedState.controls.filter((control) => control.surfaceId === activeSurfaceId && control.accessibleName === "Terms of Service");
    expect(onSurface.map((control) => control.kind).sort()).toEqual(["CHECKBOX", "LINK"]);
    expect(onSurface[0]!.labelHash).toBe(onSurface[1]!.labelHash);
    const checkAction = uncheckedState.actions.find((action) => action.tool === "CHECK" && action.controlId === onSurface.find((control) => control.kind === "CHECKBOX")!.controlId)!;
    const visibleStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: checkAction.semanticFamily };
    expect(visibleStep.semanticFamily).toMatch(/^CHECK:REQUIRED:sha256:/u);
    const planned = planOf(contract([...fills, visibleStep, submit]), uncheckedState);
    expect(planned.map((action) => action.actionId)).toContain(checkAction.actionId);
    expect(planned.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);

    // Bridge family keeps whole-page uniqueness on the same page.
    expect(() => planOf(contract([...fills, materializedCheck("Terms of Service"), submit]), uncheckedState)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");

    // Already checked on the second pass: SATISFIED without checking anything else, submit planned.
    const checkedState = await observe(enabledPage(`${linkOnly(true)}${VISIBLE("news", "Send me the newsletter")}`));
    const secondPass = planOf(contract([...fills, visibleStep, submit]), checkedState);
    expect(secondPass.some((action) => action.tool === "CHECK")).toBe(false);
    expect(secondPass.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
  }, 30_000);
  it("I1: a worker-visible CHECK:OPTIONAL:<h> step colliding with an empty-name <button type=button> on the active surface resolves the checkbox, while two unnamed checkboxes still refuse AMBIGUOUS", async () => {
    const unnamedWithIconButton = enabledPage(`<button type="button" id="pw_eye"></button><input type="checkbox" id="opt_box">`);
    const state = await observe(unnamedWithIconButton);
    const activeSurfaceId = state.surfaces.find((surface) => surface.active && surface.role === "REGISTRATION")!.surfaceId;
    const emptyControls = state.controls.filter((control) => control.surfaceId === activeSurfaceId && control.accessibleName === null);
    expect(emptyControls.map((control) => control.kind).sort()).toEqual(["BUTTON", "CHECKBOX"]);
    expect(emptyControls[0]!.labelHash).toBe(emptyControls[1]!.labelHash);
    const boxAction = state.actions.find((action) => action.tool === "CHECK" && action.controlId === emptyControls.find((control) => control.kind === "CHECKBOX")!.controlId)!;
    const visibleStep: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: boxAction.semanticFamily };
    expect(visibleStep.semanticFamily).toMatch(/^CHECK:OPTIONAL:sha256:/u);
    expect(planOf(contract([...fills, visibleStep, submit]), state).map((action) => action.actionId)).toContain(boxAction.actionId);

    const twoUnnamedBoxes = await observe(enabledPage(`<input type="checkbox" id="opt_a"><input type="checkbox" id="opt_b">`));
    expect(() => planOf(contract([...fills, visibleStep, submit]), twoUnnamedBoxes)).toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  }, 30_000);
  it("I4: real-Chromium extraction retains an optional styled (CHECK_VIA_LABEL) checkbox for route replay while ExecutionPlanner excludes it from bounded model input and schema (matching the ordinary ambiguous form)", async () => {
    const ambiguousDisplayFields = `<label for="dn1">Display name</label><input type="text" id="dn1" name="display_name"><label for="dn2">Full name</label><input type="text" id="dn2" name="full_name">`;
    const ordinaryState = await observe(enabledPage(ambiguousDisplayFields));
    const styledState = await observe(enabledPage(`${ambiguousDisplayFields}${TERMS_BOX("opt_news", "Send me product updates")}`));

    const styledControls = styledState.controls.filter((control) => control.capabilities?.includes("CHECK_VIA_LABEL"));
    expect(styledControls).toHaveLength(1);
    const styledAction = styledState.actions.find((action) => action.controlId === styledControls[0]!.controlId)!;
    expect(styledAction.semanticFamily).toMatch(/^CHECK_VIA_LABEL:OPTIONAL:sha256:/u);
    expect(styledState.hashes.semanticStateHash).not.toBe(ordinaryState.hashes.semanticStateHash);
    expect(styledState.hashes.executionStateHash).not.toBe(ordinaryState.hashes.executionStateHash);

    expect(planningDecisionProjection(styledState, "REGISTRATION")).toEqual(planningDecisionProjection(ordinaryState, "REGISTRATION"));

    const ctx: PlatformModelRequestContext = {
      runId: "run-i4-browser",
      intentRef: "fulfillment-i4-browser",
      operation: "AI_PLAN",
      ordinal: 1,
      policyVersion: "placement-fulfillment-policy/v1",
      idempotencyKey: "plan-i4-browser",
      budgetLimitUsd: 1.15,
      budgetScopeRef: "cohort-i4-browser",
      budgetScopeLimitUsd: 1,
      requestAuthorizationCeilingUsd: 0.26,
      schemaRepairAttempt: 0,
    };
    const requests: Record<string, PlatformModelRequest> = {};
    for (const [label, state] of [["ordinary", ordinaryState], ["styled", styledState]] as const) {
      const emailActionId = state.actions.find((action) => action.tool === "FILL" && action.valueRef === "EMAIL")!.actionId;
      const planned = await new ExecutionPlanner({
        generate: async (req) => {
          requests[label] = req;
          return { value: { kind: "ACTIONS", actionIds: [emailActionId] }, model: "fixture-model", inputTokens: 32, outputTokens: 8, costUsd: 0.002, durationMs: 1, schemaRepairs: 0 };
        },
      }).plan({ state, planType: "REGISTRATION", modelContext: ctx });
      expect(planned.source).toBe("AI");
      expect(planned.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual([emailActionId]);
    }
    expect(requests.styled!.input).toBe(requests.ordinary!.input);
    expect(requests.styled!.schema).toEqual(requests.ordinary!.schema);
    expect(requests.styled!.input).not.toContain(styledAction.actionId);
  }, 30_000);
});
