import { describe, expect, it } from "vitest";
import {
  advanceBbpressContractBackfillState,
  buildBbpressStockRegistrationContract,
  classifyBbpressRegistrationObservation,
  mergeBbpressStockRegistrationContract,
  planBbpressContractBackfill,
  prepareBbpressContractBackfillCandidate
} from "./bbpress-registration-contract-backfill";

const NOW = new Date("2026-07-18T11:00:00.000Z");
const registrationUrl = "https://forum.example/wp-login.php?action=register";
const profileUrl = "https://forum.example/forums/users/existing-member/";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-010",
    domain: "forum.example",
    url: profileUrl,
    status: "added",
    updatedAt: NOW,
    analysis: {
      publicSurfaceCensus: { family: "wordpress_bbpress", fingerprint: "public_surface_census:v1:wordpress_bbpress:bbpress_profile" },
      pageTitle: "WordPress bbPress Forums",
      registrationMap: {
        registrationUrl,
        fields: {},
        discoveredEntryLinks: [{ url: profileUrl, evidence: "public example" }]
      }
    },
    ...overrides
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formActionUrl: registrationUrl,
    usernameCount: 1,
    emailCount: 1,
    submitCount: 1,
    passwordCount: 0,
    unsupportedVisibleClipAount: 0,
    captchaOrBotDetected: false,
    publicProfileExampleUrl: profileUrl,
    publicProfileFinalUrl: profileUrl,
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("bbPress GET-only registration contract backfill", () => {
  it("prepares only added WordPress+bbPress candidates with a stock same-origin route", () => {
    expect(prepareBbpressContractBackfillCandidate(candidate())).toMatchObject({ registrationUrl, publicProfileExampleUrl: profileUrl });
    expect(prepareBbpressContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareBbpressContractBackfillCandidate(candidate({ status: "testing" }), { allowTestingStatus: true })).toMatchObject({ registrationUrl });
    expect(prepareBbpressContractBackfillCandidate(candidate({ url: "https://forum.example/", analysis: { pageTitle: "WordPress", registrationMap: { registrationUrl } } }))).toBeNull();
    expect(prepareBbpressContractBackfillCandidate(candidate({ analysis: { publicSurfaceCensus: { family: "wordpress_bbpress" }, registrationProbe: {}, registrationMap: { registrationUrl } } }))).toBeNull();
  });

  it("derives only the root stock registration route when the imported bbPress profile has no route", () => {
    const prepared = prepareBbpressContractBackfillCandidate(candidate({
      analysis: { publicSurfaceCensus: { family: "wordpress_bbpress" }, registrationMap: { discoveredEntryLinks: [{ url: profileUrl }] } }
    }));
    expect(prepared).toMatchObject({ registrationUrl });
  });

  it("builds an isolated contract only after a fresh exact form and public bbPress profile", () => {
    const preparation = prepareBbpressContractBackfillCandidate(candidate())!;
    expect(buildBbpressStockRegistrationContract(preparation, observation(), NOW)).toMatchObject({
      kind: "bbpress_wordpress_stock_registration_v1",
      formSelector: "form#registerform[name='registerform']",
      publicProfileExampleUrl: profileUrl
    });
  });

  it("can relax only the public-profile proof for Sprint 500 persisted placement policy", () => {
    const preparation = prepareBbpressContractBackfillCandidate(candidate())!;
    const withoutProfile = observation({
      publicProfileExampleUrl: null,
      publicProfileFinalUrl: null,
      publicProfileHttpStatus: null,
      publicProfileMarkerDetected: false
    });
    expect(buildBbpressStockRegistrationContract(preparation, withoutProfile, NOW)).toBeNull();
    const contract = buildBbpressStockRegistrationContract(preparation, withoutProfile, NOW, {
      requirePublicProfile: false
    })!;
    expect(contract).toMatchObject({
      kind: "bbpress_wordpress_stock_registration_v1",
      publicProfileExampleUrl: null,
      publicProfileRequired: false
    });
    const merged = mergeBbpressStockRegistrationContract(preparation.analysis, contract) as any;
    expect(merged).toMatchObject({
      sprint500PersistedOnlyRegistration: {
        publicProfileRequired: false,
        policy: "persisted"
      },
      capabilities: { profileUrlDetected: false },
      registrationMap: {
        publicProfileRequired: false,
        publicProfileEvidence: "not_required_for_persisted_placement"
      }
    });
    expect(JSON.stringify(merged.registrationMap.discoveredEntryLinks)).not.toMatch(/null/);
  });

  it.each([
    ["captcha", observation({ captchaOrBotDetected: true })],
    ["additional control", observation({ unsupportedVisibleClipAount: 1 })],
    ["registration redirect", observation({ observedUrl: "https://forum.example/wp-login.php" })],
    ["wrong exact form", observation({ passwordCount: 1 })],
    ["profile missing", observation({ publicProfileFinalUrl: null })],
    ["login-wall profile", observation({ publicProfileMarkerDetected: false })],
    ["stale observation", observation({ observedAt: "2026-07-18T10:50:00.000Z" })]
  ])("fails closed for %s", (_reason, invalid) => {
    const preparation = prepareBbpressContractBackfillCandidate(candidate())!;
    expect(buildBbpressStockRegistrationContract(preparation, invalid as ReturnType<typeof observation>, NOW)).toBeNull();
  });

  it("plans only typed bbPress preparations before applying a resumable cursor", () => {
    const unrelated = candidate({ id: "candidate-001", url: "https://forum.example/", analysis: { pageTitle: "WordPress", registrationMap: { registrationUrl } } });
    const first = candidate({ id: "candidate-010" });
    const second = candidate({ id: "candidate-020" });
    const planned = planBbpressContractBackfill([second, unrelated, first], { maxCandidates: 1 });
    expect(planned).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    expect(planBbpressContractBackfill([second, unrelated, first], { cursor: planned.nextCursor ?? undefined, maxCandidates: 10 })).toMatchObject({ remainingEligible: 1, nextCursor: "candidate-020", completeAfterPlan: true });
    const preparation = prepareBbpressContractBackfillCandidate(candidate())!;
    expect(classifyBbpressRegistrationObservation(preparation, observation({ captchaOrBotDetected: true }), NOW)).toMatchObject({ reason: "captcha_or_bot" });
  });

  it("stores an isolated evidence record and does not make generic WordPress execution runnable", () => {
    const preparation = prepareBbpressContractBackfillCandidate(candidate())!;
    const contract = buildBbpressStockRegistrationContract(preparation, observation(), NOW)!;
    const merged = mergeBbpressStockRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      bbpressRegistration: { kind: "bbpress_wordpress_stock_registration_v1" },
      fields: { username: { source: "detected" }, email: { source: "detected" } }
    });
    expect(merged.registrationMap.extendedRegistration).toBeUndefined();
    expect(JSON.stringify(merged)).not.toMatch(/permission|credential|account.*created/i);
  });

  it("keeps resumable state aggregate-only", () => {
    const state = advanceBbpressContractBackfillState({
      previous: null, cursor: "candidate-010", processed: 2, observed: 1, persisted: 0,
      skipped: { no_exact_form: 1, public_profile_not_public: 1 }, errors: 0, completed: false, updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ processedCandidates: 2, observedCandidates: 1, skipped: { no_exact_form: 1, public_profile_not_public: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/example|https?:\/\//i);
  });
});
