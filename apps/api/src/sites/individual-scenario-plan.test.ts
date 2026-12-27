import { describe, expect, it } from "vitest";
import { buildIndividualScenarioPlan } from "./individual-scenario-plan";

function candidate(analysis: unknown) {
  return {
    id: "candidate-1",
    domain: "example.com",
    url: "https://example.com/signup",
    analysis
  };
}

describe("individual scenario plan", () => {
  it("keeps missing registration selectors in read-only mapping", () => {
    const plan = buildIndividualScenarioPlan(candidate({
      registrationMap: {
        registrationUrl: "https://example.com/signup",
        fields: {
          email: { selector: "input[type=email]", source: "detected" },
          password: { selector: "input[type=password]", source: "fallback" },
          description: { selector: "textarea", source: "fallback" },
          link: { selector: "input[type=url]", source: "fallback" }
        }
      },
      capabilities: {}
    }));

    expect(plan).toMatchObject({
      status: "needs_registration_mapping",
      unresolved: ["password", "description", "link"],
      safety: "no_submission"
    });
    expect(plan.nextAction).toContain("password");
  });

  it("requires approval only after credential selectors are exact", () => {
    const plan = buildIndividualScenarioPlan(candidate({
      registrationMap: {
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" },
          description: { selector: "textarea", source: "fallback" },
          link: { selector: "input[name=url]", source: "fallback" }
        }
      },
      capabilities: {}
    }));

    expect(plan).toMatchObject({
      status: "needs_authenticated_mapping",
      unresolved: ["description", "link"],
      safety: "approval_required"
    });
    expect(plan.nextAction).toContain("must not publish");
  });

  it("never prepares a CAPTCHA candidate for a probe", () => {
    const plan = buildIndividualScenarioPlan(candidate({
      registrationMap: { fields: {} },
      capabilities: { captchaDetected: true }
    }));

    expect(plan).toMatchObject({ status: "blocked", safety: "no_submission" });
  });

  it("uses read-only authenticated evidence for the separate placement-canary design", () => {
    const plan = buildIndividualScenarioPlan(candidate({
      registrationMap: {
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" },
          description: { selector: "textarea", source: "fallback" },
          link: { selector: "input[name=url]", source: "fallback" }
        }
      },
      authenticatedPlacementMap: {
        status: "selectors_observed",
        safety: "no_target_write_or_publication",
        fields: {
          description: { selector: "#profile-bio", source: "authenticated_evidence" },
          link: { selector: "#website", source: "authenticated_evidence" }
        }
      },
      capabilities: {}
    }));

    expect(plan).toMatchObject({
      status: "ready_for_approved_probe",
      unresolved: [],
      safety: "approval_required"
    });
    expect(plan.detectedSelectors).toEqual(expect.arrayContaining([
      { field: "description", selector: "#profile-bio" },
      { field: "link", selector: "#website" }
    ]));
    expect(plan.nextAction).toContain("placement-canary");
  });
});
