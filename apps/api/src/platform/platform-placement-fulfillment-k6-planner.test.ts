import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState, type TypedExecutionPlan } from "@veriflow/shared";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import type { PlatformModelPort, PlatformModelRequest, PlatformModelRequestContext } from "./platform-model-port";
import { ExecutionPlanner, planningDecisionProjection, withoutLabelOperatedCheck } from "./platform-placement-fulfillment-planning";
import { planVNextCandidateSemanticReplay } from "./platform-vnext-semantic-adapter";

const EVIDENCE_REF = `ev:${"e".repeat(64)}` as const;
const hashOf = (text: string): `sha256:${string}` => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function makeControl(
  controlId: string,
  surfaceId: string,
  semanticRole: StructuredPageState["controls"][number]["semanticRole"],
  kind: StructuredPageState["controls"][number]["kind"] = "INPUT",
  capabilities: StructuredPageState["controls"][number]["capabilities"] = ["FILL"],
  extra: Partial<StructuredPageState["controls"][number]> = {},
): StructuredPageState["controls"][number] {
  return {
    controlId,
    surfaceId,
    kind,
    ariaRole: kind === "BUTTON" ? "button" : kind === "CHECKBOX" ? "checkbox" : "textbox",
    accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: kind === "CHECKBOX" ? false : null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole,
    labelHash: hashOf(controlId),
    required: kind !== "BUTTON",
    disabled: false,
    completion: kind === "BUTTON" ? "UNKNOWN" : kind === "CHECKBOX" ? "UNCHECKED" : "EMPTY",
    capabilities,
    validation: [],
    ...extra,
  };
}

function makeAction(
  actionId: string,
  tool: StructuredPageState["actions"][number]["tool"],
  controlId: string,
  valueRef: StructuredPageState["actions"][number]["valueRef"],
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"],
  semanticFamily = actionId,
): StructuredPageState["actions"][number] {
  return {
    actionId,
    tool,
    controlId,
    navigationRef: null,
    navigation: null,
    valueRef,
    semanticFamily,
    derivedIntent,
    evidenceRefs: [EVIDENCE_REF],
  };
}

function modelContext(): PlatformModelRequestContext {
  return {
    runId: "run-k6-i4",
    intentRef: "fulfillment-k6-i4",
    operation: "AI_PLAN",
    ordinal: 1,
    policyVersion: "placement-fulfillment-policy/v1",
    idempotencyKey: "plan-k6-i4",
    budgetLimitUsd: 1.15,
    budgetScopeRef: "cohort-k6-i4",
    budgetScopeLimitUsd: 1,
    requestAuthorizationCeilingUsd: 0.26,
    schemaRepairAttempt: 0,
  };
}

function buildAmbiguousState(
  planType: "REGISTRATION" | "LOGIN" | "PLACEMENT",
  styledCheckbox: "NONE" | "OPTIONAL_STYLED" | "REQUIRED_STYLED" | "VISIBLE_CHECK",
): StructuredPageState {
  const stage = planType === "REGISTRATION" ? "REGISTERING" : planType === "LOGIN" ? "LOGGING_IN" : "PLACING";
  const pageKind = planType === "REGISTRATION" ? "REGISTRATION" : planType === "LOGIN" ? "LOGIN" : "PROFILE";
  const path = planType === "REGISTRATION" ? "/register" : planType === "LOGIN" ? "/login" : "/profile";
  const pathClass = planType === "REGISTRATION" ? "REGISTER" : planType === "LOGIN" ? "LOGIN" : "PROFILE";
  const surfaceId = `${planType.toLowerCase()}-form`;
  const boxHash = hashOf("Newsletter updates");

  const roleControls: StructuredPageState["controls"] = planType === "REGISTRATION"
    ? [
      makeControl("email", surfaceId, "EMAIL"),
      makeControl("display-1", surfaceId, "DISPLAY_NAME", "INPUT", ["FILL"], { required: false }),
      makeControl("display-2", surfaceId, "DISPLAY_NAME", "INPUT", ["FILL"], { required: false }),
      makeControl("password", surfaceId, "PASSWORD"),
      makeControl("submit", surfaceId, "UNKNOWN", "BUTTON", ["CLICK"]),
    ]
    : planType === "LOGIN"
      ? [
        makeControl("login-email-1", surfaceId, "EMAIL"),
        makeControl("login-email-2", surfaceId, "EMAIL"),
        makeControl("login-password", surfaceId, "PASSWORD"),
        makeControl("login-submit", surfaceId, "UNKNOWN", "BUTTON", ["CLICK"]),
      ]
      : [
        makeControl("website-1", surfaceId, "WEBSITE"),
        makeControl("website-2", surfaceId, "WEBSITE"),
        makeControl("placement-submit", surfaceId, "UNKNOWN", "BUTTON", ["CLICK"]),
      ];

  const roleActions: StructuredPageState["actions"] = planType === "REGISTRATION"
    ? [
      makeAction("fill-email", "FILL", "email", "EMAIL", "NON_MUTATING_CONTROL", "FIELD:EMAIL"),
      makeAction("fill-display-1", "FILL", "display-1", "DISPLAY_NAME", "NON_MUTATING_CONTROL", "FIELD:DISPLAY_NAME:1"),
      makeAction("fill-display-2", "FILL", "display-2", "DISPLAY_NAME", "NON_MUTATING_CONTROL", "FIELD:DISPLAY_NAME:2"),
      makeAction("fill-password", "FILL", "password", "PASSWORD", "NON_MUTATING_CONTROL", "FIELD:PASSWORD"),
      makeAction("submit-registration", "CLICK", "submit", null, "REGISTRATION_SUBMIT", "COMMIT:REGISTRATION"),
    ]
    : planType === "LOGIN"
      ? [
        makeAction("fill-login-email-1", "FILL", "login-email-1", "EMAIL", "NON_MUTATING_CONTROL", "FIELD:EMAIL:1"),
        makeAction("fill-login-email-2", "FILL", "login-email-2", "EMAIL", "NON_MUTATING_CONTROL", "FIELD:EMAIL:2"),
        makeAction("fill-login-password", "FILL", "login-password", "PASSWORD", "NON_MUTATING_CONTROL", "FIELD:PASSWORD"),
        makeAction("submit-login", "CLICK", "login-submit", null, "LOGIN_SUBMIT", "COMMIT:LOGIN"),
      ]
      : [
        makeAction("fill-website-1", "FILL", "website-1", "WEBSITE", "NON_MUTATING_CONTROL", "FIELD:WEBSITE:1"),
        makeAction("fill-website-2", "FILL", "website-2", "WEBSITE", "NON_MUTATING_CONTROL", "FIELD:WEBSITE:2"),
        makeAction("save-placement", "CLICK", "placement-submit", null, "PLACEMENT_WRITE", "COMMIT:PLACEMENT"),
      ];

  const controls = [...roleControls];
  const actions = [...roleActions];
  if (styledCheckbox !== "NONE") {
    const isStyled = styledCheckbox !== "VISIBLE_CHECK";
    const isRequired = styledCheckbox === "REQUIRED_STYLED";
    controls.push(makeControl("styled-box", surfaceId, "UNKNOWN", "CHECKBOX", [isStyled ? "CHECK_VIA_LABEL" : "CHECK"], {
      accessibleName: toSafeAccessibleName("Newsletter updates"),
      labelHash: boxHash,
      required: isRequired,
    }));
    const family = isStyled
      ? `CHECK_VIA_LABEL:${isRequired ? "REQUIRED" : "OPTIONAL"}:${boxHash}`
      : `CHECK:OPTIONAL:${boxHash}`;
    actions.splice(actions.length - 1, 0, makeAction("check-styled", "CHECK", "styled-box", null, "NON_MUTATING_CONTROL", family));
  }

  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `obs-i4-${planType.toLowerCase()}`,
    capturedAt: "2026-10-01T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path, pathClass, queryKeys: [] } },
    stage,
    page: { kind: pageKind, frameworkHints: [], dialogs: [] },
    session: {
      contextGeneration: 1,
      mode: planType === "REGISTRATION" ? "ANONYMOUS" : "CREDENTIAL_BOUND",
      credentialPath: planType === "REGISTRATION" ? "NONE" : "EXISTING_ACCOUNT",
      auth: planType === "PLACEMENT" ? "CLEAN_LOGIN_VERIFIED" : "UNPROVEN",
      emailVerification: "NOT_REQUIRED",
    },
    surfaces: [{
      surfaceId,
      role: planType,
      formFingerprint: `sha256:${"a".repeat(64)}`,
      method: "POST",
      actionPath: path,
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE_REF] },
    }],
    controls,
    actions,
    blockers: [],
    progress: {
      businessCheckpoint: planType === "REGISTRATION" ? "REGISTRATION_READY" : planType === "LOGIN" ? "LOGIN_READY" : "PLACEMENT_READY",
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: false,
      registrationSubmitOutcome: "NOT_ATTEMPTED",
      placementPersistence: "NOT_STARTED",
    },
    evidence: [{ ref: EVIDENCE_REF, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

describe("K6 I4: styled (CHECK_VIA_LABEL) checkboxes are excluded from model choice while retained for explicit route replay", () => {
  it.each(["REGISTRATION", "LOGIN", "PLACEMENT"] as const)(
    "excludes CHECK_VIA_LABEL actions from boundedPlannerInput, planningDecisionSchema, and planningDecisionProjection on %s (matching the ordinary no-styled-box domain while hashes reflect retained observation)",
    async (planType) => {
      const ordinary = buildAmbiguousState(planType, "NONE");
      const withOptionalStyled = buildAmbiguousState(planType, "OPTIONAL_STYLED");
      const withRequiredStyled = buildAmbiguousState(planType, "REQUIRED_STYLED");
      const chosenActionId = planType === "REGISTRATION" ? "fill-email" : planType === "LOGIN" ? "fill-login-email-1" : "fill-website-1";

      // Observation is retained, so state/execution hashes differ from the no-styled-box state.
      expect(withOptionalStyled.actions.some((item) => item.actionId === "check-styled")).toBe(true);
      expect(withOptionalStyled.hashes.semanticStateHash).not.toBe(ordinary.hashes.semanticStateHash);
      expect(withOptionalStyled.hashes.executionStateHash).not.toBe(ordinary.hashes.executionStateHash);

      // Planner decision projection is identical to the ordinary state without the styled checkbox.
      expect(planningDecisionProjection(withOptionalStyled, planType)).toEqual(planningDecisionProjection(ordinary, planType));
      expect(planningDecisionProjection(withRequiredStyled, planType)).toEqual(planningDecisionProjection(ordinary, planType));

      const captured: Record<string, PlatformModelRequest> = {};
      for (const [label, state] of [["ordinary", ordinary], ["optionalStyled", withOptionalStyled], ["requiredStyled", withRequiredStyled]] as const) {
        const model: PlatformModelPort = {
          generate: async (request) => {
            captured[label] = request;
            return {
              value: { kind: "ACTIONS", actionIds: [chosenActionId] },
              model: "fixture-model",
              inputTokens: 32,
              outputTokens: 8,
              costUsd: 0.002,
              durationMs: 1,
              schemaRepairs: 0,
            };
          },
        };
        const planned = await new ExecutionPlanner(model).plan({ state, planType, modelContext: modelContext() });
        expect(planned.source).toBe("AI");
        expect(planned.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual([chosenActionId]);
      }

      // Bounded model input JSON and decision JSON schema equal the ordinary page byte-for-byte.
      expect(captured.optionalStyled!.input).toBe(captured.ordinary!.input);
      expect(captured.requiredStyled!.input).toBe(captured.ordinary!.input);
      expect(captured.optionalStyled!.schema).toEqual(captured.ordinary!.schema);
      expect(captured.requiredStyled!.schema).toEqual(captured.ordinary!.schema);
      expect(captured.optionalStyled!.input).not.toContain("check-styled");
      expect(JSON.stringify(captured.optionalStyled!.schema)).not.toContain("check-styled");

      // Control check: an ordinary visible checkbox (CHECK capability) IS still offered to the model on REGISTRATION.
      if (planType === "REGISTRATION") {
        const withVisible = buildAmbiguousState("REGISTRATION", "VISIBLE_CHECK");
        let visibleReq: PlatformModelRequest | null = null;
        await new ExecutionPlanner({
          generate: async (request) => {
            visibleReq = request;
            return { value: { kind: "ACTIONS", actionIds: ["check-styled"] }, model: "fixture-model", inputTokens: 32, outputTokens: 8, costUsd: 0.002, durationMs: 1, schemaRepairs: 0 };
          },
        }).plan({ state: withVisible, planType: "REGISTRATION", modelContext: modelContext() });
        expect(visibleReq!.input).toContain("check-styled");
      }
    },
  );

  it("refuses a compact model decision that names a CHECK_VIA_LABEL actionId with PLAN_ACTION_NOT_CURRENT, and keeps withoutLabelOperatedCheck for forged full plans", async () => {
    const state = buildAmbiguousState("REGISTRATION", "OPTIONAL_STYLED");
    const compactModel: PlatformModelPort = {
      generate: async () => ({
        value: { kind: "ACTIONS", actionIds: ["check-styled"] },
        model: "fixture-model",
        inputTokens: 30,
        outputTokens: 8,
        costUsd: 0.002,
        durationMs: 1,
        schemaRepairs: 1,
      }),
    };
    await expect(new ExecutionPlanner(compactModel).plan({ state, planType: "REGISTRATION", modelContext: modelContext() }))
      .rejects.toThrow("INVALID_AI_DECISION_BOUNDARY:PLAN_ACTION_NOT_CURRENT");

    // Defensive withoutLabelOperatedCheck remains active when a forged full typed-execution-plan/v1 embeds check-styled.
    const forgedFullPlan: TypedExecutionPlan = {
      schemaVersion: "typed-execution-plan/v1",
      planId: "plan-forged",
      generation: 1,
      goal: "VERIFIED_PUBLIC",
      basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
      planType: "REGISTRATION",
      nodes: [{ nodeId: "node-1", kind: "BROWSER_ACTION", actionId: "check-styled", preconditions: [], postcondition: { kind: "CONTROL_COMPLETION", controlId: "styled-box", oneOf: ["CHECKED"] } }],
      edges: [],
      exits: [{ from: "node-1", outcome: "REPLAN", when: ["APPLIED_PROGRESS"] }],
      limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
    };
    expect(() => withoutLabelOperatedCheck({ source: "AI", plan: forgedFullPlan, metrics: { plannerCalls: 1, schemaRepairs: 0, inputTokens: 1, outputTokens: 1, costUsd: 0 } }, state))
      .toThrow("LABEL_OPERATED_CHECK_REQUIRES_ROUTE");

    const generateForged = vi.fn(async () => ({ value: forgedFullPlan, model: "fixture-model", inputTokens: 30, outputTokens: 8, costUsd: 0.002, durationMs: 1, schemaRepairs: 0 }));
    await expect(new PlatformFulfillmentPlanningService({ generate: generateForged }).plan({
      state, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({ state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "label-operated-check-requires-route" });
  });

  it("retains styled checkbox observation so explicit route replay still plans CHECK_VIA_LABEL / CHECK:CHECKBOX steps on the same state", () => {
    const state = buildAmbiguousState("REGISTRATION", "REQUIRED_STYLED");
    const boxHash = hashOf("Newsletter updates");
    const replayed = planVNextCandidateSemanticReplay({
      exactDomain: "example.test",
      candidateRef: "candidate-i4-route",
      candidateHash: `sha256:${"7".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: "https://example.test/register" },
      routes: {
        REGISTRATION: [
          { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL" },
          { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD" },
          { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:CHECKBOX:${boxHash}` },
          { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION" },
        ],
      },
    }, state, "REGISTRATION");
    expect(replayed.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null))
      .toEqual(["fill-email", "fill-password", "check-styled", "submit-registration"]);
  });
});
