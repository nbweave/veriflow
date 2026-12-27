import { describe, expect, it } from "vitest";
import { getSiteCandidateRegistrationGate, getSiteCandidateTestGate, isSiteCandidateSmokeReady } from "./site-candidate-test-gate";

describe("site candidate test gate", () => {
  it("allows candidate tests when the registration map has no blocking blockers", () => {
    const analysis = analysisWithBlockers([]);

    expect(getSiteCandidateTestGate(analysis)).toEqual({
      canQueue: true,
      blockers: [],
      reasons: []
    });
    expect(isSiteCandidateSmokeReady(analysis)).toBe(true);
  });

  it("blocks smoke tests for critical registration-map blockers", () => {
    const gate = getSiteCandidateTestGate(analysisWithBlockers(["missing_email", "missing_description"]));

    expect(gate).toEqual({
      canQueue: false,
      blockers: ["missing_email", "missing_description"],
      reasons: [
        "registration_blocker:missing_email",
        "registration_blocker:missing_description",
        "unverified_selector:email",
        "unverified_selector:description"
      ]
    });
  });

  it("blocks runtime placement discovery until exact placement selectors are mapped", () => {
    const gate = getSiteCandidateTestGate(analysisWithBlockers(["missing_description", "missing_link"], "runtime_discovery"));

    expect(gate).toEqual({
      canQueue: false,
      blockers: ["missing_description", "missing_link"],
      reasons: [
        "registration_blocker:missing_description",
        "registration_blocker:missing_link",
        "unverified_selector:description",
        "unverified_selector:link"
      ]
    });
  });

  it("admits registration-only probing before post-auth placement fields are visible", () => {
    const analysis = analysisWithBlockers(["missing_description", "missing_link"], "runtime_discovery");

    expect(getSiteCandidateRegistrationGate(analysis)).toEqual({
      canQueue: true,
      blockers: ["missing_description", "missing_link"],
      reasons: []
    });
    expect(getSiteCandidateTestGate(analysis).canQueue).toBe(false);
  });

  it("keeps registration-only probing fail-closed on exact credential selectors", () => {
    expect(getSiteCandidateRegistrationGate(analysisWithBlockers(["missing_email", "missing_link"]))).toEqual({
      canQueue: false,
      blockers: ["missing_email", "missing_link"],
      reasons: ["unverified_registration_selector:email"]
    });
  });

  it("allows direct submission maps without account credential fields", () => {
    const gate = getSiteCandidateTestGate(analysisWithBlockers(["missing_email", "missing_password"], "detected_selectors", "direct_submission"));

    expect(gate).toEqual({
      canQueue: true,
      blockers: ["missing_email", "missing_password"],
      reasons: []
    });
  });

  it("keeps missing direct-submission fields as queue blockers", () => {
    const gate = getSiteCandidateTestGate(analysisWithBlockers(["missing_description", "missing_link"], "runtime_discovery", "direct_submission"));

    expect(gate).toEqual({
      canQueue: false,
      blockers: ["missing_description", "missing_link"],
      reasons: [
        "registration_blocker:missing_description",
        "registration_blocker:missing_link",
        "unverified_selector:description",
        "unverified_selector:link"
      ]
    });
  });

  it("blocks queueing when strict production capability signals are present", () => {
    const gate = getSiteCandidateTestGate({
      ...analysisWithBlockers([]),
      capabilities: {
        botChallengeDetected: true,
        unsupportedRequiredFieldDetected: true
      }
    });

    expect(gate).toEqual({
      canQueue: false,
      blockers: [],
      reasons: ["strict_signal:bot_challenge", "strict_signal:unsupported_required_field"]
    });
  });

  it("keeps noindex as a placement classification instead of a queue blocker", () => {
    const gate = getSiteCandidateTestGate({
      ...analysisWithBlockers([]),
      capabilities: { indexingBlockedDetected: true }
    });

    expect(gate).toEqual({
      canQueue: true,
      blockers: [],
      reasons: []
    });
  });

  it("blocks candidates without a parser-backed registration map", () => {
    expect(getSiteCandidateTestGate({ version: 1 })).toEqual({
      canQueue: false,
      blockers: [],
      reasons: ["missing_registration_map"]
    });
  });
});

function analysisWithBlockers(blockers: string[], placementStrategy = "detected_selectors", mode = "registration") {
  const field = (name: string) => ({
    selector: `#${name}`,
    source: blockers.includes(`missing_${name}`) ? "fallback" : "detected"
  });
  return {
    registrationMap: {
      mode,
      fields: {
        email: field("email"),
        password: field("password"),
        description: field("description"),
        link: field("link")
      },
      postRegistration: {
        placement: {
          strategy: placementStrategy
        }
      },
      blockers: blockers.map((type) => ({ type, severity: "manual_review", message: type }))
    }
  };
}
