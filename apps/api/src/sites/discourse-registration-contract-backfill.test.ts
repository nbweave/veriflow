import { describe, expect, it } from "vitest";
import {
  advanceDiscourseContractBackfillState,
  buildDiscourseStandardRegistrationContract,
  classifyDiscourseContractBackfillCandidate,
  classifyDiscourseStandardRegistrationObservation,
  mergeDiscourseStandardRegistrationContract,
  planDiscourseContractBackfill,
  prepareDiscourseContractBackfillCandidate
} from "./discourse-registration-contract-backfill";

const NOW = new Date("2026-07-18T10:00:00.000Z");
const registrationUrl = "https://community.example/discuss/signup";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-1",
    domain: "community.example",
    url: "https://community.example/discuss/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: "Discourse community",
      registrationMap: { registrationUrl, fields: {}, discoveredEntryLinks: [] }
    },
    ...overrides
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    emailCount: 1,
    usernameCount: 1,
    passwordCount: 1,
    submitCount: 1,
    captchaOrBotDetected: false,
    publicProfileExampleUrl: "https://community.example/discuss/u/existing-member/summary",
    publicProfileFinalUrl: "https://community.example/discuss/u/existing-member/summary",
    publicProfileHttpStatus: 200,
    ...overrides
  };
}

describe("Discourse GET-only contract backfill", () => {
  it("prepares only an added, same-site Discourse signup without an existing attempt", () => {
    expect(prepareDiscourseContractBackfillCandidate(candidate())).toMatchObject({ registrationUrl });
    expect(prepareDiscourseContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareDiscourseContractBackfillCandidate(candidate({ status: "testing" }), { allowTestingStatus: true })).toMatchObject({ registrationUrl });
    expect(prepareDiscourseContractBackfillCandidate(candidate({ analysis: { registrationProbe: {}, pageTitle: "Discourse", registrationMap: { registrationUrl } } }))).toBeNull();
    expect(prepareDiscourseContractBackfillCandidate(candidate({ analysis: { pageTitle: "Other", registrationMap: { registrationUrl } } }))).toBeNull();
  });

  it("derives only the root same-origin signup route from an imported Discourse topic", () => {
    const prepared = prepareDiscourseContractBackfillCandidate(candidate({
      url: "https://community.example/t/recent-topic/42",
      analysis: {
        admission: { engine: "discourse" },
        registrationMap: { registrationUrl: "https://community.example/t/recent-topic/42" }
      }
    }));

    expect(prepared).toMatchObject({ registrationUrl: "https://community.example/signup" });
  });

  it("creates a typed contract only from an exact fresh SPA observation", () => {
    const preparation = prepareDiscourseContractBackfillCandidate(candidate())!;
    expect(buildDiscourseStandardRegistrationContract(preparation, observation(), NOW)).toMatchObject({
      kind: "discourse_standard_signup_v1",
      signupApiUrl: "https://community.example/discuss/u",
      profilePreferencesUrl: "https://community.example/discuss/my/preferences/profile"
    });
  });

  it("stores the verified final profile URL in canonical form", () => {
    const preparation = prepareDiscourseContractBackfillCandidate(candidate())!;
    const contract = buildDiscourseStandardRegistrationContract(preparation, observation({
      publicProfileExampleUrl: "https://community.example/discuss/u/existing-member/summary/",
      publicProfileFinalUrl: "https://community.example/discuss/u/existing-member/summary"
    }), NOW);
    expect(contract?.publicProfileExampleUrl).toBe("https://community.example/discuss/u/existing-member/summary");
  });

  it.each([
    ["CAPTCHA", observation({ captchaOrBotDetected: true })],
    ["missing exact field", observation({ passwordCount: 0 })],
    ["redirect", observation({ observedUrl: "https://community.example/login" })],
    ["cross-origin profile", observation({ publicProfileExampleUrl: "https://other.example/u/member/summary" })],
    ["non-public profile route", observation({ publicProfileExampleUrl: "https://community.example/discuss/u/member" })],
    ["profile HTTP failure", observation({ publicProfileHttpStatus: 403 })],
    ["profile redirect", observation({ publicProfileFinalUrl: "https://community.example/discuss/login" })],
    ["different member profile after redirect", observation({ publicProfileFinalUrl: "https://community.example/discuss/u/other-member/summary" })],
    ["stale observation", observation({ observedAt: "2026-07-18T09:50:00.000Z" })]
  ])("fails closed for %s", (_reason, invalid) => {
    const preparation = prepareDiscourseContractBackfillCandidate(candidate())!;
    expect(buildDiscourseStandardRegistrationContract(preparation, invalid as ReturnType<typeof observation>, NOW)).toBeNull();
  });

  it("classifies bounded skip reasons for a cursor-resumable observer run", () => {
    const preparation = prepareDiscourseContractBackfillCandidate(candidate())!;
    expect(classifyDiscourseContractBackfillCandidate(candidate({ analysis: { pageTitle: "Other", registrationMap: { registrationUrl } } }))).toEqual({ preparation: null, reason: "invalid" });
    expect(classifyDiscourseStandardRegistrationObservation(preparation, observation({ captchaOrBotDetected: true }), NOW)).toMatchObject({ contract: null, reason: "captcha_bot" });
    expect(classifyDiscourseStandardRegistrationObservation(preparation, observation({ formCount: 0 }), NOW)).toMatchObject({ contract: null, reason: "no_form" });
    expect(classifyDiscourseStandardRegistrationObservation(preparation, observation({ observedUrl: "https://community.example/login" }), NOW)).toMatchObject({ contract: null, reason: "redirect_non_signup" });
    expect(classifyDiscourseStandardRegistrationObservation(preparation, observation({ publicProfileExampleUrl: null }), NOW)).toMatchObject({ contract: null, reason: "profile_missing" });
    expect(classifyDiscourseStandardRegistrationObservation(preparation, observation({ publicProfileFinalUrl: null }), NOW)).toMatchObject({ contract: null, reason: "profile_missing" });
  });

  it("persists only a cursor and aggregate counters in resumable state", () => {
    const state = advanceDiscourseContractBackfillState({
      previous: null,
      cursor: "candidate-002",
      processed: 2,
      observed: 1,
      persisted: 0,
      skipped: { no_form: 1, invalid: 1 },
      errors: 0,
      completed: false,
      updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ cursor: "candidate-002", processedCandidates: 2, observedCandidates: 1, persistedContracts: 0, skipped: { no_form: 1, invalid: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/community\.example|https?:\/\//);
  });

  it("filters raw imports before cursoring, then resumes after only eligible Discourse ids", () => {
    const nonDiscourse = candidate({ id: "candidate-001", analysis: { pageTitle: "WordPress", registrationMap: { registrationUrl } } });
    const first = candidate({ id: "candidate-010" });
    const second = candidate({ id: "candidate-020" });
    const initial = planDiscourseContractBackfill([nonDiscourse, second, first], { maxCandidates: 1 });
    expect(initial).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    expect(initial.planned.map((entry) => entry.candidateId)).toEqual(["candidate-010"]);

    const resumed = planDiscourseContractBackfill([nonDiscourse, second, first], { cursor: initial.nextCursor ?? undefined, maxCandidates: 25 });
    expect(resumed).toMatchObject({ eligible: 2, remainingEligible: 1, nextCursor: "candidate-020", completeAfterPlan: true });
    expect(resumed.planned.map((entry) => entry.candidateId)).toEqual(["candidate-020"]);
  });

  it("merges only the exact facts required by the existing Discourse adapter", () => {
    const preparation = prepareDiscourseContractBackfillCandidate(candidate())!;
    const contract = buildDiscourseStandardRegistrationContract(preparation, observation(), NOW)!;
    const merged = mergeDiscourseStandardRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl,
      fields: { email: { source: "detected" }, username: { source: "detected" }, password: { source: "detected" } },
      submit: { selector: "button#create-account" },
      extendedRegistration: { kind: "discourse_standard_signup_v1" }
    });
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual({ url: observation().publicProfileExampleUrl, evidence: "discourse public profile surface observed" });
    expect(mergeDiscourseStandardRegistrationContract({ registrationMap: { extendedRegistration: { kind: "other" } } }, contract)).toBeNull();
  });
});
