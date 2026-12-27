import { computeStructuredPageStateHashes, inspectCurrentRegistrationCapability, inspectCurrentRegistrationPrefillCapability, mailboxMagicLinkVerificationIdentity } from "@veriflow/shared";
import { describe, expect, it } from "vitest";
import { bindWorkerMagicLinkVerificationAction, extractWorkerStructuredPageState, redactWorkerMagicLinkLocation } from "./browser-structured-page-state";
import { recognizeLoginEmailCodePage } from "./login-email-code-page";

describe("worker StructuredPageState verification semantics", () => {
  it.each([
    { name: "password2", label: "Password (again):" },
    { name: "password_confirmation", label: "Confirm password" },
  ])("recognizes password confirmation without autocomplete: $name", async (confirmation) => {
    const page = registrationPage([
      control({ type: "text", name: "username", label: "Username:" }),
      control({ type: "password", name: "password1", label: "Password:" }),
      control({ type: "password", ...confirmation }),
      control({ tag: "button", type: "submit", name: "register", label: "Register" }),
    ]);
    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.controls.filter((item) => item.semanticRole === "PASSWORD")).toHaveLength(1);
    expect(state.controls.filter((item) => item.semanticRole === "PASSWORD_CONFIRMATION")).toHaveLength(1);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: true, contract: { passwordConfirmationRequired: true } });
  });

  it("recognizes a content-only publishing form as a placement surface", async () => {
    const page = {
      url: () => "https://site.test/new-post",
      evaluate: async () => ({
        frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false,
        forms: [{ method: "post", action: "/new-post", controls: [
          control({ tag: "textarea", name: "body", label: "Post content", required: true }),
          control({ tag: "button", type: "submit", role: "button", name: "publish", label: "Publish" }),
        ] }],
      }),
    };

    const state = await extractWorkerStructuredPageState(page as never, command("/new-post"), "2026-08-17T10:00:00.000Z");

    expect(state.surfaces).toEqual([expect.objectContaining({ role: "PLACEMENT", active: true })]);
    expect(state.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool: "FILL", valueRef: "PLACEMENT_CONTENT" }),
      expect.objectContaining({ tool: "CLICK", derivedIntent: "PLACEMENT_WRITE" }),
    ]));
  });

  it("does not treat an unrelated textarea form as a placement surface", async () => {
    const page = {
      url: () => "https://site.test/contact",
      evaluate: async () => ({
        frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false,
        forms: [{ method: "post", action: "/contact", controls: [
          control({ tag: "textarea", name: "message", label: "Message", required: true }),
          control({ tag: "button", type: "submit", role: "button", name: "send", label: "Send" }),
        ] }],
      }),
    };

    const state = await extractWorkerStructuredPageState(page as never, command("/contact"), "2026-08-17T10:00:00.000Z");

    expect(state.surfaces).toEqual([expect.objectContaining({ role: "UNKNOWN", active: true })]);
    expect(state.actions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ derivedIntent: "PLACEMENT_WRITE" }),
    ]));
  });

  it("keeps signup ownership when a registration form also asks for a biography", async () => {
    const page = registrationPage([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "textarea", name: "bio", label: "Biography", required: false }),
      control({ tag: "button", type: "submit", role: "button", name: "create", label: "Create account" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.surfaces).toEqual([expect.objectContaining({ role: "REGISTRATION", active: true })]);
    expect(state.actions.filter((action) => action.derivedIntent === "PLACEMENT_WRITE")).toHaveLength(0);
  });

  it("classifies conventional /u/:identity routes as public profiles", async () => {
    const page = {
      url: () => "https://site.test/u/member",
      evaluate: async () => ({ frameworkHints: [], dialogs: [], forms: [], looseControls: [], links: [], captchaPresent: false }),
    };

    const state = await extractWorkerStructuredPageState(page as never, command("/u/member"), "2026-08-17T10:00:00.000Z");
    expect(state.page.kind).toBe("PUBLIC_PROFILE");
    expect(state.site.location.pathClass).toBe("PUBLIC_PROFILE");
  });

  it("distinguishes an owned email OTP surface from unsupported MFA and emits one typed submit", async () => {
    const page = {
      url: () => "https://site.test/verify-email",
      evaluate: async () => ({
        frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false,
        forms: [{ method: "post", action: "/verify-email", controls: [
          control({ type: "text", autocomplete: "one-time-code", name: "verification_code", label: "Email verification code", required: true }),
          control({ tag: "button", type: "submit", role: "button", name: "verify", label: "Verify email" }),
        ] }],
      }),
    };
    const state = await extractWorkerStructuredPageState(page as never, command(), "2026-08-17T10:00:00.000Z");
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "VERIFICATION", blockers: [], active: true })]);
    expect(state.controls).toEqual(expect.arrayContaining([expect.objectContaining({ semanticRole: "EMAIL_VERIFICATION_CODE" })]));
    expect(state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")).toHaveLength(1);
    expect(state.blockers).toEqual([]);
  });

  it("exposes a bounded account/menu activation but never a destructive loose button", async () => {
    const page = {
      url: () => "https://site.test/",
      evaluate: async () => ({
        frameworkHints: [], dialogs: [], forms: [], links: [], captchaPresent: false,
        looseControls: [
          control({ tag: "button", type: "button", role: "button", name: "account", label: "Account menu" }),
          control({ tag: "button", type: "button", role: "button", name: "delete", label: "Delete account" }),
        ],
      }),
    };
    const state = await extractWorkerStructuredPageState(page as never, command(), "2026-08-17T10:00:00.000Z");
    expect(state.actions).toEqual([expect.objectContaining({ tool: "CLICK", derivedIntent: "NON_MUTATING_CONTROL", semanticFamily: expect.stringMatching(/^ACTIVATE:/u) })]);
    expect(state.actions[0]!.controlId).toBe(state.controls[0]!.controlId);
  });

  it("treats a required consent checkbox as an executable registration action", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ type: "checkbox", name: "terms", label: "Accept terms", required: true, checked: false }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.actions).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "CHECK", semanticFamily: expect.stringMatching(/^CHECK:REQUIRED:sha256:/u) })]));
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: true, contract: { identifierRef: "USERNAME", mailboxRequired: false, checkActionIds: [expect.any(String)] } });
  });

  it("does not allocate a mailbox for an optional email when username is the account identifier", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: false }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: true, contract: { identifierRef: "USERNAME", mailboxRequired: false } });
  });

  it("trusts an explicit account-name label over contradictory email metadata", async () => {
    const page = registrationPage([
      control({ type: "email", autocomplete: "", name: "email_alias", label: "Blog Name", required: true }),
      control({ type: "email", autocomplete: "email", name: "email", label: "Your Email", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Sign up" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.controls.filter((item) => item.kind === "INPUT").map((item) => item.semanticRole)).toEqual(["USERNAME", "EMAIL", "PASSWORD"]);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({
      ready: true,
      contract: { identifierRef: "USERNAME", mailboxRequired: true },
    });
  });

  it("classifies a native email type mismatch without exporting the field value", async () => {
    const page = registrationPage([
      control({
        type: "email", name: "username", label: "Blog Name", required: true, hasValue: true,
        validity: { valueMissing: false, typeMismatch: true, patternMismatch: false, tooShort: false, tooLong: false, badInput: false, customError: false, valid: false },
      }),
      control({ type: "email", autocomplete: "email", name: "email", label: "Your Email", required: true, hasValue: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true, hasValue: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Sign up" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.controls[0]).toMatchObject({
      semanticRole: "USERNAME",
      validation: [{ code: "INVALID_FORMAT", blocking: true, evidenceRef: expect.any(String) }],
    });
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(0);
    expect(JSON.stringify(state)).not.toContain("member@");
  });

  it("records aria-invalid disagreement as nonblocking only when native validity explicitly passes", async () => {
    const nativeValid = { valueMissing: false, typeMismatch: false, patternMismatch: false, tooShort: false, tooLong: false, badInput: false, customError: false, valid: true };
    const page = registrationPage([
      control({ type: "text", name: "username", label: "Blog Name", required: true, hasValue: true, validity: nativeValid, aria: { invalid: "true" } }),
      control({ type: "email", name: "email", label: "Your Email", required: true, hasValue: true, validity: nativeValid, aria: { invalid: "true" } }),
      control({ type: "password", name: "password", label: "Password", required: true, hasValue: true, validity: nativeValid }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Sign up" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.controls.slice(0, 2).every((control) => control.validation.some((item) => item.code === "FORM_VALIDATION_UNASSIGNED" && item.blocking === false))).toBe(true);
    expect(state.surfaces[0]!.readiness).toEqual({ required: 3, satisfied: 3, blocking: 0, commitAvailable: true });
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(1);
  });

  it("does not expose a registration commit while a required filled field remains invalid", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Blog Name", required: true, hasValue: true, aria: { invalid: "true" } }),
      control({ type: "email", autocomplete: "email", name: "email", label: "Your Email", required: true, hasValue: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true, hasValue: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Sign up" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.surfaces).toEqual([expect.objectContaining({
      role: "REGISTRATION",
      readiness: { required: 3, satisfied: 3, blocking: 1, commitAvailable: false },
    })]);
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(0);
  });

  it("keeps the owned registration commit discoverable when empty required fields start aria-invalid", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Blog Name", required: true, aria: { invalid: "true" } }),
      control({ type: "email", autocomplete: "email", name: "email", label: "Your Email", required: true, aria: { invalid: "true" } }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Sign up" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");

    expect(state.surfaces).toEqual([expect.objectContaining({
      role: "REGISTRATION",
      readiness: { required: 3, satisfied: 0, blocking: 3, commitAvailable: false },
    })]);
    expect(state.actions.filter((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toHaveLength(1);
    expect(inspectCurrentRegistrationPrefillCapability(state)).toMatchObject({ ready: true });
  });

  it("allows resource prefill, but not submission, when CAPTCHA is the only registration blocker", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]);
    const clear = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    const evidenceRef = clear.evidence[0]!.ref;
    const { hashes: _hashes, ...clearBody } = clear;
    const blockedBody = {
      ...clearBody,
      surfaces: clear.surfaces.map((surface) => ({ ...surface, blockers: ["CAPTCHA" as const] })),
      blockers: [{ code: "CAPTCHA" as const, scope: "PAGE" as const, evidenceRefs: [evidenceRef] }],
    };
    const blocked = { ...blockedBody, hashes: computeStructuredPageStateHashes(blockedBody, clear.hashes.familyFingerprint) };

    expect(inspectCurrentRegistrationCapability(blocked)).toEqual({ ready: false, code: "REGISTRATION_SURFACE_NOT_UNIQUE" });
    expect(inspectCurrentRegistrationPrefillCapability(blocked)).toMatchObject({ ready: true });
  });

  it("keeps multiple required checkboxes semantically distinct for deterministic replay", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ type: "checkbox", name: "terms", label: "Accept terms", required: true, checked: false }),
      control({ type: "checkbox", name: "privacy", label: "Accept privacy policy", required: true, checked: false }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    const checks = state.actions.filter((action) => action.tool === "CHECK");

    expect(checks).toHaveLength(2);
    expect(new Set(checks.map((action) => action.semanticFamily)).size).toBe(2);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({
      ready: true,
      contract: { checkActionIds: [expect.any(String), expect.any(String)] },
    });
  });

  it("fails closed when a required registration control has no provisionable value", async () => {
    const page = registrationPage([
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "select", name: "favorite_color", label: "Favorite color", required: true }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]);

    const state = await extractWorkerStructuredPageState(page as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "UNSUPPORTED_CONTROL", scope: "CONTROL" })]));
    expect(inspectCurrentRegistrationCapability(state)).toEqual({ ready: false, code: "REGISTRATION_REQUIRED_CONTROL_UNSUPPORTED" });
  });
});

/**
 * The magic-link action identity and placeholder paths, pinned to the values the worker produced at base 6bc1b50
 * (recorded by running this block against the base implementation before the literals moved to @veriflow/shared).
 * The API recomputes the same identity from the artifact id, so any drift here would refuse every magic link.
 */
describe("mailbox magic-link identity (base 6bc1b50 values)", () => {
  // Synthetic fixture values only.
  const ARTIFACT_ID = "0123456789abcdef01234567";
  const LINK = "https://site.test/verify?token=fixture-token-alpha";
  const BASE = {
    evidenceDigest: "sha256:b1e44e6fbf207c55c1dfc348142646236dbf14cc885d9c0132e0e3b45949d800",
    evidenceRef: "ev:b1e44e6fbf207c55c1dfc348142646236dbf14cc885d9c0132e0e3b45949d800",
    actionId: "magic-link-885d9c0132e0e3b45949d800",
    boundExecutionStateHash: "sha256:508097fd9373bd15bc93da0c147ba1280f5abfa75b5b4ce1d894ad93bcfb0dd5",
    boundSemanticStateHash: "sha256:6be2c90da42c6cdabfe9236c7c7cb74b678ba5b865e51bd0a30cb890ff6246fc",
    redactedExecutionStateHash: "sha256:64ee6fe40ebc00e1be60d40516dc37ca52ac87c8a08c1276d5405345efd3ddac",
    redactedSemanticStateHash: "sha256:a7123783bb965433725c68bd4fc3b303e82767a484b7b2f6e9636eefa4509eb2",
  };

  async function pendingPage() {
    const page = {
      url: () => "https://site.test/verify-email",
      evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false, forms: [] }),
    };
    return extractWorkerStructuredPageState(page as never, command(), "2026-08-17T10:00:00.000Z");
  }

  it("binds a magic link to the same action, evidence and hashes as at base", async () => {
    const bound = bindWorkerMagicLinkVerificationAction(await pendingPage(), ARTIFACT_ID, LINK);
    const submits = bound.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
    expect(submits).toHaveLength(1);
    expect(submits[0]).toMatchObject({
      actionId: BASE.actionId,
      tool: "NAVIGATE",
      controlId: null,
      navigationRef: BASE.evidenceRef,
      navigation: { path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null,
      semanticFamily: "mailbox-magic-link-verification",
      evidenceRefs: [BASE.evidenceRef],
    });
    expect(bound.evidence).toContainEqual({ ref: BASE.evidenceRef, class: "HISTORICAL_HINT", digest: BASE.evidenceDigest });
    expect(bound.session.emailVerification).toBe("LINK_AVAILABLE");
    expect(bound.hashes.executionStateHash).toBe(BASE.boundExecutionStateHash);
    expect(bound.hashes.semanticStateHash).toBe(BASE.boundSemanticStateHash);
    expect(JSON.stringify(bound)).not.toContain("fixture-token-alpha");
  });

  it("binds the identity the API recomputes from the artifact id (@veriflow/shared)", async () => {
    const bound = bindWorkerMagicLinkVerificationAction(await pendingPage(), ARTIFACT_ID, LINK);
    const submit = bound.actions.find((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")!;
    const identity = mailboxMagicLinkVerificationIdentity(ARTIFACT_ID);
    expect(identity).toEqual({ evidenceDigest: BASE.evidenceDigest, evidenceRef: BASE.evidenceRef, actionId: BASE.actionId });
    expect({ actionId: submit.actionId, navigationRef: submit.navigationRef, evidenceRefs: submit.evidenceRefs }).toEqual({ actionId: identity.actionId, navigationRef: identity.evidenceRef, evidenceRefs: [identity.evidenceRef] });
  });

  it("redacts a token-bearing location to the same placeholder and hashes as at base", async () => {
    const redacted = redactWorkerMagicLinkLocation(bindWorkerMagicLinkVerificationAction(await pendingPage(), ARTIFACT_ID, LINK));
    expect(redacted.site.location).toMatchObject({ path: "/__veriflow_mailbox_verification_result__", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] });
    expect(redacted.actions.filter((action) => action.navigation).every((action) => action.navigation!.path === "/__veriflow_mailbox_verification_result__")).toBe(true);
    expect(redacted.hashes.executionStateHash).toBe(BASE.redactedExecutionStateHash);
    expect(redacted.hashes.semanticStateHash).toBe(BASE.redactedSemanticStateHash);
  });
});

function registrationPage(controls: ReturnType<typeof control>[]) {
  return {
    url: () => "https://site.test/register",
    evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false, forms: [{ method: "post", action: "/register", controls }] }),
  };
}

function control(overrides: Record<string, unknown>) {
  return { tag: "input", type: "", role: "", autocomplete: "", name: "", label: "", required: false, disabled: false, checked: null, readonly: false, hasValue: false, validity: null, aria: {}, ...overrides };
}
function command(path = "/verify-email") {
  return { schemaVersion: "browser-execution-command/v1" as const, executionRef: "execution-1", operation: "OBSERVE_SAME_ORIGIN" as const, siteId: "site-1", runId: "run-1", intentId: "intent-1", policyVersion: "policy-v1", requestedAt: "2026-08-17T10:00:00.000Z", deadlineAt: "2026-08-17T10:01:00.000Z", contextGeneration: 2, capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 }, target: { canonicalOrigin: "https://site.test", path } };
}

describe("worker StructuredPageState emailed confirmation-code wording", () => {
  function codePage(controls: ReturnType<typeof control>[], path = "/login/confirm") {
    return {
      url: () => `https://site.test${path}`,
      evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false, forms: [{ method: "post", action: path, controls }] }),
    };
  }
  const submit = () => control({ tag: "button", type: "submit", role: "button", name: "continue", label: "Continue" });

  it.each([
    { name: "code", label: "Confirmation code" },
    { name: "security_code", label: "Security code" },
    { name: "code", label: "Enter the code we sent to your email" },
    { name: "loginCode", label: "Login code" },
    { name: "code", label: "Sign-in code" },
    { name: "access_code", label: "Access code" },
    { name: "email_code", label: "Email code" },
    { name: "code", label: "Код подтверждения" },
    { name: "code", label: "Введите код из письма" },
    { name: "confirmation_code", label: "" },
  ])("classifies $label / $name as an owned email verification code, required and optional", async (wording) => {
    for (const required of [true, false]) {
      const state = await extractWorkerStructuredPageState(codePage([control({ type: "text", ...wording, required }), submit()]) as never, command("/login/confirm"), "2026-08-17T10:00:00.000Z");
      expect(state.controls.filter((item) => item.semanticRole === "EMAIL_VERIFICATION_CODE")).toHaveLength(1);
      expect(state.surfaces).toEqual([expect.objectContaining({ role: "VERIFICATION", blockers: [], active: true })]);
      expect(state.blockers.filter((blocker) => blocker.code === "UNSUPPORTED_CONTROL")).toEqual([]);
      expect(state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")).toHaveLength(1);
      expect(state.actions.filter((action) => action.tool === "FILL" && action.valueRef === "EMAIL_VERIFICATION_CODE")).toHaveLength(1);
    }
  });

  // Root2726: the ONE stored control of the actual stop (attempt d618ff80): accessibleName "Confirmation code", INPUT/textbox,
  // required, empty, FILL, old role UNKNOWN. Its type, name and autocomplete were not projected, so they stay empty here:
  // the label alone decides. One same-origin POST submit makes an unambiguous code page; a second submit in the same form
  // (for example a Resend button) owns no commit, so there is no EMAIL_VERIFICATION_SUBMIT and the page is ambiguous: the
  // runtime then stops typed (PAGE_AMBIGUOUS) before any mailbox read, and never picks a button by its label.
  it("Root2726 actual stored control: 'Confirmation code' alone (type/name/autocomplete unknown) is an owned code field; one submit is a code page, two submits are ambiguous", async () => {
    const actual = () => control({ label: "Confirmation code", required: true });
    const one = await extractWorkerStructuredPageState(codePage([actual(), submit()]) as never, command("/login/confirm"), "2026-08-17T10:00:00.000Z");
    expect(one.controls.find((item) => item.accessibleName === "Confirmation code")).toMatchObject({
      kind: "INPUT", ariaRole: "textbox", required: true, disabled: false, completion: "EMPTY", capabilities: ["FILL"], semanticRole: "EMAIL_VERIFICATION_CODE" });
    expect(one.blockers).toEqual([]);
    expect(recognizeLoginEmailCodePage(one)).toMatchObject({ kind: "CODE_PAGE", ambiguous: false });
    const two = await extractWorkerStructuredPageState(codePage([actual(), submit(), control({ tag: "button", type: "submit", role: "button", name: "resend", label: "Resend code" })]) as never,
      command("/login/confirm"), "2026-08-17T10:00:00.000Z");
    expect(two.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")).toEqual([]);
    expect(recognizeLoginEmailCodePage(two)).toMatchObject({ kind: "CODE_PAGE", ambiguous: true });
  });

  it("leaves a bare 'Code' label unknown", async () => {
    const state = await extractWorkerStructuredPageState(codePage([control({ type: "text", name: "code", label: "Code", required: true }), submit()]) as never, command("/login/confirm"), "2026-08-17T10:00:00.000Z");
    expect(state.controls[0]!.semanticRole).toBe("UNKNOWN");
  });

  it.each([
    { family: "promo", name: "promo_code", label: "Promo code" },
    { family: "coupon", name: "coupon", label: "Coupon code" },
    { family: "discount", name: "discount_code", label: "Discount code" },
    { family: "voucher", name: "voucher", label: "Voucher code" },
    { family: "gift", name: "gift_code", label: "Gift card code" },
    { family: "referral", name: "referral_code", label: "Referral code" },
    { family: "invite", name: "invite_code", label: "Invite access code" },
    { family: "zip", name: "zip", label: "ZIP code" },
    { family: "postal", name: "postal_code", label: "Postal code", autocomplete: "postal-code" },
    { family: "country", name: "country_code", label: "Country code" },
    { family: "area", name: "area_code", label: "Area code" },
    { family: "card", name: "card_security_code", label: "Card security code" },
    { family: "cvv", name: "cvv", label: "CVV security code" },
    { family: "cvc", name: "cvc", label: "CVC code", autocomplete: "cc-csc" },
    { family: "captcha", name: "captcha", label: "Enter the security code shown in the captcha" },
    { family: "sms", name: "sms_code", label: "SMS confirmation code" },
    { family: "phone", name: "phone_code", label: "Confirmation code sent to your phone" },
    { family: "tel", type: "tel", name: "code", label: "Confirmation code" },
    { family: "промо", name: "code", label: "Промокод подтверждения" },
    { family: "смс", name: "code", label: "Код подтверждения из СМС" },
  ])("keeps the $family code family out of email verification", async (exclusion) => {
    const { family: _family, ...overrides } = exclusion;
    const state = await extractWorkerStructuredPageState(codePage([control({ type: "text", ...overrides, required: false }), submit()], "/checkout") as never, command("/checkout"), "2026-08-17T10:00:00.000Z");
    expect(state.controls[0]!.semanticRole).not.toBe("EMAIL_VERIFICATION_CODE");
    expect(state.surfaces[0]!.role).not.toBe("VERIFICATION");
  });

  it("never turns an e-mail address or password box into a code box, whatever its label says about codes", async () => {
    const state = await extractWorkerStructuredPageState(codePage([
      control({ type: "email", name: "email", label: "Email (a code will be sent to this email)", required: true }),
      control({ type: "password", name: "password", label: "Password (a login code is emailed next)", required: true }),
      submit(),
    ], "/register") as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.controls.map((item) => item.semanticRole)).toEqual(["EMAIL", "PASSWORD", expect.any(String)]);
  });

  it("keeps the MFA blocker for a password login form that also asks for a confirmation code", async () => {
    const state = await extractWorkerStructuredPageState(codePage([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "current-password", name: "password", label: "Password", required: true }),
      control({ type: "text", name: "code", label: "Confirmation code", required: true }),
      submit(),
    ], "/login") as never, command("/login"), "2026-08-17T10:00:00.000Z");
    expect(state.controls.filter((item) => item.semanticRole === "EMAIL_VERIFICATION_CODE")).toHaveLength(1);
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "LOGIN", blockers: ["MFA"] })]);
    expect(state.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "MFA", scope: "SURFACE" })]));
  });
});

// Q4 (integrator decision, owner-delegated; safety and parity lens pins): on a REGISTRATION surface whose commit is a
// native form, only a native submitter gets REGISTRATION_SUBMIT; every other surface keeps main's action set, and a
// form whose only submitter is <input type=image> stays not ready, exactly as on main (it was never a BUTTON control).
describe("Q4: native-submitter narrowing applies to native-form registration surfaces only", () => {
  const formPage = (path: string, controls: ReturnType<typeof control>[]) => ({
    url: () => `https://site.test${path}`,
    evaluate: async () => ({ frameworkHints: [], dialogs: [], looseControls: [], links: [], captchaPresent: false, forms: [{ method: "post", action: path, controls }] }),
  });
  const commitsOf = (state: Awaited<ReturnType<typeof extractWorkerStructuredPageState>>, intent: string) => state.actions
    .filter((action) => action.derivedIntent === intent)
    .map((action) => state.controls.find((item) => item.controlId === action.controlId)!.accessibleName);
  const toggle = () => control({ tag: "button", type: "button", role: "button", name: "", label: "Show password" });

  it("offers REGISTRATION_SUBMIT only on the one native submit beside type=button and role=button controls", async () => {
    const state = await extractWorkerStructuredPageState(registrationPage([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      toggle(),
      control({ tag: "div", type: "", role: "button", name: "", label: "Help" }),
      control({ tag: "button", type: "submit", role: "button", name: "register", label: "Register" }),
    ]) as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "REGISTRATION", commit: expect.objectContaining({ kind: "NATIVE_FORM" }) })]);
    expect(commitsOf(state, "REGISTRATION_SUBMIT")).toEqual(["Register"]);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: true });
  });

  it("offers no REGISTRATION_SUBMIT when the native form's only button-like controls are a type=reset button and a role=button element", async () => {
    const state = await extractWorkerStructuredPageState(registrationPage([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "button", type: "reset", role: "button", name: "", label: "Clear" }),
      control({ tag: "div", type: "", role: "button", name: "", label: "Register" }),
    ]) as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "REGISTRATION", commit: expect.objectContaining({ kind: "NATIVE_FORM" }) })]);
    expect(commitsOf(state, "REGISTRATION_SUBMIT")).toEqual([]);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: false });
  });

  it("keeps main's action set on a LOGIN surface with a password toggle beside its submit", async () => {
    const state = await extractWorkerStructuredPageState(formPage("/login", [
      control({ type: "text", autocomplete: "username", name: "username", label: "Username", required: true }),
      control({ type: "password", autocomplete: "current-password", name: "password", label: "Password", required: true }),
      toggle(),
      control({ tag: "button", type: "submit", role: "button", name: "login", label: "Log in" }),
    ]) as never, command("/login"), "2026-08-17T10:00:00.000Z");
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "LOGIN", commit: expect.objectContaining({ kind: "NATIVE_FORM" }) })]);
    expect(commitsOf(state, "LOGIN_SUBMIT")).toEqual(["Show password", "Log in"]);
  });

  it("keeps main's action set on a PLACEMENT surface with an extra type=button beside its submit", async () => {
    const state = await extractWorkerStructuredPageState(formPage("/new-post", [
      control({ tag: "textarea", name: "body", label: "Post content", required: true }),
      control({ tag: "button", type: "button", role: "button", name: "preview", label: "Preview" }),
      control({ tag: "button", type: "submit", role: "button", name: "publish", label: "Publish" }),
    ]) as never, command("/new-post"), "2026-08-17T10:00:00.000Z");
    expect(state.surfaces).toEqual([expect.objectContaining({ role: "PLACEMENT", commit: expect.objectContaining({ kind: "NATIVE_FORM" }) })]);
    expect(commitsOf(state, "PLACEMENT_WRITE")).toEqual(["Preview", "Publish"]);
  });

  it("leaves a native-form registration whose only submitter is <input type=image> not ready, as on main", async () => {
    const state = await extractWorkerStructuredPageState(registrationPage([
      control({ type: "email", autocomplete: "email", name: "email", label: "Email", required: true }),
      control({ type: "password", autocomplete: "new-password", name: "password", label: "Password", required: true }),
      control({ tag: "input", type: "image", role: "", name: "go", label: "Register" }),
    ]) as never, command("/register"), "2026-08-17T10:00:00.000Z");
    expect(state.controls.filter((item) => item.kind === "BUTTON")).toEqual([]);
    expect(commitsOf(state, "REGISTRATION_SUBMIT")).toEqual([]);
    expect(inspectCurrentRegistrationCapability(state)).toMatchObject({ ready: false });
  });
});
