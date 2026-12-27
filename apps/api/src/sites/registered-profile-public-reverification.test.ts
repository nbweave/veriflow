import { describe, expect, it } from "vitest";
import { buildRegisteredProfilePublicReverificationObservation } from "./registered-profile-public-reverification-observation";
import {
  parseRegisteredProfileReverificationConfig,
  planRegisteredProfileReverification,
  prepareRegisteredProfileReverificationCandidate
} from "./registered-profile-public-reverification";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-001",
    siteId: "site-001",
    status: "testing",
    analysis: {
      registrationProbe: {
        status: "registered",
        profileUrl: "https://community.example/member/42?session=opaque"
      }
    },
    batch: { targetUrl: "https://target.example/page?campaign=private" },
    ...overrides
  };
}

describe("registered profile public reverification", () => {
  it("requires a recorded registered profile and preserves no route derivation fallback", () => {
    expect(prepareRegisteredProfileReverificationCandidate(candidate())).toMatchObject({
      candidateId: "candidate-001",
      profileUrl: "https://community.example/member/42?session=opaque",
      targetUrl: "https://target.example/page?campaign=private"
    });
    expect(prepareRegisteredProfileReverificationCandidate(candidate({ status: "added" }))).toBeNull();
    expect(prepareRegisteredProfileReverificationCandidate(candidate({ analysis: { registrationProbe: { status: "registered" } } }))).toBeNull();
    expect(prepareRegisteredProfileReverificationCandidate(candidate({ analysis: { registrationProbe: { status: "failed", profileUrl: "https://community.example/member/42" } } }))).toBeNull();
  });

  it("keeps the operator's explicit ID order and does not expand to the testing pool", () => {
    const first = candidate();
    const second = candidate({ id: "candidate-002" });
    const plan = planRegisteredProfileReverification([first, second], {
      candidateIds: ["candidate-002", "missing", "candidate-001"],
      maxCandidates: 25
    });
    expect(plan).toMatchObject({ requested: 3, loaded: 2, eligible: 2, ineligible: 1 });
    expect(plan.planned.map((entry) => entry.candidateId)).toEqual(["candidate-002", "candidate-001"]);
  });

  it("requires explicit IDs and caps candidates and concurrency", () => {
    expect(() => parseRegisteredProfileReverificationConfig({})).toThrow("CANDIDATE_IDS is required");
    expect(() => parseRegisteredProfileReverificationConfig({
      REGISTERED_PROFILE_OUTCOME_REVERIFY_CANDIDATE_IDS: "candidate-1",
      REGISTERED_PROFILE_OUTCOME_REVERIFY_CONCURRENCY: "5"
    })).toThrow("CONCURRENCY must be integer 1..4");
    const parsed = parseRegisteredProfileReverificationConfig({
      REGISTERED_PROFILE_OUTCOME_REVERIFY_CANDIDATE_IDS: "candidate-1,candidate-1,candidate-2",
      REGISTERED_PROFILE_OUTCOME_REVERIFY_EXECUTE: "true",
      REGISTERED_PROFILE_OUTCOME_REVERIFY_CONCURRENCY: "4"
    });
    expect(parsed).toMatchObject({ execute: true, candidateIds: ["candidate-1", "candidate-2"], maxCandidates: 2, concurrency: 4 });
  });

  it("appends only a redacted target-visibility observation", () => {
    const observation = buildRegisteredProfilePublicReverificationObservation({
      siteId: "site-001",
      candidateId: "candidate-001",
      profileUrl: "https://community.example/member/42?session=opaque#profile",
      observation: {
        observedUrl: "https://community.example/member/42?oauth=one-time-code#details",
        observedAt: "2026-07-18T12:00:00.000Z",
        httpStatus: 200,
        targetUrlVisible: true,
        visibleTargetLinkCount: 1,
        visibleTargetText: false
      },
      reason: null
    });

    expect(observation).toMatchObject({
      outcome: "target_url_visible",
      sourceUrl: "https://community.example/member/42",
      finalUrl: "https://community.example/member/42",
      facts: {
        targetUrlVisible: true,
        visibleTargetLinkCount: 1,
        visibleTargetText: false,
        httpStatus: 200,
        formFills: 0,
        formSubmissions: 0,
        loginAttempts: 0,
        registrationAttempts: 0,
        captchaProviderCalls: 0,
        jobsQueued: 0,
        placementsCreated: 0
      }
    });
    expect(observation.observationHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    const serialized = JSON.stringify(observation);
    expect(serialized).not.toContain("opaque");
    expect(serialized).not.toContain("one-time-code");
    expect(serialized).not.toContain("target.example");
    expect(serialized).not.toContain("campaign");
  });
});
