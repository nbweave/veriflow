import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeAgentTrace,
  compileExactAgentContract,
  repairCanonicalAdapter,
  replayCanonicalTrace,
} from "./platform-agent-placement-completion";
import type {
  AgentBusinessStage,
  AgentCompilerToolCall,
  AgentExecutionTraceStep,
  AgentObservation,
} from "./platform-agent-workflow";

describe("canonical trace compiler", () => {
  it("compiles only typed successful actions and is stable", () => {
    const input = traceInput();
    const left = compileExactAgentContract(input);
    const right = compileExactAgentContract(input);

    expect(left).toEqual(right);
    expect(Object.isFrozen(left)).toBe(true);
    expect(left.flows.placement?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "fill", valueFrom: "website" }),
    ]));
    expect(JSON.stringify(left)).not.toMatch(/password-value|secret|selector|javascript|shell/i);
  });

  it("canonicalizes and replays a verified trace deterministically", () => {
    const input = traceInput();
    const lifecycle = [
      "REGISTRATION_RESOURCE_BOUND",
      "CLEAN_LOGIN",
      "BUSINESS_OUTCOME",
    ];
    const ir = canonicalizeAgentTrace({ ...input, lifecycle });
    const contract = compileExactAgentContract(input);

    expect(canonicalizeAgentTrace({ ...input, lifecycle })).toEqual(ir);
    expect(replayCanonicalTrace(ir, contract, input.website)).toMatchObject({
      status: "PASS",
      irHash: ir.hash,
      actions: 8,
      certification: "CANDIDATE_REPLAY_VALIDATED",
    });
    expect(ir.transitions.map((transition) => transition.valueFrom).filter(Boolean))
      .toEqual(["email", "password", "email", "password", "website"]);
  });

  it("rejects failed actions and cross-host trace state", () => {
    const failed = productionTrace();
    failed[0] = {
      ...failed[0]!,
      result: { ok: false, code: "TOOL_EXECUTION_FAILED", detail: "fixture failure" },
    };
    expect(() => canonicalizeAgentTrace({
      domain: "example.test",
      publicUrl: "https://example.test/u/profile",
      trace: failed,
    })).toThrow("AGENT_TRACE_CONTAINS_FAILED_ACTION");

    const crossHost = productionTrace();
    crossHost[0] = {
      ...crossHost[0]!,
      observation: {
        ...crossHost[0]!.observation,
        currentUrl: "https://attacker.test/register",
      },
    };
    expect(() => canonicalizeAgentTrace({
      domain: "example.test",
      publicUrl: "https://example.test/u/profile",
      trace: crossHost,
    })).toThrow("AGENT_TRACE_HOST_INVALID");
  });

  it("bounds optional semantic repair to one pass", async () => {
    const unsafe = productionTrace();
    unsafe[6] = {
      ...unsafe[6]!,
      call: { tool: "FILL", controlId: "email", valueRef: "EMAIL" },
    };
    const repair = vi.fn(async () => productionTrace());

    await expect(repairCanonicalAdapter({
      domain: "example.test",
      publicUrl: "https://example.test/u/profile",
      website: "https://target.example/page",
      trace: unsafe,
    }, repair)).resolves.toMatchObject({
      repairCalls: 1,
      replay: { status: "PASS" },
    });
    expect(repair).toHaveBeenCalledOnce();
  });
});

function traceInput() {
  return {
    domain: "example.test",
    publicUrl: "https://example.test/u/profile",
    website: "https://target.example/page",
    trace: productionTrace(),
  };
}

function productionTrace(): AgentExecutionTraceStep[] {
  const steps: Array<[
    AgentBusinessStage,
    AgentObservation["pageType"],
    string,
    AgentCompilerToolCall,
  ]> = [
    ["REGISTERING", "REGISTRATION", "https://example.test/register", {
      tool: "FILL", controlId: "email", valueRef: "EMAIL",
    }],
    ["REGISTERING", "REGISTRATION", "https://example.test/register", {
      tool: "FILL", controlId: "password", valueRef: "PASSWORD",
    }],
    ["REGISTERING", "REGISTRATION", "https://example.test/register", {
      tool: "CLICK", controlId: "register",
    }],
    ["LOGGING_IN", "LOGIN", "https://example.test/login", {
      tool: "FILL", controlId: "email", valueRef: "EMAIL",
    }],
    ["LOGGING_IN", "LOGIN", "https://example.test/login", {
      tool: "FILL", controlId: "password", valueRef: "PASSWORD",
    }],
    ["LOGGING_IN", "LOGIN", "https://example.test/login", {
      tool: "CLICK", controlId: "login",
    }],
    ["PLACING", "PROFILE", "https://example.test/settings/profile", {
      tool: "FILL", controlId: "website", valueRef: "WEBSITE",
    }],
    ["PLACING", "PROFILE", "https://example.test/settings/profile", {
      tool: "CLICK", controlId: "save",
    }],
  ];
  return steps.map(([stage, pageType, url, call]) => ({
    stage,
    observation: observation(stage, pageType, url),
    call,
    result: { ok: true, code: "COMPLETED" },
  }));
}

function observation(
  stage: AgentBusinessStage,
  pageType: AgentObservation["pageType"],
  currentUrl: string,
): AgentObservation {
  const controls = [
    input("email", "EMAIL"),
    input("password", "PASSWORD"),
    input("website", "WEBSITE"),
    button("register", "Register"),
    button("login", "Login"),
    button("save", "Save"),
  ];
  return {
    domain: "example.test",
    currentUrl,
    businessStage: stage,
    pageType,
    forms: [{
      id: "form",
      method: "POST",
      actionPath: new URL(currentUrl).pathname,
      controls,
      progress: {
        requiredControls: 0,
        satisfiedRequiredControls: 0,
        blockingRequiredControls: 0,
        submitCandidateAvailable: true,
        formReadyForSubmit: true,
      },
    }],
    actions: [],
    completedSemanticActions: [],
    links: [],
    validationErrors: [],
    authEvidence: ["PROFILE", "PUBLIC_PROFILE"].includes(pageType) ? ["account"] : [],
    captcha: { state: "ABSENT", evidence: [] },
    relevantText: [],
    previousAction: null,
    previousResult: null,
  };
}

function input(id: string, semanticRole: "EMAIL" | "PASSWORD" | "WEBSITE") {
  return {
    id,
    kind: "input" as const,
    type: semanticRole === "PASSWORD" ? "password" : semanticRole === "EMAIL" ? "email" : "url",
    label: semanticRole,
    semanticRole,
    capabilities: { fill: true, check: false, click: false, select: false },
    completion: "EMPTY" as const,
  };
}

function button(id: string, label: string) {
  return {
    id,
    kind: "button" as const,
    type: "submit",
    label,
    capabilities: { fill: false, check: false, click: true, select: false },
    completion: "UNKNOWN" as const,
  };
}
