import { inspectCurrentRegistrationCapability, inspectCurrentRegistrationPrefillCapability, registrationSubmitPending, type StructuredPageState } from "@veriflow/shared";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";

/**
 * Characterization of the registration submit-uniqueness decision (the 2026-09-28 canary stopped with
 * REGISTRATION_SUBMIT_NOT_UNIQUE). Each case is a synthetic /register form served by request interception in a real
 * Chromium, run through the real extractor and the shared capability. Nothing is submitted: no case clicks anything.
 *
 * `target` is what GOAL exploration uses to hand a FRESH_REGISTRATION over to REGISTER work
 * (registrationSurfaceDiscoverable || registrationSubmitPendingDiscoverable, fulfillment-live-browser-runtime.ts).
 * When it is false and the planner asks for REQUEST_FRESH_REGISTRATION, the worker stops with the STRICT code.
 */
const FIELDS = `
  <input type="text" name="username" autocomplete="username" aria-label="Username">
  <input type="email" name="email" autocomplete="email" aria-label="E-mail address">
  <input type="password" name="password" autocomplete="new-password" aria-label="Password">
  <input type="password" name="password_confirmation" autocomplete="new-password" aria-label="Confirm Password">`;
const GENDER_SELECT = `<select name="gender" aria-label="Gender"><option value="female" selected>Female</option><option value="male">Male</option></select>`;
const TERMS = `<p>By creating your account, you agree to our <a href="/terms/terms">Terms of Use</a> &amp; <a href="/terms/privacy-policy">Privacy Policy</a></p>`;
const form = (inner: string, attrs = `method="post" action="/register"`) => `<form ${attrs} id="f">${FIELDS}${inner}${TERMS}</form>`;
const html = (body: string) => `<!doctype html><html><head><title>Register</title></head><body><h1>Sign up</h1>${body}</body></html>`;

type Case = { name: string; body: string; expect: { commit: string; buttons: number; submits: number; strict: string; prefill: string; target: boolean } };
const CASES: Case[] = [
  { name: "O1 shape: one disabled named <button type=submit>, gender select, terms links",
    body: form(`${GENDER_SELECT}<button type="submit" disabled>Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "PENDING_SUBMIT", target: true } },
  { name: "one disabled <input type=submit value=\"Let's Go !\"> (the label ignores value)",
    body: form(`${GENDER_SELECT}<input type="submit" value="Let's Go !" disabled>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "REGISTRATION_SUBMIT_NOT_UNIQUE", target: false } },
  { name: "one disabled unnamed <button type=submit> (CSS icon, no text, no aria-label)",
    body: form(`${GENDER_SELECT}<button type="submit" disabled class="icon"></button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "REGISTRATION_SUBMIT_NOT_UNIQUE", target: false } },
  { name: "disabled submit plus a password-visibility <button type=button>",
    body: form(`${GENDER_SELECT}<button type="button" aria-label="Show password">&#128065;</button><button type="submit" disabled>Let's Go !</button>`),
    expect: { commit: "UNKNOWN", buttons: 2, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "disabled submit plus gender as two <button type=button> toggles",
    body: form(`<button type="button" aria-pressed="true">Female</button><button type="button" aria-pressed="false">Male</button><button type="submit" disabled>Let's Go !</button>`),
    expect: { commit: "UNKNOWN", buttons: 3, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "disabled submit plus gender as radio inputs",
    body: form(`<label><input type="radio" name="gender" value="female" checked>Female</label><label><input type="radio" name="gender" value="male">Male</label><button type="submit" disabled>Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "PENDING_SUBMIT", target: true } },
  { name: "ENABLED submit plus a password-visibility <button type=button> (only the native submit is the commit)",
    body: form(`${GENDER_SELECT}<button type="button" aria-label="Show password">&#128065;</button><button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 2, submits: 1, strict: "READY", prefill: "READY", target: true } },
  { name: "ENABLED submit plus a social sign-in <button type=button>",
    body: form(`${GENDER_SELECT}<button type="button">Sign up with Google</button><button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 2, submits: 1, strict: "READY", prefill: "READY", target: true } },
  { name: "ENABLED submit alone",
    body: form(`${GENDER_SELECT}<button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 1, strict: "READY", prefill: "READY", target: true } },
  { name: "two genuinely competing ENABLED submits",
    body: form(`${GENDER_SELECT}<button type="submit" name="plan" value="free">Join free</button><button type="submit" name="plan" value="pro">Join pro</button>`),
    expect: { commit: "UNKNOWN", buttons: 2, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "two DISABLED competing submits",
    body: form(`${GENDER_SELECT}<button type="submit" disabled>Join free</button><button type="submit" disabled>Join pro</button>`),
    expect: { commit: "UNKNOWN", buttons: 2, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "non-native commit: no method (GET form) and a JS button",
    body: form(`${GENDER_SELECT}<button type="button">Let's Go !</button>`, `id="g"`),
    expect: { commit: "NONE", buttons: 1, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "non-native commit: POST form whose only button is type=button (JS submit)",
    body: form(`${GENDER_SELECT}<button type="button">Let's Go !</button>`),
    expect: { commit: "UNKNOWN", buttons: 1, submits: 0, strict: "REGISTRATION_COMMIT_NOT_OWNED", prefill: "REGISTRATION_COMMIT_NOT_OWNED", target: false } },
  { name: "no native submit, only a <button type=reset> and a JS role=button div \"Let's Go !\": neither is a submit, so none is offered",
    body: form(`${GENDER_SELECT}<button type="reset">Clear</button><div role="button" tabindex="0">Let's Go !</div>`),
    expect: { commit: "NATIVE_FORM", buttons: 2, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "REGISTRATION_SUBMIT_NOT_UNIQUE", target: false } },
  { name: "ENABLED <button> without a type attribute beside a password toggle",
    body: form(`${GENDER_SELECT}<button type="button" aria-label="Show password">&#128065;</button><button>Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 2, submits: 1, strict: "READY", prefill: "READY", target: true } },
  { name: "ENABLED submit beside a role=button div",
    body: form(`${GENDER_SELECT}<div role="button" tabindex="0">Help</div><button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 2, submits: 1, strict: "READY", prefill: "READY", target: true } },
  { name: "one aria-disabled (not natively disabled) submit",
    body: form(`${GENDER_SELECT}<button type="submit" aria-disabled="true">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "PENDING_SUBMIT", target: true } },
  { name: "ENABLED submit with a required Gender radio group left unchecked",
    body: form(`<label><input type="radio" name="gender" value="female" required>Female</label><label><input type="radio" name="gender" value="male" required>Male</label><button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "REGISTRATION_SUBMIT_NOT_UNIQUE", target: false } },
  { name: "ENABLED submit with a filled but invalid required non-phone field",
    body: form(`<input type="text" name="nickname" aria-label="Nickname" required pattern="[0-9]+" value="abc">${GENDER_SELECT}<button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SUBMIT_NOT_UNIQUE", prefill: "REGISTRATION_SUBMIT_NOT_UNIQUE", target: false } },
  { name: "ENABLED submit with a filled but invalid PHONE field (a PHONE blocker on the surface, a different code)",
    body: form(`<input type="text" name="phone" aria-label="Phone" required pattern="[0-9]+" value="abc">${GENDER_SELECT}<button type="submit">Let's Go !</button>`),
    expect: { commit: "NATIVE_FORM", buttons: 1, submits: 0, strict: "REGISTRATION_SURFACE_NOT_UNIQUE", prefill: "REGISTRATION_SURFACE_NOT_UNIQUE", target: false } },
];

function summarize(state: StructuredPageState) {
  const surface = state.surfaces.find((candidate) => candidate.active && candidate.role === "REGISTRATION");
  const buttons = surface ? state.controls.filter((control) => control.surfaceId === surface.surfaceId && control.kind === "BUTTON") : [];
  const submits = state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT");
  const strict = inspectCurrentRegistrationCapability(state);
  const prefill = inspectCurrentRegistrationPrefillCapability(state);
  return {
    role: surface?.role ?? null,
    commit: surface?.commit.kind ?? null,
    buttons: buttons.length,
    buttonShape: buttons.map((button) => ({ disabled: button.disabled, named: Boolean(button.accessibleName) })),
    submits: submits.length,
    strict: strict.ready ? "READY" : strict.code,
    prefill: prefill.ready ? (prefill.contract.commitMode === "PENDING_SUBMIT" ? "PENDING_SUBMIT" : "READY") : prefill.code,
    target: strict.ready || registrationSubmitPending(state),
  };
}

describe("registration submit uniqueness: current behaviour by form shape", () => {
  let browser: Browser;
  const origin = "https://site.test";
  beforeAll(async () => { browser = await chromium.launch({ headless: true, ...(process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE ? { executablePath: process.env.VERIFLOW_TEST_CHROMIUM_EXECUTABLE } : {}) }); });
  afterAll(async () => { await browser?.close(); });

  async function observe(body: string) {
    const context = await browser.newContext();
    let posts = 0;
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) return route.abort();
      if (request.method() !== "GET") { posts += 1; return route.abort(); }
      return route.fulfill({ status: 200, contentType: "text/html", body: html(body) });
    });
    const page = await context.newPage();
    await page.goto(`${origin}/register`);
    const command = {
      schemaVersion: "browser-execution-command/v1", executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN",
      siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
      requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60_000).toISOString(), contextGeneration: 1,
      capability: { scope: "BROWSER_READONLY", conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
      target: { canonicalOrigin: origin, path: "/register" },
    };
    const state = await extractWorkerStructuredPageState(page, command as never, new Date().toISOString());
    await context.close();
    return { state, posts };
  }

  for (const testCase of CASES) {
    it(testCase.name, async () => {
      const { state, posts } = await observe(testCase.body);
      const summary = summarize(state);
      expect(posts).toBe(0);
      expect(summary.role).toBe("REGISTRATION");
      expect({ commit: summary.commit, buttons: summary.buttons, submits: summary.submits, strict: summary.strict, prefill: summary.prefill, target: summary.target })
        .toEqual(testCase.expect);
    });
  }
});
