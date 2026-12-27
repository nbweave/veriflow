import {
  inspectCurrentRegistrationCapability,
  type StructuredPageState,
} from "@veriflow/shared";
import { describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";

/**
 * Expected corrected contract for requiredInvalid predicate in browser-structured-page-state:
 *
 * A required control suppresses submit only if:
 * 1. It is disabled or lacks the capability to be fulfilled (e.g. checkbox disabled or lacking "CHECK").
 * 2. It has unreconciled aria-invalid="true".
 * 3. It has blocking validation errors that are NOT simply the expected unfulfilled state:
 *    - For unfulfilled controls (completion "EMPTY" or "UNCHECKED"), valueMissing (code "REQUIRED")
 *      is expected and does NOT suppress submission because the user/agent can still fill/check it.
 *    - Any other blocking validation (such as "INPUT_INVALID" from customError, or "INVALID_FORMAT")
 *      indicates an actual invalid value and DOES suppress submission.
 *    - For fulfilled controls (completion "SATISFIED" or "CHECKED"), any blocking validation suppresses submission.
 */
export function evaluateCorrectedRequiredInvalidPredicate(
  controls: StructuredPageState["controls"],
  surfaceId: string,
): boolean {
  return controls.some((candidate) => {
    if (candidate.surfaceId !== surfaceId || !candidate.required) {
      return false;
    }
    if (candidate.disabled) {
      return true;
    }
    if (
      candidate.kind === "CHECKBOX" &&
      !candidate.capabilities.includes("CHECK") &&
      candidate.completion !== "CHECKED"
    ) {
      return true;
    }
    const unreconciledAriaInvalid =
      candidate.ariaState.invalid === true &&
      !candidate.validation.some(
        (item) => item.code === "FORM_VALIDATION_UNASSIGNED" && item.blocking === false,
      );
    if (unreconciledAriaInvalid) {
      return true;
    }
    const isUnfulfilled =
      candidate.completion === "EMPTY" || candidate.completion === "UNCHECKED";
    if (isUnfulfilled) {
      return candidate.validation.some(
        (item) => item.blocking && item.code !== "REQUIRED",
      );
    }
    return candidate.validation.some((item) => item.blocking);
  });
}

/**
 * Replicates the satisfied() predicate from packages/shared/src/registration-capability.ts:103:
 * ["PRESENT", "SATISFIED", "CHECKED"].includes(control.completion)
 */
export function isSatisfiedControl(
  control: StructuredPageState["controls"][number],
): boolean {
  return ["PRESENT", "SATISFIED", "CHECKED"].includes(control.completion);
}

function nativeValidity(
  overrides: Partial<{
    valueMissing: boolean;
    typeMismatch: boolean;
    patternMismatch: boolean;
    tooShort: boolean;
    tooLong: boolean;
    badInput: boolean;
    customError: boolean;
    valid: boolean;
  }> = {},
) {
  const base = {
    valueMissing: false,
    typeMismatch: false,
    patternMismatch: false,
    tooShort: false,
    tooLong: false,
    badInput: false,
    customError: false,
    valid: true,
  };
  const merged = { ...base, ...overrides };
  if (overrides.valid === undefined) {
    merged.valid =
      !merged.valueMissing &&
      !merged.typeMismatch &&
      !merged.patternMismatch &&
      !merged.tooShort &&
      !merged.tooLong &&
      !merged.badInput &&
      !merged.customError;
  }
  return merged;
}

function control(overrides: Record<string, unknown>) {
  return {
    tag: "input",
    type: "",
    role: "",
    autocomplete: "",
    name: "",
    label: "",
    required: false,
    disabled: false,
    checked: null,
    readonly: false,
    hasValue: false,
    validity: null,
    aria: {},
    ...overrides,
  };
}

function registrationPage(controls: ReturnType<typeof control>[]) {
  return {
    url: () => "https://site.test/register",
    evaluate: async () => ({
      frameworkHints: [],
      dialogs: [],
      looseControls: [],
      links: [],
      captchaPresent: false,
      forms: [{ method: "post", action: "/register", controls }],
    }),
  };
}

function command(path = "/register") {
  return {
    schemaVersion: "browser-execution-command/v1" as const,
    executionRef: "execution-1",
    operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1",
    runId: "run-1",
    intentId: "intent-1",
    policyVersion: "policy-v1",
    requestedAt: "2026-08-17T10:00:00.000Z",
    deadlineAt: "2026-08-17T10:01:00.000Z",
    contextGeneration: 2,
    capability: {
      scope: "BROWSER_READONLY" as const,
      conveyorAttemptId: "attempt-1",
      leaseOwner: "owner-1",
      leaseGeneration: 1,
    },
    target: { canonicalOrigin: "https://site.test", path },
  };
}

describe("browser-structured-page-state mandatory-checkbox regression & contract verification", () => {
  describe("Case 1: Untouched required checkbox", () => {
    it("generates actionable CHECK action AND does NOT suppress <button type=\"submit\">", async () => {
      // In a real browser DOM, an untouched required checkbox has validity.valueMissing = true, validity.valid = false
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      // Find the checkbox control
      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();

      // 1. Completion is "UNCHECKED"
      expect(checkboxControl!.completion).toBe("UNCHECKED");

      // 2. Native validation produces blocking REQUIRED
      expect(checkboxControl!.validation).toEqual([
        expect.objectContaining({
          code: "REQUIRED",
          blocking: true,
        }),
      ]);

      // 3. Actionable CHECK action is present
      const checkActions = state.actions.filter((action) => action.tool === "CHECK");
      expect(checkActions).toHaveLength(1);
      expect(checkActions[0]!.controlId).toBe(checkboxControl!.controlId);

      // 4. Submit button is included with derivedIntent: "REGISTRATION_SUBMIT"
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(1);

      // 5. Predicate confirms requiredInvalid is false
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(false);

      // 6. inspectCurrentRegistrationCapability returns ready: true with checkActionIds and submitActionId
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: {
          checkActionIds: [expect.any(String)],
          submitActionId: expect.any(String),
        },
      });

      if (capability.ready) {
        expect(capability.contract.checkActionIds).toContain(checkActions[0]!.actionId);
        expect(capability.contract.submitActionId).toBe(submitActions[0]!.actionId);
      }
    });
  });

  describe("Case 2: Checked required checkbox", () => {
    it("includes submit button and reports checkActionIds as empty", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: true,
          validity: nativeValidity({ valueMissing: false, valid: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();

      // 1. Completion is "CHECKED"
      expect(checkboxControl!.completion).toBe("CHECKED");

      // 2. Native validation has no blocking errors
      expect(checkboxControl!.validation).toEqual([]);

      // 3. Predicate confirms requiredInvalid is false
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(false);

      // 4. Submit button is INCLUDED in actions as "REGISTRATION_SUBMIT"
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(1);

      // 5. inspectCurrentRegistrationCapability returns ready: true and checkActionIds is empty
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: {
          submitActionId: submitActions[0]!.actionId,
          checkActionIds: [],
        },
      });
    });
  });

  describe("Case 3: Invalid non-empty text input", () => {
    it("suppresses submit button when completion is 'SATISFIED' with blocking error (malformed email)", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: true,
          validity: nativeValidity({ valid: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: true,
          validity: nativeValidity({ valid: true }),
        }),
        control({
          type: "email",
          autocomplete: "email",
          name: "email",
          label: "Email",
          required: true,
          hasValue: true,
          // Malformed email typed in: typeMismatch: true, valid: false
          validity: nativeValidity({ typeMismatch: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const emailControl = state.controls.find(
        (c) => c.kind === "INPUT" && c.semanticRole === "EMAIL",
      );
      expect(emailControl).toBeDefined();

      // 1. Completion is "SATISFIED"
      expect(emailControl!.completion).toBe("SATISFIED");

      // 2. Native validation reports blocking INVALID_FORMAT
      expect(emailControl!.validation).toEqual([
        expect.objectContaining({
          code: "INVALID_FORMAT",
          blocking: true,
        }),
      ]);

      // 3. Predicate confirms requiredInvalid is true
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(true);

      // 4. Submit button IS suppressed from actions
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      // 5. inspectCurrentRegistrationCapability returns ready: false
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });
  });

  describe("Case 4: Empty required text input", () => {
    it("does NOT suppress submit button when completion is 'EMPTY' (valueMissing: true)", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const usernameControl = state.controls.find(
        (c) => c.kind === "INPUT" && c.semanticRole === "USERNAME",
      );
      expect(usernameControl).toBeDefined();

      // 1. Completion is "EMPTY"
      expect(usernameControl!.completion).toBe("EMPTY");

      // 2. Native validation reports blocking REQUIRED
      expect(usernameControl!.validation).toEqual([
        expect.objectContaining({
          code: "REQUIRED",
          blocking: true,
        }),
      ]);

      // 3. Predicate confirms requiredInvalid is false for empty required input
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(false);

      // 4. Submit button is NOT suppressed
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(1);

      // 5. inspectCurrentRegistrationCapability returns ready: true with fillActionIds populated
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: {
          submitActionId: submitActions[0]!.actionId,
          fillActionIds: expect.arrayContaining([expect.any(String)]),
        },
      });
      if (capability.ready) {
        expect(capability.contract.fillActionIds.length).toBeGreaterThanOrEqual(2);
      }
    });
  });

  describe("Case 5: Disabled required checkbox", () => {
    it("suppresses submit button when required checkbox has disabled: true", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          disabled: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();
      expect(checkboxControl!.disabled).toBe(true);
      expect(checkboxControl!.capabilities).not.toContain("CHECK");

      // Predicate confirms requiredInvalid is true because mandatory checkbox cannot be fulfilled
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(true);

      // Submit button MUST be suppressed from actions
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      // Capability inspection returns ready: false
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });

    it("evaluates requiredInvalid as true when required checkbox capabilities does not include 'CHECK'", () => {
      const mockControls = [
        {
          controlId: "ctrl-terms",
          surfaceId: "surface-1",
          kind: "CHECKBOX",
          semanticRole: "UNKNOWN",
          accessibleName: "Accept terms",
          labelHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          disabled: false,
          required: true,
          completion: "UNCHECKED",
          capabilities: [], // lacks "CHECK" capability
          validation: [{ code: "REQUIRED", blocking: true, evidenceRef: "ev:test" }],
          ariaRole: "checkbox",
          ariaState: { checked: false, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
        },
      ] as unknown as StructuredPageState["controls"];

      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(mockControls, "surface-1");
      expect(requiredInvalid).toBe(true);
    });
  });

  describe("Case 6: Hidden / omitted submit button", () => {
    it("excludes submit button from actions when button has disabled = true", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
          disabled: true,
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      // Button is excluded from actions because control.disabled is true
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      // The form's native commit is now recorded while its one submit is disabled (a pending submit), so the strict
      // capability refuses on the missing submit action rather than on the commit. It is still not ready: no submit.
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
      expect(capability).toEqual({
        ready: false,
        code: "REGISTRATION_SUBMIT_NOT_UNIQUE",
      });
    });

    it("excludes submit action and returns capability ready: false when submit button is omitted", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });
  });

  describe("Case 7: Required checkbox with unreconciled invalid state", () => {
    it("suppresses submit button when required checkbox has validity.customError = true", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          // Custom error set on checkbox
          validity: nativeValidity({ customError: true, valid: false }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();
      expect(checkboxControl!.validation).toEqual([
        expect.objectContaining({
          code: "FORM_VALIDATION_UNASSIGNED",
          blocking: true,
        }),
      ]);

      // Predicate confirms requiredInvalid is true because of custom error
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(true);

      // Submit button MUST be suppressed
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      // Capability inspection returns ready: false
      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });

    it("suppresses submit button when required checkbox has unreconciled aria-invalid = 'true'", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          aria: { invalid: "true" },
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();
      expect(checkboxControl!.ariaState.invalid).toBe(true);

      // Predicate confirms requiredInvalid is true
      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(true);

      // Submit button MUST be suppressed
      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });
  });

  describe("Case 8: Multiple controls with required checkbox", () => {
    it("populates all required fill and check actions in capability contract when submit button is present", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password_confirmation",
          label: "Confirm Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const requiredInvalid = evaluateCorrectedRequiredInvalidPredicate(
        state.controls,
        surface!.surfaceId,
      );
      expect(requiredInvalid).toBe(false);

      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(1);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: {
          submitActionId: submitActions[0]!.actionId,
          passwordConfirmationRequired: true,
          fillActionIds: expect.arrayContaining([
            expect.any(String),
            expect.any(String),
            expect.any(String),
          ]),
          checkActionIds: [expect.any(String)],
        },
      });

      if (capability.ready) {
        expect(capability.contract.fillActionIds).toHaveLength(3);
        expect(capability.contract.checkActionIds).toHaveLength(1);
      }
    });

    it("returns capability ready: false when submit button is missing from multi-control form", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password_confirmation",
          label: "Confirm Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(0);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability.ready).toBe(false);
    });
  });

  describe("Case 9: Negative guards", () => {
    it("verifies execution does not treat an unchecked required box as already satisfied", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      expect(surface).toBeDefined();

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();

      // Negative guard 1: completion is not CHECKED, SATISFIED, or PRESENT
      expect(checkboxControl!.completion).toBe("UNCHECKED");
      expect(isSatisfiedControl(checkboxControl!)).toBe(false);

      // Negative guard 2: surface readiness satisfied count does NOT include unchecked checkbox
      // 3 required controls (username, password, terms), 0 satisfied
      expect(surface!.readiness.required).toBe(3);
      expect(surface!.readiness.satisfied).toBe(0);
      expect(surface!.readiness.commitAvailable).toBe(false);
    });

    it("verifies contract requires CHECK action before submission", async () => {
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms and conditions",
          required: true,
          checked: false,
          validity: nativeValidity({ valueMissing: true }),
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms and conditions",
      );
      expect(checkboxControl).toBeDefined();

      const checkActions = state.actions.filter(
        (a) => a.tool === "CHECK" && a.controlId === checkboxControl!.controlId,
      );
      expect(checkActions).toHaveLength(1);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: {
          checkActionIds: [checkActions[0]!.actionId],
          submitActionId: expect.any(String),
        },
      });

      if (capability.ready) {
        // Contract explicitly mandates checking this control
        expect(capability.contract.checkActionIds).toEqual([checkActions[0]!.actionId]);
      }
    });
  });

  describe("Case 10: Regression diagnostic - mock omission documentation", () => {
    it("shows that mocking validity: null bypassed native validation and erroneously passed", async () => {
      // Historical reproduction showing why earlier tests missed the defect:
      // When validity was null, nativeValidation() returned [] instead of [{ code: "REQUIRED" }],
      // masking the defect in tests that omitted realistic DOM validity objects.
      const page = registrationPage([
        control({
          type: "text",
          autocomplete: "username",
          name: "username",
          label: "Username",
          required: true,
          hasValue: false,
          validity: null, // <-- Mock omission!
        }),
        control({
          type: "password",
          autocomplete: "new-password",
          name: "password",
          label: "Password",
          required: true,
          hasValue: false,
          validity: null, // <-- Mock omission!
        }),
        control({
          type: "checkbox",
          name: "terms",
          label: "Accept terms",
          required: true,
          checked: false,
          validity: null, // <-- Mock omission!
        }),
        control({
          tag: "button",
          type: "submit",
          role: "button",
          name: "register",
          label: "Register",
        }),
      ]);

      const state = await extractWorkerStructuredPageState(
        page as never,
        command("/register"),
        "2026-08-17T10:00:00.000Z",
      );

      const surface = state.surfaces.find((s) => s.role === "REGISTRATION");
      const checkboxControl = state.controls.find(
        (c) => c.kind === "CHECKBOX" && c.accessibleName === "Accept terms",
      );

      expect(checkboxControl!.completion).toBe("UNCHECKED");
      expect(checkboxControl!.validation).toEqual([]);

      const submitActions = state.actions.filter(
        (action) => action.derivedIntent === "REGISTRATION_SUBMIT",
      );
      expect(submitActions).toHaveLength(1);

      const capability = inspectCurrentRegistrationCapability(state);
      expect(capability).toMatchObject({
        ready: true,
        contract: expect.objectContaining({
          checkActionIds: [expect.any(String)],
        }),
      });
    });
  });

  describe("Corrected requiredInvalid unit predicate contract", () => {
    it("correctly evaluates all control combinations under the corrected contract", () => {
      const surfaceId = "surface-test";

      // 1. Untouched required checkbox with valueMissing
      const untouchedCheckbox = {
        controlId: "cb-1",
        surfaceId,
        kind: "CHECKBOX",
        semanticRole: "UNKNOWN",
        accessibleName: "Terms",
        labelHash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
        disabled: false,
        required: true,
        completion: "UNCHECKED",
        capabilities: ["CHECK"],
        validation: [{ code: "REQUIRED", blocking: true, evidenceRef: "ev:1" }],
        ariaRole: "checkbox",
        ariaState: { checked: false, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      } as unknown as StructuredPageState["controls"][number];
      expect(evaluateCorrectedRequiredInvalidPredicate([untouchedCheckbox], surfaceId)).toBe(false);

      // 2. Checked required checkbox
      const checkedCheckbox: StructuredPageState["controls"][number] = {
        ...untouchedCheckbox,
        controlId: "cb-2",
        completion: "CHECKED",
        validation: [],
      };
      expect(evaluateCorrectedRequiredInvalidPredicate([checkedCheckbox], surfaceId)).toBe(false);

      // 3. Empty required text input with valueMissing
      const emptyInput = {
        controlId: "in-1",
        surfaceId,
        kind: "INPUT",
        semanticRole: "USERNAME",
        accessibleName: "Username",
        labelHash: "sha256:0000000000000000000000000000000000000000000000000000000000000002",
        disabled: false,
        required: true,
        completion: "EMPTY",
        capabilities: ["FILL"],
        validation: [{ code: "REQUIRED", blocking: true, evidenceRef: "ev:2" }],
        ariaRole: "textbox",
        ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      } as unknown as StructuredPageState["controls"][number];
      expect(evaluateCorrectedRequiredInvalidPredicate([emptyInput], surfaceId)).toBe(false);

      // 4. Non-empty text input with invalid format (typeMismatch)
      const invalidFormatInput: StructuredPageState["controls"][number] = {
        ...emptyInput,
        controlId: "in-2",
        completion: "SATISFIED",
        validation: [{ code: "INVALID_FORMAT", blocking: true, evidenceRef: "ev:3" }],
      };
      expect(evaluateCorrectedRequiredInvalidPredicate([invalidFormatInput], surfaceId)).toBe(true);

      // 5. Disabled required checkbox
      const disabledCheckbox: StructuredPageState["controls"][number] = {
        ...untouchedCheckbox,
        controlId: "cb-3",
        disabled: true,
        capabilities: [],
      };
      expect(evaluateCorrectedRequiredInvalidPredicate([disabledCheckbox], surfaceId)).toBe(true);

      // 6. Required checkbox with customError
      const customErrorCheckbox: StructuredPageState["controls"][number] = {
        ...untouchedCheckbox,
        controlId: "cb-4",
        validation: [
          { code: "REQUIRED", blocking: true, evidenceRef: "ev:4" },
          { code: "FORM_VALIDATION_UNASSIGNED", blocking: true, evidenceRef: "ev:5" },
        ],
      };
      expect(evaluateCorrectedRequiredInvalidPredicate([customErrorCheckbox], surfaceId)).toBe(true);

      // 7. Required checkbox with unreconciled aria-invalid
      const ariaInvalidCheckbox: StructuredPageState["controls"][number] = {
        ...untouchedCheckbox,
        controlId: "cb-5",
        ariaState: { ...untouchedCheckbox.ariaState, invalid: true },
      };
      expect(evaluateCorrectedRequiredInvalidPredicate([ariaInvalidCheckbox], surfaceId)).toBe(true);
    });
  });
});
