import { describe, expect, it } from "vitest";
import {
  computeStructuredPageStateHashes,
  inspectCurrentRegistrationCapability,
  inspectCurrentRegistrationPrefillCapability,
  labelOperatedCheck,
  registrationSubmitPending,
  toSafeAccessibleName,
  type EvidenceRef,
  type StructuredPageState,
} from "./index.js";

const HASH = `sha256:${"b".repeat(64)}` as const;
const EV_REF: EvidenceRef = `ev:${"1".repeat(64)}`;

function canonicalState(input: {
  surfaces: StructuredPageState["surfaces"];
  controls: StructuredPageState["controls"];
  actions: StructuredPageState["actions"];
}): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "obs-reg-cap-1",
    capturedAt: "2026-09-28T10:00:00.000Z",
    site: {
      siteId: "site-1",
      canonicalHost: "fixture.example",
      location: { scheme: "https", origin: "https://fixture.example", path: "/register", pathClass: "REGISTER", queryKeys: [] },
    },
    stage: "OBSERVING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: input.surfaces,
    controls: input.controls,
    actions: input.actions,
    blockers: [],
    progress: {
      businessCheckpoint: "OBSERVING",
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: false,
      registrationSubmitOutcome: "NOT_ATTEMPTED",
      placementPersistence: "NOT_STARTED",
    },
    evidence: [{ ref: EV_REF, class: "DOM", digest: HASH }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function pendingRegistrationState(opts?: { secondButton?: boolean; forgedDisabledSubmit?: boolean; loginRole?: boolean; labelCheck?: boolean }) {
  const surfaceId = "surface-reg-1";
  const surfaces: StructuredPageState["surfaces"] = [{
    surfaceId,
    role: opts?.loginRole ? "LOGIN" : "REGISTRATION",
    active: true,
    method: "POST",
    actionPath: "/register",
    formFingerprint: HASH,
    readiness: { required: 2, satisfied: 0, blocking: 2, commitAvailable: false },
    commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EV_REF] },
    blockers: [],
  }];
  const controls: StructuredPageState["controls"] = [
    {
      controlId: "ctrl-email",
      surfaceId,
      kind: "INPUT",
      ariaRole: "textbox",
      accessibleName: toSafeAccessibleName("Email"),
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "EMAIL",
      labelHash: HASH,
      required: true,
      disabled: false,
      completion: "EMPTY",
      capabilities: ["FILL"],
      validation: [],
    },
    {
      controlId: "ctrl-password",
      surfaceId,
      kind: "INPUT",
      ariaRole: "textbox",
      accessibleName: toSafeAccessibleName("Password"),
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "PASSWORD",
      labelHash: HASH,
      required: true,
      disabled: false,
      completion: "EMPTY",
      capabilities: ["FILL"],
      validation: [],
    },
    ...(opts?.labelCheck ? [{
      controlId: "ctrl-terms",
      surfaceId,
      kind: "CHECKBOX" as const,
      ariaRole: "checkbox" as const,
      accessibleName: toSafeAccessibleName("I agree to the terms"),
      ariaState: { checked: false, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "UNKNOWN" as const,
      labelHash: HASH,
      required: false,
      disabled: false,
      completion: "UNCHECKED" as const,
      capabilities: ["CHECK_VIA_LABEL" as const],
      validation: [],
    }] : []),
    {
      controlId: "ctrl-submit",
      surfaceId,
      kind: "BUTTON",
      ariaRole: "button",
      accessibleName: toSafeAccessibleName("Sign up"),
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "UNKNOWN",
      labelHash: HASH,
      required: false,
      disabled: true,
      completion: "UNKNOWN",
      capabilities: [],
      validation: [],
    },
    ...(opts?.secondButton ? [{
      controlId: "ctrl-cancel",
      surfaceId,
      kind: "BUTTON" as const,
      ariaRole: "button" as const,
      accessibleName: null,
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "UNKNOWN" as const,
      labelHash: HASH,
      required: false,
      disabled: false,
      completion: "UNKNOWN" as const,
      capabilities: ["CLICK" as const],
      validation: [],
    }] : []),
  ];
  const actions: StructuredPageState["actions"] = [
    {
      actionId: "act-email",
      tool: "FILL",
      derivedIntent: "NON_MUTATING_CONTROL",
      semanticFamily: "FILL:EMAIL",
      controlId: "ctrl-email",
      navigationRef: null,
      navigation: null,
      valueRef: "EMAIL",
      evidenceRefs: [],
    },
    {
      actionId: "act-password",
      tool: "FILL",
      derivedIntent: "NON_MUTATING_CONTROL",
      semanticFamily: "FILL:PASSWORD",
      controlId: "ctrl-password",
      navigationRef: null,
      navigation: null,
      valueRef: "PASSWORD",
      evidenceRefs: [],
    },
    ...(opts?.labelCheck ? [{
      actionId: "act-terms",
      tool: "CHECK" as const,
      derivedIntent: "NON_MUTATING_CONTROL" as const,
      semanticFamily: `CHECK_VIA_LABEL:OPT:${HASH}`,
      controlId: "ctrl-terms",
      navigationRef: null,
      navigation: null,
      valueRef: null,
      evidenceRefs: [],
    }] : []),
    ...(opts?.forgedDisabledSubmit ? [{
      actionId: "act-forged-submit",
      tool: "CLICK" as const,
      derivedIntent: "REGISTRATION_SUBMIT" as const,
      semanticFamily: "SUBMIT:REGISTRATION",
      controlId: "ctrl-submit",
      navigationRef: null,
      navigation: null,
      valueRef: null,
      evidenceRefs: [EV_REF],
    }] : []),
  ];
  return canonicalState({ surfaces, controls, actions });
}

describe("registration capability (pending submit and labelOperatedCheck)", () => {
  it("accepts a single named disabled native submit only in prefill mode as PENDING_SUBMIT", () => {
    const state = pendingRegistrationState();
    expect(inspectCurrentRegistrationCapability(state)).toEqual({ ready: false, code: "REGISTRATION_SUBMIT_NOT_UNIQUE" });
    expect(registrationSubmitPending(state)).toBe(true);
    expect(inspectCurrentRegistrationPrefillCapability(state)).toEqual({
      ready: true,
      contract: {
        surfaceId: "surface-reg-1",
        submitActionId: null,
        pendingControlId: "ctrl-submit",
        credentialMode: "FORM_CREDENTIALS",
        identifierRef: "EMAIL",
        mailboxRequired: true,
        passwordConfirmationRequired: false,
        fillActionIds: ["act-email", "act-password"],
        checkActionIds: [],
        selectActionIds: [],
        commitMode: "PENDING_SUBMIT",
      },
    });
  });

  it("refuses pending submit when another button is on the surface or when surface role is LOGIN", () => {
    expect(registrationSubmitPending(pendingRegistrationState({ secondButton: true }))).toBe(false);
    expect(inspectCurrentRegistrationPrefillCapability(pendingRegistrationState({ secondButton: true }))).toEqual({
      ready: false,
      code: "REGISTRATION_SUBMIT_NOT_UNIQUE",
    });
    expect(registrationSubmitPending(pendingRegistrationState({ loginRole: true }))).toBe(false);
  });

  it("ignores a forged REGISTRATION_SUBMIT action pointing to a disabled button in strict mode", () => {
    const forged = pendingRegistrationState({ forgedDisabledSubmit: true });
    expect(inspectCurrentRegistrationCapability(forged)).toEqual({ ready: false, code: "REGISTRATION_SUBMIT_NOT_UNIQUE" });
  });

  it("identifies CHECK actions on CHECK_VIA_LABEL controls via labelOperatedCheck", () => {
    const state = pendingRegistrationState({ labelCheck: true });
    const check = state.actions.find((action) => action.actionId === "act-terms")!;
    const fill = state.actions.find((action) => action.actionId === "act-email")!;
    expect(labelOperatedCheck(state, check)).toBe(true);
    expect(labelOperatedCheck(state, fill)).toBe(false);
  });
});
