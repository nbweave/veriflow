import { inspectCurrentRegistrationCapability, inspectCurrentRegistrationPrefillCapability, registrationSubmitPending } from "@veriflow/shared";
import { describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";

// The fixture.example candidate canary (2026-09-27, 541ea63) stalled on a register page whose only submit, "Let's Go !",
// is rendered disabled until the required fields are filled (O1 observation, 2026-09-25). The live PLANNING_PREPARED
// source state was: a REGISTRATION surface, active, commit UNKNOWN, 4 FILL and 7 NAVIGATE actions, no CLICK and no
// REGISTRATION_SUBMIT. The registration capability required a current submit action BEFORE any fill, and the fill is
// what enables the submit: a bootstrap deadlock.
//
// The fix records the known commit MECHANISM (native same-origin POST) while its one submit is disabled, and admits it
// to the PREFILL capability only. The disabled control still gets no action, so nothing can click it, and the strict
// capability, which admission requires, stays refused until an enabled submit is observed.

function control(overrides: Record<string, unknown>) {
  return { tag: "input", type: "", role: "", autocomplete: "", name: "", label: "", required: false, disabled: false, checked: null, readonly: false, hasValue: false, validity: null, aria: {}, ...overrides };
}

function command(path: string) {
  return { schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const, siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1", requestedAt: "2026-09-27T12:35:00.000Z", deadlineAt: "2026-09-27T12:36:00.000Z", contextGeneration: 2, capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 }, target: { canonicalOrigin: "https://site.test", path } };
}

const registrationFields = () => [
  control({ type: "text", name: "username", label: "Username", required: true }),
  control({ type: "email", name: "email", label: "E-mail", required: true }),
  control({ type: "password", name: "password", label: "Password", required: true }),
  control({ type: "password", name: "password_confirmation", label: "Confirm Password", required: true }),
];

function page(path: string, form: Record<string, unknown>) {
  return {
    url: () => `https://site.test${path}`,
    evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false, forms: [form] }),
  };
}

async function observe(path: string, form: Record<string, unknown>) {
  return extractWorkerStructuredPageState(page(path, form) as never, command(path) as never, "2026-09-27T12:35:00.000Z");
}

const fixtureForm = (submit: Record<string, unknown>) => ({ method: "post", action: "/register", controls: [
  ...registrationFields(),
  control({ tag: "button", type: "submit", name: "submit", label: "Let's Go !", ...submit }),
] });

describe("registration whose one native submit is disabled until the required fields are filled", () => {
  it("records the native commit, emits no submit action, and is ready for PREFILL only", async () => {
    const state = await observe("/register", fixtureForm({ disabled: true }));
    const surface = state.surfaces.find((item) => item.role === "REGISTRATION" && item.active)!;

    expect(surface.commit).toMatchObject({ kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true });
    expect(surface.readiness.commitAvailable).toBe(false);
    expect(state.actions.filter((action) => action.tool === "CLICK")).toEqual([]);
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toEqual([]);
    expect(state.actions.filter((action) => action.tool === "FILL").length).toBeGreaterThanOrEqual(4);

    // No submit before authority: the strict capability (required by admission) refuses.
    expect(inspectCurrentRegistrationCapability(state)).toEqual({ ready: false, code: "REGISTRATION_SUBMIT_NOT_UNIQUE" });
    const prefill = inspectCurrentRegistrationPrefillCapability(state);
    expect(prefill).toMatchObject({ ready: true, contract: { commitMode: "PENDING_SUBMIT", submitActionId: null, mailboxRequired: true } });
    const disabledButton = state.controls.find((item) => item.kind === "BUTTON" && item.disabled)!;
    expect(prefill.ready && prefill.contract.commitMode === "PENDING_SUBMIT" && prefill.contract.pendingControlId).toBe(disabledButton.controlId);
    expect(registrationSubmitPending(state)).toBe(true);
  });

  it("is an ordinary ready registration once the same submit is enabled", async () => {
    const state = await observe("/register", fixtureForm({ disabled: false }));

    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(1);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: true, contract: { commitMode: "SUBMIT" } });
    expect(registrationSubmitPending(state)).toBe(false);
  });

  it("keeps the previous UNKNOWN commit for two disabled submits", async () => {
    const state = await observe("/register", { method: "post", action: "/register", controls: [
      ...registrationFields(),
      control({ tag: "button", type: "submit", name: "a", label: "Register", disabled: true }),
      control({ tag: "button", type: "submit", name: "b", label: "Register now", disabled: true }),
    ] });

    expect(state.surfaces.find((item) => item.role === "REGISTRATION")!.commit.kind).toBe("UNKNOWN");
    expect(registrationSubmitPending(state)).toBe(false);
    expect(inspectCurrentRegistrationPrefillCapability(state)).toEqual({ ready: false, code: "REGISTRATION_COMMIT_NOT_OWNED" });
  });

  it("keeps the previous commit for an off-origin action or a GET form", async () => {
    const offOrigin = await observe("/register", { ...fixtureForm({ disabled: true }), action: "https://elsewhere.test/register" });
    expect(offOrigin.surfaces.find((item) => item.role === "REGISTRATION")!.commit.kind).toBe("UNKNOWN");
    expect(registrationSubmitPending(offOrigin)).toBe(false);

    const get = await observe("/register", { ...fixtureForm({ disabled: true }), method: "get" });
    expect(get.surfaces.find((item) => item.role === "REGISTRATION")!.commit.kind).toBe("NONE");
    expect(registrationSubmitPending(get)).toBe(false);
  });

  it("does not take a named disabled plain button for an unnamed disabled submit", async () => {
    const state = await observe("/register", { method: "post", action: "/register", controls: [
      ...registrationFields(),
      control({ tag: "button", type: "submit", name: "", label: "", disabled: true }),
      control({ tag: "button", type: "button", name: "help", label: "Help", disabled: true }),
    ] });

    expect(registrationSubmitPending(state)).toBe(false);
    expect(inspectCurrentRegistrationPrefillCapability(state)).toMatchObject({ ready: false });
  });

  it("keeps the previous shape when an enabled plain button sits beside the disabled submit", async () => {
    const state = await observe("/register", { method: "post", action: "/register", controls: [
      ...registrationFields(),
      control({ tag: "button", type: "button", name: "toggle", label: "Show password" }),
      control({ tag: "button", type: "submit", name: "submit", label: "Let's Go !", disabled: true }),
    ] });

    expect(state.surfaces.find((item) => item.role === "REGISTRATION")!.commit.kind).toBe("UNKNOWN");
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toEqual([]);
    expect(registrationSubmitPending(state)).toBe(false);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: false });
  });

  it("keeps the previous shape when an enabled role=button element sits beside the disabled submit", async () => {
    const state = await observe("/register", { method: "post", action: "/register", controls: [
      ...registrationFields(),
      control({ tag: "span", type: "", role: "button", name: "", label: "Show password" }),
      control({ tag: "button", type: "submit", name: "submit", label: "Let's Go !", disabled: true }),
    ] });

    expect(state.surfaces.find((item) => item.role === "REGISTRATION")!.commit.kind).toBe("UNKNOWN");
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toEqual([]);
    expect(registrationSubmitPending(state)).toBe(false);
  });

  it("does not take an enabled submit that lost its action to an invalid field for a pending one", async () => {
    const state = await observe("/register", { method: "post", action: "/register", controls: [
      control({ type: "text", name: "username", label: "Username", required: true, hasValue: true, validity: { valid: false, valueMissing: false, typeMismatch: false, patternMismatch: true, tooShort: false, tooLong: false, badInput: false, customError: false } }),
      ...registrationFields().slice(1),
      control({ tag: "button", type: "button", name: "help", label: "Help", disabled: true }),
      control({ tag: "button", type: "submit", name: "submit", label: "Register" }),
    ] });

    expect(registrationSubmitPending(state)).toBe(false);
  });

  it("leaves a LOGIN form with a disabled submit exactly as before", async () => {
    const state = await observe("/login", { method: "post", action: "/login", controls: [
      control({ type: "email", name: "email", label: "E-mail", required: true, autocomplete: "username" }),
      control({ type: "password", name: "password", label: "Password", required: true, autocomplete: "current-password" }),
      control({ tag: "button", type: "submit", name: "login", label: "Log in", disabled: true }),
    ] });
    const login = state.surfaces.find((item) => item.role === "LOGIN");

    expect(login?.commit.kind).toBe("UNKNOWN");
    expect(state.actions.filter((action) => action.derivedIntent === "LOGIN_SUBMIT")).toEqual([]);
  });
});
