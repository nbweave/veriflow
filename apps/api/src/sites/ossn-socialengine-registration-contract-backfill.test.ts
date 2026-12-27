import { describe, expect, it } from "vitest";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import {
  advanceOssnSocialEngineContractBackfillState,
  classifyOssnSocialEngineRegistrationObservation,
  mergeOssnSocialEngineBrowserContract,
  planOssnSocialEngineContractBackfill,
  prepareOssnSocialEngineContractBackfillCandidate,
  readOssnSocialEngineContractBackfillOptions,
  type OssnSocialEngineContractBackfillCandidate,
  type OssnSocialEngineRegistrationObservation
} from "./ossn-socialengine-registration-contract-backfill";

const NOW = new Date("2026-07-18T13:00:00.000Z");

function candidate(
  family: "ossn" | "socialportala_socialengine",
  id: string = family,
  overrides: Partial<OssnSocialEngineContractBackfillCandidate> = {}
): OssnSocialEngineContractBackfillCandidate {
  const host = family === "ossn" ? `${id}.example` : "social-fixture-a.example";
  const registrationUrl = family === "ossn" ? `https://${host}/chat/` : `https://${host}/`;
  const profileUrl = family === "ossn" ? `https://${host}/chat/u/alice` : "https://social-fixture-a.example/profile/alice";
  return {
    id, domain: host, url: `https://${host}/`, status: "added", updatedAt: NOW,
    analysis: {
      engine: family === "ossn" ? "ossn" : "socialengine",
      capabilities: { captchaDetected: false, botChallengeDetected: false },
      registrationMap: { mode: "registration", registrationUrl, fields: {}, discoveredEntryLinks: [{ url: profileUrl, evidence: "linkbuilding_workbook_public_example" }], blockers: [] }
    },
    ...overrides
  };
}

function observation(
  family: "ossn" | "socialportala_socialengine",
  overrides: Partial<OssnSocialEngineRegistrationObservation> = {}
): OssnSocialEngineRegistrationObservation {
  const prepared = prepareOssnSocialEngineContractBackfillCandidate(candidate(family))!;
  const ossn = family === "ossn";
  return {
    family, observedUrl: prepared.registrationUrl, observedAt: NOW.toISOString(), formCount: 1, formMethod: "post",
    formActionAttribute: ossn ? "/chat/action/user/register" : "/signup",
    formActionUrl: ossn ? "https://ossn.example/chat/action/user/register" : "https://social-fixture-a.example/signup",
    firstNameCount: ossn ? 1 : 0, lastNameCount: ossn ? 1 : 0, emailCount: 1, emailConfirmationCount: ossn ? 1 : 0,
    usernameCount: 1, passwordCount: 1, passwordConfirmationCount: ossn ? 0 : 1, birthdateReadonlyCount: ossn ? 1 : 0,
    genderMaleCount: ossn ? 1 : 0, genderFemaleCount: ossn ? 1 : 0, gdprTermsCount: 0, timezoneCount: ossn ? 0 : 1,
    termsCount: ossn ? 0 : 1, optionalNameCount: ossn ? 0 : 1, submitCount: 1,
    submitSelector: ossn ? "#ossn-submit-button" : "button#submit[name='submit']",
    requiredCheckboxCount: ossn ? 0 : 1, unsupportedRequiredClipAount: 0, captchaDetected: false, botChallengeDetected: false,
    publicProfileExampleUrl: prepared.publicProfileExampleUrl, publicProfileFinalUrl: prepared.publicProfileExampleUrl,
    publicProfileHttpStatus: 200, publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("OSSN and existing SocialPortalA SocialEngine GET-only backfill", () => {
  it.each(["ossn", "socialportala_socialengine"] as const)("selects only named %s family markers", (family) => {
    expect(prepareOssnSocialEngineContractBackfillCandidate(candidate(family))).toMatchObject({ family });
    expect(prepareOssnSocialEngineContractBackfillCandidate(candidate(family, "testing", { status: "testing" }))).toBeNull();
    expect(prepareOssnSocialEngineContractBackfillCandidate(candidate(family, "testing-allowed", { status: "testing" }), { allowTestingStatus: true })).toMatchObject({ family });
    expect(prepareOssnSocialEngineContractBackfillCandidate(candidate(family, "wrong", {
      analysis: { engine: "wordpress", registrationMap: { mode: "registration", registrationUrl: "https://wrong.example/" } }
    }))).toBeNull();
  });

  it("does not turn a generic SocialEngine marker into a new adapter for another host", () => {
    expect(prepareOssnSocialEngineContractBackfillCandidate(candidate("socialportala_socialengine", "other", {
      domain: "other.example", url: "https://other.example/",
      analysis: { engine: "socialengine", registrationMap: { mode: "registration", registrationUrl: "https://other.example/signup" } }
    }))).toBeNull();
  });

  it.each(["ossn", "socialportala_socialengine"] as const)("builds a fresh exact %s contract", (family) => {
    const prepared = prepareOssnSocialEngineContractBackfillCandidate(candidate(family))!;
    expect(classifyOssnSocialEngineRegistrationObservation(prepared, observation(family), NOW)).toMatchObject({
      reason: null, contract: { kind: "ossn_socialengine_browser_registration_v1", family }
    });
  });

  it("merges OSSN into the existing exact OSSN adapter contract", () => {
    const prepared = prepareOssnSocialEngineContractBackfillCandidate(candidate("ossn"))!;
    const contract = classifyOssnSocialEngineRegistrationObservation(prepared, observation("ossn"), NOW).contract!;
    const merged = mergeOssnSocialEngineBrowserContract(prepared.analysis, contract)! as any;
    expect(merged.registrationMap).toMatchObject({
      fields: { username: { selector: "input[name='firstname']", source: "detected" }, password: { selector: "input[name='password']", source: "detected" } },
      submit: { selector: "#ossn-submit-button", evidence: expect.arrayContaining(["form id=ossn-home-signup", `form action=${contract.registrationActionUrl}`]) },
      extendedRegistration: { kind: "ossn_standard_v1", registrationActionUrl: contract.registrationActionUrl }
    });
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "ossn_standard_registration_v1" });
  });

  it("merges only the existing host-locked SocialPortalA adapter", () => {
    const prepared = prepareOssnSocialEngineContractBackfillCandidate(candidate("socialportala_socialengine"))!;
    const contract = classifyOssnSocialEngineRegistrationObservation(prepared, observation("socialportala_socialengine"), NOW).contract!;
    const merged = mergeOssnSocialEngineBrowserContract(prepared.analysis, contract)! as any;
    expect(merged.registrationMap).toMatchObject({ registrationUrl: "https://social-fixture-a.example/signup", fields: { email: { selector: "input[type='email']", source: "detected" }, password: { selector: "input[name='password']", source: "detected" } } });
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "socialportala_socialengine_dynamic_email_v1" });
  });

  it.each([
    ["stale", observation("ossn", { observedAt: "2026-07-18T12:50:00.000Z" }), "stale_observation"],
    ["redirect", observation("ossn", { observedUrl: "https://ossn.example/chat/login" }), "redirect_non_registration"],
    ["missing field", observation("ossn", { emailConfirmationCount: 0 }), "no_exact_form"],
    ["captcha", observation("socialportala_socialengine", { captchaDetected: true }), "captcha_or_bot"],
    ["unknown control", observation("socialportala_socialengine", { unsupportedRequiredClipAount: 1 }), "unsupported_required_controls"],
    ["profile wall", observation("ossn", { publicProfileHttpStatus: 403, publicProfileMarkerDetected: false }), "public_profile_not_public"]
  ] as const)("fails closed for %s", (_name, observed, reason) => {
    const prepared = prepareOssnSocialEngineContractBackfillCandidate(candidate(observed.family))!;
    expect(classifyOssnSocialEngineRegistrationObservation(prepared, observed, NOW)).toMatchObject({ contract: null, reason });
  });

  it("cursors after typed selection and persists aggregate-only counters", () => {
    const nonFamily = candidate("ossn", "a-non", { analysis: { engine: "wordpress", registrationMap: { mode: "registration", registrationUrl: "https://a-non.example/" } } });
    const first = candidate("ossn", "b-first");
    const second = candidate("socialportala_socialengine", "c-second");
    const firstPlan = planOssnSocialEngineContractBackfill([second, nonFamily, first], { maxCandidates: 1 });
    expect(firstPlan).toMatchObject({ eligible: 2, nextCursor: "b-first", completeAfterPlan: false });
    expect(planOssnSocialEngineContractBackfill([second, nonFamily, first], { cursor: firstPlan.nextCursor ?? undefined, maxCandidates: 10 }).planned.map((entry) => entry.candidateId)).toEqual(["c-second"]);
    const state = advanceOssnSocialEngineContractBackfillState({ previous: null, cursor: "b-first", processed: 1, observed: 1, persisted: 0, skipped: { no_exact_form: 1 }, errors: 0, completed: false, updatedAt: NOW.toISOString() });
    expect(JSON.stringify(state)).not.toMatch(/example|https?:\/\//i);
  });

  it("is opt-in and bounded", () => {
    expect(readOssnSocialEngineContractBackfillOptions({}, "/tmp/state.json")).toMatchObject({ execute: false, maxCandidates: 25, concurrency: 1 });
    expect(readOssnSocialEngineContractBackfillOptions({ OSSN_SOCIALENGINE_CONTRACT_BACKFILL_EXECUTE: "1" }, "/tmp/state.json").execute).toBe(false);
    expect(() => readOssnSocialEngineContractBackfillOptions({ OSSN_SOCIALENGINE_CONTRACT_BACKFILL_MAX_CANDIDATES: "101" }, "/tmp/state.json")).toThrow("1 to 100");
  });
});
