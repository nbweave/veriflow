import { type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { targetForAction } from "./fulfillment-live-browser-runtime";

/**
 * The extractor's caps (browser-structured-page-state.ts: MAX_SURFACES = 16 visible forms, 96 controls per form, and
 * a global MAX_CONTROLS = 96 across every form). The binding in fulfillment-live-browser-runtime.ts (VISIBLE_FORM_SELECTOR
 * / VISIBLE_CONTROL_SELECTOR, observedControlElement's own .slice(0, 16) / .slice(0, 96)) must land on the exact same
 * controls the extractor reported, right at every boundary -- one past it, and it must refuse to observe at all.
 */
describe("extractor caps: the runtime's control lists agree with the extractor's, at every boundary", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  const command = {
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: origin, path: "/x" },
  };

  async function site(html: string) {
    const context = await browser.newContext();
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      return route.fulfill({ status: 200, contentType: "text/html", body: html });
    });
    const page = await context.newPage();
    await page.goto(`${origin}/x`);
    return { context, page };
  }

  function form(prefix: string, controlCount: number) {
    const controls = Array.from({ length: controlCount }, (_, index) => `<input type="text" aria-label="${prefix}-${index + 1}">`).join("");
    return `<form method="post" action="/${prefix}">${controls}</form>`;
  }

  async function bindsToItself(page: Page, state: StructuredPageState, accessibleName: string) {
    const control = state.controls.find((candidate) => candidate.accessibleName === accessibleName);
    if (!control) return false;
    const action = { controlId: control.controlId, tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL" } as StructuredPageState["actions"][number];
    const target = await targetForAction(page, state, action);
    return await target.evaluate((element) => element.getAttribute("aria-label")) === accessibleName;
  }

  it("(a) 16 visible forms: a control in the 16th form is observed and binds to its own element", async () => {
    const html = `<!doctype html><html><body>${Array.from({ length: 16 }, (_, index) => form(`f${index + 1}`, 1)).join("")}</body></html>`;
    const { context, page } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
      expect(state.surfaces).toHaveLength(16);
      expect(await bindsToItself(page, state, "f16-1")).toBe(true);
    } finally { await context.close(); }
  });

  it("(b) 17 visible forms: nothing from the 17th is observed", async () => {
    const html = `<!doctype html><html><body>${Array.from({ length: 17 }, (_, index) => form(`f${index + 1}`, 1)).join("")}</body></html>`;
    const { context, page } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
      expect(state.surfaces).toHaveLength(16);
      expect(state.controls.some((control) => control.accessibleName === "f17-1")).toBe(false);
    } finally { await context.close(); }
  });

  it("(c) one form with exactly 96 visible controls: the 96th is observed and binds to itself", async () => {
    const html = `<!doctype html><html><body>${form("c", 96)}</body></html>`;
    const { context, page } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
      expect(state.controls).toHaveLength(96);
      expect(await bindsToItself(page, state, "c-96")).toBe(true);
    } finally { await context.close(); }
  });

  it("(d) one form with 97 controls: the 97th is not observed", async () => {
    const html = `<!doctype html><html><body>${form("d", 97)}</body></html>`;
    const { context, page } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
      expect(state.controls).toHaveLength(96);
      expect(state.controls.some((control) => control.accessibleName === "d-97")).toBe(false);
    } finally { await context.close(); }
  });

  it("(e) global cap: form A with 90 controls, form B with 20 -- B's first 6 are observed and bind to their own element, B's 7th is not", async () => {
    const html = `<!doctype html><html><body>${form("a", 90)}${form("b", 20)}</body></html>`;
    const { context, page } = await site(html);
    try {
      const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
      expect(state.controls).toHaveLength(96);
      for (let index = 1; index <= 6; index += 1) {
        expect(await bindsToItself(page, state, `b-${index}`)).toBe(true);
      }
      expect(state.controls.some((control) => control.accessibleName === "b-7")).toBe(false);
    } finally { await context.close(); }
  });
});
