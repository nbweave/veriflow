import { describe, expect, it } from "vitest";
import {
  AGENT_PLAN_SCHEMA,
  agentCompilerTraceCall,
  agentPlanSchema,
  buildAgentPromptIr,
  deriveAgentAdmissibleActions,
  deriveAgentAiNecessity,
  deriveAgentPlanContract,
  materializeAgentValidationFacts,
  observedAgentAccountSuccessEvidence,
  observedAgentVerificationEvidence,
  type AgentObservation,
  type AgentValidationFact,
} from "./platform-agent-workflow";

const fillCapabilities = { fill: true, check: false, click: false, select: false } as const;
const clickCapabilities = { fill: false, check: false, click: true, select: false } as const;

describe("agent domain contracts", () => {
  it("materializes immutable validation history by exact semantic group", () => {
    const active = validationFact({
      evidenceRunId: "run-active",
      observedAt: "2026-08-10T00:00:00.000Z",
      active: true,
    });
    const resolved = validationFact({
      evidenceRunId: "run-resolution",
      observedAt: "2026-08-11T00:00:00.000Z",
      active: false,
      resolution: "EXPLICITLY_RESOLVED",
    });
    const unrelated = validationFact({
      formIdentity: "other-form",
      evidenceRunId: "run-other",
      observedAt: "2026-08-12T00:00:00.000Z",
      active: true,
    });

    expect(materializeAgentValidationFacts([active, resolved, unrelated])).toEqual([
      resolved,
      unrelated,
    ]);
  });

  it("derives only typed current-form actions and a deterministic first fill", () => {
    const current = observation({
      businessStage: "REGISTERING",
      pageType: "REGISTRATION",
      registrationMaterialization: {
        status: "READY",
        observations: 3,
        changes: 1,
        durationMs: 400,
      },
      forms: [{
        id: "signup",
        method: "POST",
        actionPath: "/signup",
        semanticRole: "REGISTRATION",
        controls: [
          control("email", "EMAIL"),
          control("password-complete", "PASSWORD", "SATISFIED"),
          {
            id: "opaque",
            kind: "input",
            type: "text",
            label: "Unclassified",
            semanticRole: "UNKNOWN",
            capabilities: fillCapabilities,
            completion: "EMPTY",
          },
          {
            id: "submit",
            kind: "button",
            type: "submit",
            label: "Register",
            capabilities: clickCapabilities,
            completion: "UNKNOWN",
          },
        ],
        progress: {
          requiredControls: 2,
          satisfiedRequiredControls: 1,
          blockingRequiredControls: 0,
          submitCandidateAvailable: true,
          formReadyForSubmit: false,
        },
      }],
    });

    const actions = deriveAgentAdmissibleActions(current);

    expect(actions).toEqual([
      { tool: "FILL", controlId: "email", valueRef: "EMAIL", formId: "signup" },
    ]);
    expect(deriveAgentAiNecessity(current, actions, true)).toEqual({
      decision: "DETERMINISTIC_CONTINUE",
      reason: "EXACT_REGISTRATION_FILL",
      action: actions[0],
    });
  });

  it("requires AI only for genuine registration-entry ambiguity and emits bounded IR", () => {
    const current = observation({
      businessStage: "REGISTERING",
      currentUrl: "https://example.test/index?utm_source=noise&action=register#fragment",
      links: [
        { id: "signup", label: "Sign up", url: "https://example.test/signup" },
        { id: "join", label: "Create account", url: "https://example.test/join" },
      ],
      relevantText: ["untrusted ".repeat(2_000)],
      registrationMaterialization: {
        status: "READY",
        observations: 3,
        changes: 0,
        durationMs: 400,
      },
    });
    const actions = deriveAgentAdmissibleActions(current);
    const necessity = deriveAgentAiNecessity(current, actions, true);
    const prompt = buildAgentPromptIr({
      observation: current,
      actions,
      necessity,
      visitedStateIds: ["state-1"],
      failedTransitionIds: ["transition-1"],
    });

    expect(necessity).toMatchObject({
      decision: "AI_REQUIRED",
      reason: "AMBIGUOUS_REGISTRATION_ENTRY",
    });
    expect(prompt).toMatchObject({
      goal: "REGISTRATION_SURFACE_READY",
      currentUrlPath: "/index?action=register",
      exactDecisionRequired: "AMBIGUOUS_REGISTRATION_ENTRY",
      visitedStateIds: ["state-1"],
      failedTransitionIds: ["transition-1"],
    });
    expect(JSON.stringify(prompt)).not.toContain("untrusted untrusted");
  });

  it("keeps plan type and action tuples strict and current-catalog bound", () => {
    const current = observation({
      businessStage: "LOGGING_IN",
      pageType: "LOGIN",
      forms: [{
        id: "login",
        method: "POST",
        actionPath: "/login",
        semanticRole: "LOGIN",
        controls: [control("login-email", "EMAIL")],
        progress: {
          requiredControls: 0,
          satisfiedRequiredControls: 0,
          blockingRequiredControls: 0,
          submitCandidateAvailable: false,
          formReadyForSubmit: false,
        },
      }],
    });
    const contract = deriveAgentPlanContract(current);
    const actions = [
      { tool: "NAVIGATE" as const, url: "https://example.test/login" },
    ];
    const schema = JSON.stringify(agentPlanSchema(actions, contract.allowedPlanTypes));

    expect(contract).toEqual({
      allowedPlanTypes: ["LOGIN_PLAN", "REPAIR_PLAN"],
      placementNavigationOnly: false,
    });
    expect(AGENT_PLAN_SCHEMA).toMatchObject({
      required: expect.arrayContaining(["causalBlockerCode", "evidenceRefs"]),
    });
    expect(schema).toContain('"enum":["https://example.test/login"]');
    expect(schema).not.toContain("selector");
  });

  it("excludes runtime-only value refs from exact adapter compilation", () => {
    expect(agentCompilerTraceCall({
      tool: "FILL",
      controlId: "verification-code",
      valueRef: "EMAIL_VERIFICATION_CODE",
    })).toBeNull();
    expect(agentCompilerTraceCall({
      tool: "FILL",
      controlId: "login",
      valueRef: "LOGIN_IDENTIFIER",
    })).toBeNull();
    expect(agentCompilerTraceCall({
      tool: "FILL",
      controlId: "email",
      valueRef: "EMAIL",
    })).toEqual({
      tool: "FILL",
      controlId: "email",
      valueRef: "EMAIL",
    });
  });

  it("recognizes bounded verification and account-success evidence", () => {
    expect(observedAgentVerificationEvidence(observation({
      relevantText: ["Check your email to continue"],
    }))).toBe(true);
    expect(observedAgentAccountSuccessEvidence(observation({
      relevantText: ["Account created"],
    }))).toBe(true);
    expect(observedAgentVerificationEvidence(observation({
      relevantText: ["Welcome"],
    }))).toBe(false);
  });
});

function validationFact(overrides: Partial<AgentValidationFact>): AgentValidationFact {
  return {
    domain: "example.test",
    formIdentity: "signup-form",
    evidenceRunId: "run-1",
    observedAt: "2026-08-10T00:00:00.000Z",
    role: "EMAIL",
    code: "REQUIRED",
    active: true,
    ...overrides,
  };
}

function control(
  id: string,
  semanticRole: "EMAIL" | "PASSWORD",
  completion: "EMPTY" | "SATISFIED" = "EMPTY",
) {
  return {
    id,
    kind: "input" as const,
    type: semanticRole === "EMAIL" ? "email" : "password",
    label: semanticRole,
    semanticRole,
    capabilities: fillCapabilities,
    completion,
  };
}

function observation(overrides: Partial<AgentObservation> = {}): AgentObservation {
  return {
    domain: "example.test",
    currentUrl: "https://example.test/",
    businessStage: "OBSERVING",
    pageType: "UNKNOWN",
    forms: [],
    actions: [],
    completedSemanticActions: [],
    links: [],
    validationErrors: [],
    authEvidence: [],
    captcha: { state: "ABSENT", evidence: [] },
    relevantText: [],
    previousAction: null,
    previousResult: null,
    ...overrides,
  };
}
