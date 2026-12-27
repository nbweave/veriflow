import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "@playwright/test";
import { inspectCurrentRegistrationCapability, registrationSubmitPending, type StructuredPageState } from "../../packages/shared/src/index";
import { extractWorkerStructuredPageState } from "../worker/src/browser-structured-page-state";
import { planVNextCandidateSemanticReplay, type VNextCandidateSemanticRouteContract, type VNextSemanticAction } from "../api/src/platform/platform-vnext-semantic-adapter";
import { ExecutionPlanner, withoutLabelOperatedCheck } from "../api/src/platform/platform-placement-fulfillment";
import { PlatformFulfillmentPlanningService } from "../api/src/platform/platform-fulfillment-planning.service";

const origin = "https://site.test";
const html = `<!doctype html><html><head><title>Register</title></head><body>
<form method="post" action="/register" id="register">
  <label for="u">Username</label><input type="text" id="u" name="username" required>
  <label for="e">E-mail address</label><input type="email" id="e" name="email" required>
  <label for="p">Password</label><input type="password" id="p" name="password" required>
  <label for="c">Confirm Password</label><input type="password" id="c" name="confirm_password" required>
  <label for="gender">Gender</label><select name="gender" id="gender"><option value="female" selected>Female</option><option value="male">Male</option></select>
  <input type="checkbox" name="accept_terms" id="accept_terms" onchange="document.getElementById('sign_submit').disabled = !this.checked" style="display:none">
  <label for="accept_terms">By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a></label>
  <button type="submit" id="sign_submit" disabled>Let's Go !</button>
</form></body></html>`;

describe("D3 offline: the fixture REGISTRATION route with and without an explicit CHECK", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}),
    });
  });
  afterAll(async () => { await browser?.close(); });

  const command = (at: string) => ({
    schemaVersion: "browser-execution-command/v1", executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN",
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: at, deadlineAt: new Date(Date.parse(at) + 60_000).toISOString(), contextGeneration: 1,
    capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path: "/register" },
  });
  const contract = (routes: VNextSemanticAction[]): VNextCandidateSemanticRouteContract => ({
    exactDomain: "site.test", candidateRef: "candidate-proposal-offline", candidateHash: `sha256:${"0".repeat(64)}`, planningMode: "STAGED",
    accountRoute: "ACCOUNT_REQUIRED", entrypoints: { register: `${origin}/register` }, routes: { REGISTRATION: routes },
  });
  const fill = (valueRef: string): VNextSemanticAction => ({ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: valueRef as never, semanticFamily: `FILL:${valueRef}` });
  const submit: VNextSemanticAction = { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "CLICK:BUTTON:sha256:0fc2eb557b61e384151523a48c60374317ef8efb947dc6bd9eb7c7aa21010b78" };
  const planned = (routeContract: VNextCandidateSemanticRouteContract, state: StructuredPageState) => {
    const plan = planVNextCandidateSemanticReplay(routeContract, state, "REGISTRATION") as { plan: { nodes: Array<{ kind: string; actionId?: string }> } };
    return plan.plan.nodes.filter((node) => node.kind === "BROWSER_ACTION").map((node) => state.actions.find((action) => action.actionId === node.actionId)!.tool);
  };

  it("the current route fills only; the proposed route (with the observed terms CHECK) fills and checks, then plans the one submit once it is enabled", async () => {
    const context = await browser.newContext();
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin && route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "text/html", body: html }) : route.abort());
    const page = await context.newPage();
    try {
      await page.goto(`${origin}/register`);
      const pending = await extractWorkerStructuredPageState(page, command(new Date().toISOString()) as never, new Date().toISOString());
      expect(registrationSubmitPending(pending)).toBe(true);
      const check = pending.actions.filter((action) => action.tool === "CHECK");
      expect(check).toHaveLength(1);
      const proposedCheck: VNextSemanticAction = { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: check[0]!.semanticFamily };
      const fills = ["USERNAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION"].map(fill);
      const current = contract([...fills, submit]);
      const proposed = contract([...fills, proposedCheck, submit]);

      expect(planned(current, pending).sort()).toEqual(["FILL", "FILL", "FILL", "FILL"]);
      expect(planned(proposed, pending).sort()).toEqual(["CHECK", "FILL", "FILL", "FILL", "FILL"]);

      await page.evaluate(() => {
        for (const [id, value] of [["u", "member"], ["e", "member@example.test"], ["p", "Aa1!correcthorsebatt"], ["c", "Aa1!correcthorsebatt"]] as const) {
          const input = document.getElementById(id) as HTMLInputElement; input.value = value; input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        (document.querySelector("label[for=accept_terms]") as HTMLLabelElement).click();
      });
      const enabled = await extractWorkerStructuredPageState(page, command(new Date().toISOString()) as never, new Date().toISOString());
      const capability = inspectCurrentRegistrationCapability(enabled);
      expect(capability).toMatchObject({ ready: true, contract: { commitMode: "SUBMIT" } });
      expect(planned(proposed, enabled)).toContain("CLICK");
      expect(proposedCheck.semanticFamily).toMatch(/^CHECK_VIA_LABEL:OPTIONAL:sha256:[a-f0-9]{64}$/u);

      const otherLabel = contract([...fills, { ...proposedCheck, semanticFamily: `CHECK_VIA_LABEL:OPTIONAL:sha256:${"1".repeat(64)}` }, submit]);
      const plainFamily = contract([...fills, { ...proposedCheck, semanticFamily: proposedCheck.semanticFamily.replace(/^CHECK_VIA_LABEL:/u, "CHECK:") }, submit]);
      expect(planned(otherLabel, pending).sort()).toEqual(["FILL", "FILL", "FILL", "FILL"]);
      expect(planned(plainFamily, pending).sort()).toEqual(["FILL", "FILL", "FILL", "FILL"]);
      expect(() => planned(otherLabel, enabled)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
      expect(() => planned(plainFamily, enabled)).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");

      const generic = await new ExecutionPlanner().plan({ state: pending, planType: "REGISTRATION", modelContext: null });
      const genericTools = (generic.plan as { nodes: Array<{ kind: string; actionId?: string }> }).nodes
        .filter((node) => node.kind === "BROWSER_ACTION").map((node) => pending.actions.find((action) => action.actionId === node.actionId)!.tool);
      expect(genericTools).not.toContain("CHECK");

      const planWith = (actionId: string) => ({ source: "MODEL", plan: { nodes: [{ nodeId: "node-1", kind: "BROWSER_ACTION", actionId }] } }) as never;
      expect(() => withoutLabelOperatedCheck(planWith(check[0]!.actionId), pending)).toThrow("LABEL_OPERATED_CHECK_REQUIRES_ROUTE");
      const fillAction = pending.actions.find((action) => action.tool === "FILL")!;
      expect(withoutLabelOperatedCheck(planWith(fillAction.actionId), pending)).toBeTruthy();
      const service = new PlatformFulfillmentPlanningService({ generate: async () => { throw new Error("unused"); } } as never);
      vi.spyOn((service as unknown as { planner: ExecutionPlanner }).planner, "plan").mockImplementation(async () => withoutLabelOperatedCheck(planWith(check[0]!.actionId), pending));
      await expect(service.plan({
        state: pending, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
        policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
      })).resolves.toEqual({ state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "label-operated-check-requires-route" });
    } finally { await context.close(); }
  }, 30_000);
});
