import { describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { recognizeLoginEmailCodePage } from "./login-email-code-page";

type Raw = ReturnType<typeof control>;

describe("recognizeLoginEmailCodePage", () => {
  it.each([true, false])("recognizes a single confirmation-code form (required=%s) with one fill and one submit", async (required) => {
    const state = await observe([form([codeInput({ required }), submitButton()])]);
    const recognition = recognizeLoginEmailCodePage(state);
    const surface = state.surfaces[0]!;
    const fill = state.actions.find((action) => action.tool === "FILL" && action.valueRef === "EMAIL_VERIFICATION_CODE")!;
    const submit = state.actions.find((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")!;
    expect(recognition).toEqual({ kind: "CODE_PAGE", surfaceId: surface.surfaceId, formFingerprint: surface.formFingerprint, codeActionIds: [fill.actionId], submitActionIds: [submit.actionId], ambiguous: false });
  });

  it("recognizes the existing one-time-code wording too", async () => {
    const state = await observe([form([codeInput({ autocomplete: "one-time-code", name: "verification_code", label: "Email verification code" }), submitButton()])]);
    expect(recognizeLoginEmailCodePage(state)).toMatchObject({ kind: "CODE_PAGE", ambiguous: false });
  });

  it("returns NONE for a page with no code control", async () => {
    const state = await observe([form([control({ type: "text", name: "q", label: "Search" }), submitButton()])]);
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "NONE" });
  });

  it("returns NONE for a promo-code form", async () => {
    const state = await observe([form([codeInput({ name: "promo_code", label: "Promo code" }), submitButton()])], "/checkout");
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "NONE" });
  });

  it("returns NONE for a password login form that also asks for a code (MFA blocker)", async () => {
    const state = await observe([form([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "current-password", name: "password", label: "Password", required: true }),
      codeInput({ required: true }),
      submitButton(),
    ])], "/login");
    expect(state.surfaces[0]).toMatchObject({ role: "LOGIN", blockers: ["MFA"] });
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "NONE" });
  });

  it("returns NONE when the only code control is disabled", async () => {
    const state = await observe([form([codeInput({ disabled: true }), submitButton()])]);
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "NONE" });
  });

  it("ignores an MFA login form's code action next to an owned verification form", async () => {
    const state = await observe([
      form([codeInput({ required: true }), submitButton()]),
      form([
        control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
        control({ type: "password", autocomplete: "current-password", name: "password", label: "Password", required: true }),
        codeInput({ name: "login_code", label: "Login code" }),
        submitButton("sign_in", "Sign in"),
      ], "/login"),
    ]);
    const verification = state.surfaces.find((surface) => surface.role === "VERIFICATION")!;
    const login = state.surfaces.find((surface) => surface.role === "LOGIN")!;
    expect(login.blockers).toEqual(["MFA"]);
    const loginCode = state.controls.find((item) => item.surfaceId === login.surfaceId && item.semanticRole === "EMAIL_VERIFICATION_CODE")!;
    // Whether or not the extractor emits actions for the inactive login surface, a code FILL bound to a login control must not count.
    const withLoginFill = { ...state, actions: [...state.actions, { actionId: "action-login-code-fill", tool: "FILL" as const, controlId: loginCode.controlId, navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE" as const, semanticFamily: "FILL:EMAIL_VERIFICATION_CODE:x", derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [] }] };
    const recognition = recognizeLoginEmailCodePage(withLoginFill);
    expect(recognition).toMatchObject({ kind: "CODE_PAGE", surfaceId: verification.surfaceId, codeActionIds: [expect.any(String)], submitActionIds: [expect.any(String)], ambiguous: false });
    expect(recognition.kind === "CODE_PAGE" && recognition.codeActionIds).not.toContain("action-login-code-fill");
  });

  it("is ambiguous when two verification surfaces hold code controls", async () => {
    const state = await observe([form([codeInput(), submitButton()]), form([codeInput({ name: "security_code", label: "Security code" }), submitButton()], "/verify-other")]);
    expect(state.surfaces.filter((surface) => surface.role === "VERIFICATION")).toHaveLength(2);
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "CODE_PAGE", surfaceId: null, formFingerprint: null, codeActionIds: [], submitActionIds: [], ambiguous: true });
  });

  it("is ambiguous when one surface has two code fill actions", async () => {
    const state = await observe([form([codeInput(), codeInput({ name: "code2", label: "Security code" }), submitButton()])]);
    const recognition = recognizeLoginEmailCodePage(state);
    expect(recognition).toMatchObject({ kind: "CODE_PAGE", surfaceId: state.surfaces[0]!.surfaceId, ambiguous: true });
    expect(recognition.kind === "CODE_PAGE" && recognition.codeActionIds).toHaveLength(2);
  });

  it("is ambiguous when the surface has no single owned submit", async () => {
    const state = await observe([form([codeInput(), submitButton(), submitButton("resend", "Resend")])]);
    expect(recognizeLoginEmailCodePage(state)).toMatchObject({ kind: "CODE_PAGE", surfaceId: state.surfaces[0]!.surfaceId, submitActionIds: [], ambiguous: true });
  });

  it("recognizes a loose code control as an ambiguous code page", async () => {
    const state = await observe([], "/login/confirm", [codeInput(), submitButton()]);
    expect(state.controls.find((item) => item.semanticRole === "EMAIL_VERIFICATION_CODE")).toMatchObject({ surfaceId: null });
    expect(recognizeLoginEmailCodePage(state)).toEqual({ kind: "CODE_PAGE", surfaceId: null, formFingerprint: null, codeActionIds: [], submitActionIds: [], ambiguous: true });
  });

  it("is ambiguous when a loose code control sits next to an owned verification form", async () => {
    const state = await observe([form([codeInput(), submitButton()])], "/login/confirm", [codeInput({ name: "email_code", label: "Email code" })]);
    expect(recognizeLoginEmailCodePage(state)).toMatchObject({ kind: "CODE_PAGE", surfaceId: state.surfaces[0]!.surfaceId, codeActionIds: [expect.any(String)], submitActionIds: [expect.any(String)], ambiguous: true });
  });
});

async function observe(forms: Array<{ method: string; action: string; controls: Raw[] }>, path = "/login/confirm", looseControls: Raw[] = []) {
  const page = {
    url: () => `https://site.test${path}`,
    evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls, links: [], captchaPresent: false, forms }),
  };
  return extractWorkerStructuredPageState(page as never, command(path), "2026-08-17T10:00:00.000Z");
}
function form(controls: Raw[], action = "/login/confirm") {
  return { method: "post", action, controls };
}
function codeInput(overrides: Record<string, unknown> = {}) {
  return control({ type: "text", name: "code", label: "Confirmation code", required: false, ...overrides });
}
function submitButton(name = "continue", label = "Continue") {
  return control({ tag: "button", type: "submit", role: "button", name, label });
}
function control(overrides: Record<string, unknown>) {
  return { tag: "input", type: "", role: "", autocomplete: "", name: "", label: "", required: false, disabled: false, checked: null, readonly: false, hasValue: false, validity: null, aria: {}, ...overrides };
}
function command(path: string) {
  return { schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const, siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1", requestedAt: "2026-08-17T10:00:00.000Z", deadlineAt: "2026-08-17T10:01:00.000Z", contextGeneration: 2, capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 }, target: { canonicalOrigin: "https://site.test", path } };
}
