import { describe, expect, it } from "vitest";
import { classifyAgentSemanticRole, normalizeAgentPublicationFormSemanticRoles } from "./platform-dsl-runtime";
import { agentCompilerTraceCall, deriveAgentAdmissibleActions, type AgentControl, type AgentObservation } from "./platform-agent-workflow";

describe("Milestone B account semantics", () => {
  it.each([
    ["Verification code", "text", "EMAIL_VERIFICATION_CODE"],
    ["Enter the code from your email", "text", "EMAIL_VERIFICATION_CODE"],
    ["Username or email", "text", "LOGIN_IDENTIFIER"],
    ["Email or username", "text", "LOGIN_IDENTIFIER"]
  ] as const)("classifies %s as %s", (label, type, role) => {
    expect(classifyAgentSemanticRole(label, type)).toBe(role);
  });

  it.each([
    ["Dark Website Design", "checkbox", "UNKNOWN"],
    ["Open Website", "button", "UNKNOWN"],
    ["Website", "url", "WEBSITE"],
    ["Title of the website", "text", "WEBSITE_TITLE"],
    ["Add website", "button", "WEBSITE_ADD"],
    ["Save website", "submit", "WEBSITE_SAVE"]
  ] as const)("qualifies placement field semantics by control type: %s", (label, type, role) => {
    expect(classifyAgentSemanticRole(label, type)).toBe(role);
  });

  it("maps content only inside a structurally confirmed publishing form", () => {
    const input = (id: string, label: string, type = "text"): AgentControl => ({ id, kind: "input", type, name: label, label, semanticRole: "UNKNOWN", capabilities: { fill: true, check: false, click: false, select: false }, completion: "EMPTY" });
    const button: AgentControl = { id: "go", kind: "button", type: "submit", label: "Go", semanticRole: "UNKNOWN", capabilities: { fill: false, check: false, click: true, select: false }, completion: "UNKNOWN" };
    const controls = [input("text", "text", "textarea"), input("metadata", "metadata"), input("slug", "Custom url"), button];

    normalizeAgentPublicationFormSemanticRoles(controls, "/");

    expect(controls.map((control) => control.semanticRole)).toEqual(["WEBSITE", "UNKNOWN", "UNKNOWN", "UNKNOWN"]);
    const mixed = [input("text", "text", "textarea"), input("metadata", "metadata"), input("password", "Password", "password"), button];
    normalizeAgentPublicationFormSemanticRoles(mixed, "/register");
    expect(mixed[0]!.semanticRole).toBe("UNKNOWN");
  });

  it("exposes only the opaque code ref for an observed verification code control", () => {
    const observation: AgentObservation = {
      domain: "example.test", currentUrl: "https://example.test/verify", businessStage: "VERIFYING_EMAIL", pageType: "UNKNOWN",
      forms: [{ id: "verify", method: "POST", actionPath: "/verify", controls: [
        { id: "code", kind: "input", type: "text", label: "Verification code", semanticRole: "EMAIL_VERIFICATION_CODE", capabilities: { fill: true, check: false, click: false, select: false }, completion: "EMPTY" },
        { id: "continue", kind: "button", type: "submit", label: "Continue", capabilities: { fill: false, check: false, click: true, select: false }, completion: "UNKNOWN" }
      ], progress: { requiredControls: 1, satisfiedRequiredControls: 0, blockingRequiredControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false } }],
      actions: [], completedSemanticActions: [], links: [], validationErrors: [], authEvidence: [], captcha: { state: "ABSENT", evidence: [] }, relevantText: [], previousAction: null, previousResult: null
    };

    expect(deriveAgentAdmissibleActions(observation)).toContainEqual(expect.objectContaining({ tool: "FILL", controlId: "code", valueRef: "EMAIL_VERIFICATION_CODE" }));
  });

  it("keeps account-proof-only value refs outside adapter compiler traces", () => {
    expect(agentCompilerTraceCall({ tool: "FILL", controlId: "identifier", valueRef: "LOGIN_IDENTIFIER" })).toBeNull();
    expect(agentCompilerTraceCall({ tool: "FILL", controlId: "code", valueRef: "EMAIL_VERIFICATION_CODE" })).toBeNull();
    expect(agentCompilerTraceCall({ tool: "FILL", controlId: "email", valueRef: "EMAIL" })).toEqual({ tool: "FILL", controlId: "email", valueRef: "EMAIL" });
  });
});
