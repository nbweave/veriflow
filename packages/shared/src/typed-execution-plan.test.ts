import { describe, expect, it } from "vitest";
import {
  computeStructuredPageStateHashes,
  DeterministicExecutor,
  toSafeAccessibleName,
  validateTypedExecutionPlan,
  type EvidenceRef,
  type StructuredPageState,
  type TypedExecutionPlan,
} from "./index.js";

const HASH = `sha256:${"c".repeat(64)}` as const;
const EV_REF: EvidenceRef = `ev:${"2".repeat(64)}`;

function stateWithCheckbox(
  capability: "CHECK" | "CHECK_VIA_LABEL",
  opts?: { emailFilled?: boolean; termsChecked?: boolean; termsDisabled?: boolean },
): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "obs-plan-1",
    capturedAt: "2026-09-28T10:00:00.000Z",
    site: {
      siteId: "site-1",
      canonicalHost: "fixture.example",
      location: { scheme: "https", origin: "https://fixture.example", path: "/register", pathClass: "REGISTER", queryKeys: [] },
    },
    stage: "REGISTERING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "PENDING" },
    surfaces: [{
      surfaceId: "surface-1",
      role: "REGISTRATION",
      active: true,
      method: "POST",
      actionPath: "/register",
      formFingerprint: HASH,
      readiness: { required: 1, satisfied: opts?.emailFilled ? 1 : 0, blocking: opts?.emailFilled ? 0 : 1, commitAvailable: false },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EV_REF] },
      blockers: [],
    }],
    controls: [
      {
        controlId: "ctrl-email",
        surfaceId: "surface-1",
        kind: "INPUT",
        ariaRole: "textbox",
        accessibleName: toSafeAccessibleName("Email"),
        ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
        semanticRole: "EMAIL",
        labelHash: HASH,
        required: true,
        disabled: false,
        completion: opts?.emailFilled ? "SATISFIED" : "EMPTY",
        capabilities: ["FILL"],
        validation: [],
      },
      {
        controlId: "ctrl-terms",
        surfaceId: "surface-1",
        kind: "CHECKBOX",
        ariaRole: "checkbox",
        accessibleName: toSafeAccessibleName("I agree to the terms"),
        ariaState: { checked: Boolean(opts?.termsChecked), expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
        semanticRole: "UNKNOWN",
        labelHash: HASH,
        required: false,
        disabled: Boolean(opts?.termsDisabled),
        completion: opts?.termsChecked ? "CHECKED" : "UNCHECKED",
        capabilities: [capability],
        validation: [],
      },
    ],
    actions: [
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
        actionId: "act-terms",
        tool: "CHECK",
        derivedIntent: "NON_MUTATING_CONTROL",
        semanticFamily: capability === "CHECK_VIA_LABEL" ? `CHECK_VIA_LABEL:OPT:${HASH}` : `CHECK:OPT:${HASH}`,
        controlId: "ctrl-terms",
        navigationRef: null,
        navigation: null,
        valueRef: null,
        evidenceRefs: [],
      },
    ],
    blockers: [],
    progress: {
      businessCheckpoint: "REGISTRATION_PREFILL_READY",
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

function twoStepCheckPlan(state: StructuredPageState): TypedExecutionPlan {
  return validateTypedExecutionPlan({
    schemaVersion: "typed-execution-plan/v1",
    planId: "plan-check-1",
    generation: 1,
    goal: "VERIFIED_PUBLIC",
    basedOn: {
      observationId: state.observationId,
      executionStateHash: state.hashes.executionStateHash,
      semanticStateHash: state.hashes.semanticStateHash,
    },
    planType: "REGISTRATION",
    nodes: [
      {
        nodeId: "node-fill",
        kind: "BROWSER_ACTION",
        actionId: "act-email",
        preconditions: [{ kind: "CONTROL_ACTIONABLE", controlId: "ctrl-email", capability: "FILL" }],
        postcondition: { kind: "CONTROL_COMPLETION", controlId: "ctrl-email", oneOf: ["SATISFIED", "PRESENT"] },
      },
      {
        nodeId: "node-check",
        kind: "BROWSER_ACTION",
        actionId: "act-terms",
        preconditions: [{ kind: "CONTROL_ACTIONABLE", controlId: "ctrl-terms", capability: "CHECK" }],
        postcondition: { kind: "CONTROL_COMPLETION", controlId: "ctrl-terms", oneOf: ["CHECKED"] },
      },
    ],
    edges: [{ from: "node-fill", to: "node-check", when: "SUCCESS" }],
    exits: [{ from: "node-check", outcome: "REPLAN", when: ["APPLIED_PROGRESS", "ALREADY_SATISFIED"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  }, state);
}

describe("TypedExecutionPlan CONTROL_ACTIONABLE with CHECK_VIA_LABEL", () => {
  it("satisfies CONTROL_ACTIONABLE capability CHECK for both CHECK and CHECK_VIA_LABEL controls", async () => {
    for (const capability of ["CHECK", "CHECK_VIA_LABEL"] as const) {
      const initial = stateWithCheckbox(capability);
      const afterFill = stateWithCheckbox(capability, { emailFilled: true });
      const afterCheck = stateWithCheckbox(capability, { emailFilled: true, termsChecked: true });
      const plan = twoStepCheckPlan(initial);
      const executor = new DeterministicExecutor();
      const result = await executor.execute(plan, initial, {
        executeReadonly: async ({ action }) => ({
          outcome: "APPLIED_PROGRESS",
          pageState: action.actionId === "act-email" ? afterFill : afterCheck,
        }),
        dispatchMutation: async () => { throw new Error("unexpected mutation"); },
      });
      expect(result.replanRequired).toBe(false);
      expect(result.steps.map((step) => step.actionId)).toEqual(["act-email", "act-terms"]);
    }
  });

  it("triggers replan when a CHECK_VIA_LABEL control becomes disabled before its step executes", async () => {
    const initial = stateWithCheckbox("CHECK_VIA_LABEL");
    const disabledAfterFill = stateWithCheckbox("CHECK_VIA_LABEL", { emailFilled: true, termsDisabled: true });
    const plan = twoStepCheckPlan(initial);
    const executor = new DeterministicExecutor();
    const result = await executor.execute(plan, initial, {
      executeReadonly: async ({ action }) => {
        expect(action.actionId).toBe("act-email");
        return { outcome: "APPLIED_PROGRESS", pageState: disabledAfterFill };
      },
      dispatchMutation: async () => { throw new Error("unexpected mutation"); },
    });
    expect(result.replanRequired).toBe(true);
    expect(result.replanReason).toBe("PLAN_ACTION_DISAPPEARED");
    expect(result.steps.map((step) => step.actionId)).toEqual(["act-email"]);
  });
});
