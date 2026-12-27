import { describe, expect, it } from "vitest";
import {
  adjudicateCleanLoginEvidence,
  agentAccountUsername,
  materializeAgentValidationFacts,
} from "./platform-agent-registration-tool";
import type { AgentLoginSessionDelta, AgentObservation } from "./platform-agent-workflow";

describe("registration semantic helpers", () => {
  const changedSession: AgentLoginSessionDelta = {
    freshContext: true,
    beforeCookieCount: 0,
    afterCookieCount: 1,
    sameHostCookieStateChanged: true,
    cookieNameSetChanged: true,
    previousPath: "/login",
    resultingPath: "/account",
  };
  const unchangedSession: AgentLoginSessionDelta = {
    ...changedSession,
    sameHostCookieStateChanged: false,
  };

  it("generates deterministic opaque usernames with bounded generations", () => {
    const first = agentAccountUsername("example.test", "mailbox-1");

    expect(first).toMatch(/^veriflow[a-f0-9]{10}$/);
    expect(agentAccountUsername("example.test", "mailbox-1")).toBe(first);
    expect(agentAccountUsername("example.test", "mailbox-1", 1)).toBe(`${first}-2`);
    expect(first).not.toContain("mailbox");
  });

  it("requires a fresh causal session delta for clean-login proof", () => {
    const current = observation({
      pageType: "PROFILE",
      currentUrl: "https://example.test/account?tracking=1",
      authEvidence: ["profile"],
    });

    expect(verdict(current, unchangedSession)).toBe("LOGIN_AUTH_EVIDENCE_INSUFFICIENT");
    expect(verdict(current, changedSession)).toBe("CLEAN_LOGIN_VERIFIED");
  });

  it("accepts explicit authenticated controls only with the same fresh delta", () => {
    expect(verdict(observation({
      pageType: "PROFILE",
      authEvidence: ["logout"],
    }), changedSession)).toBe("CLEAN_LOGIN_VERIFIED");
    expect(verdict(observation({
      pageType: "PROFILE",
      authEvidence: ["account-control"],
    }), changedSession)).toBe("CLEAN_LOGIN_VERIFIED");
  });

  it("gives invalid credentials and challenge evidence precedence", () => {
    expect(verdict(observation({
      pageType: "PROFILE",
      authEvidence: ["logout"],
      relevantText: ["Invalid login credentials"],
    }), changedSession)).toBe("LOGIN_INVALID_CREDENTIALS");
    expect(verdict(observation({
      pageType: "PROFILE",
      authEvidence: ["logout"],
      pageBlockers: ["MFA"],
    }), changedSession)).toBe("LOGIN_CHALLENGE_REQUIRED");
  });

  it("fails closed for a stale context or an active login form", () => {
    expect(adjudicateCleanLoginEvidence({
      observation: observation({ pageType: "PROFILE", authEvidence: ["logout"] }),
      loginAttempts: 1,
      initialCookieCount: 1,
      sessionDelta: changedSession,
    }).verdict).toBe("CLEAN_LOGIN_CONTEXT_NOT_FRESH");

    expect(verdict(observation({
      pageType: "LOGIN",
      forms: [{
        id: "login",
        method: "POST",
        actionPath: "/login",
        semanticRole: "LOGIN",
        controls: [],
        progress: {
          requiredControls: 0,
          satisfiedRequiredControls: 0,
          blockingRequiredControls: 0,
          submitCandidateAvailable: true,
          formReadyForSubmit: true,
        },
      }],
    }), unchangedSession)).toBe("LOGIN_SESSION_NOT_ESTABLISHED");
  });

  it("retains exact validation resolution semantics", () => {
    const active = {
      domain: "example.test",
      formIdentity: "signup",
      evidenceRunId: "run-1",
      observedAt: "2026-08-10T00:00:00.000Z",
      role: "EMAIL" as const,
      code: "REQUIRED" as const,
      active: true,
    };
    const resolution = {
      ...active,
      evidenceRunId: "run-2",
      observedAt: "2026-08-11T00:00:00.000Z",
      active: false,
      resolution: "EXPLICITLY_RESOLVED" as const,
    };

    expect(materializeAgentValidationFacts([active, resolution])).toEqual([resolution]);
  });

  function verdict(
    current: AgentObservation,
    sessionDelta: AgentLoginSessionDelta,
  ) {
    return adjudicateCleanLoginEvidence({
      observation: current,
      loginAttempts: 1,
      initialCookieCount: 0,
      sessionDelta,
      settlementObservations: 1,
    }).verdict;
  }
});

function observation(overrides: Partial<AgentObservation> = {}): AgentObservation {
  return {
    domain: "example.test",
    currentUrl: "https://example.test/account",
    businessStage: "LOGGING_IN",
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
