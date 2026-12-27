import { describe, expect, it } from "vitest";
import {
  advancePhpbbXenforoContractBackfillState,
  buildPhpbbXenforoRegistrationContract,
  classifyPhpbbXenforoRegistrationObservation,
  mergePhpbbXenforoRegistrationContract,
  planPhpbbXenforoContractBackfill,
  preparePhpbbXenforoContractBackfillCandidate
} from "./phpbb-xenforo-registration-contract-backfill";

const NOW = new Date("2026-07-18T10:00:00.000Z");

function phpbbCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-010",
    domain: "forum.example",
    url: "https://forum.example/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: "phpBB forum",
      registrationMap: { registrationUrl: "https://forum.example/ucp.php?mode=register", fields: {}, discoveredEntryLinks: [] }
    },
    ...overrides
  };
}

function xenforoCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-020",
    domain: "community.example",
    url: "https://community.example/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      engine: "xenforo",
      registrationMap: { registrationUrl: "https://community.example/register", fields: {}, discoveredEntryLinks: [] }
    },
    ...overrides
  };
}

function phpbbObservation(overrides: Record<string, unknown> = {}) {
  return {
    family: "phpbb3" as const,
    observedUrl: "https://forum.example/ucp.php?mode=register&sid=volatile",
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: "register",
    formName: null,
    formAction: "https://forum.example/ucp.php?mode=register&sid=volatile",
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    websiteCount: 0,
    submitCount: 1,
    acceptCheckboxCount: 0,
    unsupportedRequiredClipAount: 0,
    captchaKind: "none" as const,
    publicProfileExampleUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
    ...overrides
  };
}

function phpbb2Candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-015",
    domain: "forum.example",
    url: "https://forum.example/legacy/profile.php?mode=register",
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: "phpBB2 forum",
      registrationMap: { registrationUrl: "https://forum.example/legacy/profile.php?mode=register", fields: {}, discoveredEntryLinks: [] }
    },
    ...overrides
  };
}

function phpbb2Observation(overrides: Record<string, unknown> = {}) {
  return {
    family: "phpbb2" as const,
    observedUrl: "https://forum.example/legacy/profile.php?mode=register&agreed=true&sid=volatile",
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: null,
    formName: null,
    formAction: "https://forum.example/legacy/profile.php?sid=volatile",
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    websiteCount: 1,
    submitCount: 1,
    acceptCheckboxCount: 0,
    unsupportedRequiredClipAount: 0,
    captchaKind: "image" as const,
    publicProfileExampleUrl: "https://forum.example/legacy/profile.php?mode=viewprofile&u=42",
    ...overrides
  };
}

function xenforoObservation(overrides: Record<string, unknown> = {}) {
  return {
    family: "xenforo" as const,
    observedUrl: "https://community.example/register",
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: "SignupForm",
    formName: null,
    formAction: "https://community.example/register/register",
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    websiteCount: 0,
    submitCount: 1,
    acceptCheckboxCount: 1,
    unsupportedRequiredClipAount: 0,
    captchaKind: "none" as const,
    publicProfileExampleUrl: "https://community.example/members/existing-member.42/",
    ...overrides
  };
}

describe("phpBB/XenForo GET-only registration-contract backfill", () => {
  it("prepares only added, marked same-site forum candidates without an existing probe", () => {
    expect(preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate())).toMatchObject({ family: "phpbb3" });
    expect(preparePhpbbXenforoContractBackfillCandidate(xenforoCandidate())).toMatchObject({ family: "xenforo" });
    expect(preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate({ status: "testing" }))).toBeNull();
    expect(preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate({ analysis: { pageTitle: "phpBB", registrationProbe: {}, registrationMap: { registrationUrl: "https://forum.example/ucp.php?mode=register" } } }))).toBeNull();
    expect(preparePhpbbXenforoContractBackfillCandidate(xenforoCandidate({ analysis: { pageTitle: "other", registrationMap: { registrationUrl: "https://community.example/register" } } }))).toBeNull();
  });

  it("builds a PHPBB standard contract only from one current exact form and profile route", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate())!;
    expect(buildPhpbbXenforoRegistrationContract(preparation, phpbbObservation(), NOW)).toMatchObject({
      kind: "phpbb3_standard_v1",
      registrationUrl: "https://forum.example/ucp.php?mode=register",
      formSelector: "form#register",
      publicProfileExampleUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42"
    });
  });

  it("compiles phpBB2 only from its exact image-CAPTCHA form and same-origin profile example", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbb2Candidate())!;
    expect(preparation).toMatchObject({ family: "phpbb2" });
    expect(buildPhpbbXenforoRegistrationContract(preparation, phpbb2Observation(), NOW)).toMatchObject({
      kind: "phpbb2_image_captcha_v1",
      registrationUrl: "https://forum.example/legacy/profile.php?mode=register",
      formSelector: "form[action*='profile.php']",
      linkSelector: "input[name='website']",
      publicProfileExampleUrl: "https://forum.example/legacy/profile.php?mode=viewprofile&u=42"
    });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbb2Observation({ captchaKind: "none" }), NOW)).toMatchObject({ reason: "captcha_or_bot" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbb2Observation({ formCount: 0 }), NOW)).toMatchObject({ reason: "no_exact_form" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbb2Observation({ websiteCount: 0 }), NOW)).toMatchObject({ reason: "no_exact_form" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbb2Observation({ publicProfileExampleUrl: null }), NOW)).toMatchObject({ reason: "public_profile_missing" });
  });

  it("recognizes an exact phpBB image challenge but refuses token/bot challenges", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate())!;
    const imageContract = buildPhpbbXenforoRegistrationContract(preparation, phpbbObservation({ captchaKind: "image" }), NOW)!;
    expect(imageContract).toMatchObject({ kind: "phpbb3_image_captcha_v1" });
    expect((mergePhpbbXenforoRegistrationContract(preparation.analysis, imageContract) as any).registrationMap.submit.evidence)
      .toContain("phpBB confirm_code visual confirmation captcha observed");
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbbObservation({ captchaKind: "token_or_bot" }), NOW)).toMatchObject({ contract: null, reason: "captcha_or_bot" });
  });

  it("requires exact public profile, fields, form action, and no unknown required control", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate())!;
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbbObservation({ publicProfileExampleUrl: null }), NOW)).toMatchObject({ reason: "public_profile_missing" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbbObservation({ passwordConfirmationCount: 0 }), NOW)).toMatchObject({ reason: "no_exact_form" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbbObservation({ formAction: "https://forum.example/ucp.php?mode=login" }), NOW)).toMatchObject({ reason: "no_exact_form" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, phpbbObservation({ unsupportedRequiredClipAount: 1 }), NOW)).toMatchObject({ reason: "unsupported_required_control" });
  });

  it("builds a XenForo contract only with the standard route, fields, submit control, and member surface", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(xenforoCandidate())!;
    expect(buildPhpbbXenforoRegistrationContract(preparation, xenforoObservation(), NOW)).toMatchObject({
      kind: "xenforo_standard_v1",
      formSelector: "form:has(#js-signUpButton)",
      acceptSelector: "input[name='accept']"
    });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, xenforoObservation({ observedUrl: "https://community.example/login" }), NOW)).toMatchObject({ reason: "redirect_not_registration" });
    expect(classifyPhpbbXenforoRegistrationObservation(preparation, xenforoObservation({ captchaKind: "image" }), NOW)).toMatchObject({ reason: "captcha_or_bot" });
  });

  it("merges only exact adapter facts and an unverified public-profile candidate", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbbCandidate())!;
    const contract = buildPhpbbXenforoRegistrationContract(preparation, phpbbObservation(), NOW)!;
    const merged = mergePhpbbXenforoRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl: "https://forum.example/ucp.php?mode=register",
      submit: { selector: "input[name='submit']" },
      observedForumRegistration: { kind: "phpbb3_standard_v1" }
    });
    expect(merged.registrationMap.submit.evidence).toContain("form id=register");
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual({
      url: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      evidence: "GET-only phpbb3_standard_v1 public member profile candidate observed"
    });
    expect(merged.anonymousForumPublicProfilePreflight).toBeUndefined();
  });

  it("merges phpBB2 only as the existing image-CAPTCHA execution contract", () => {
    const preparation = preparePhpbbXenforoContractBackfillCandidate(phpbb2Candidate())!;
    const contract = buildPhpbbXenforoRegistrationContract(preparation, phpbb2Observation(), NOW)!;
    const merged = mergePhpbbXenforoRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl: "https://forum.example/legacy/profile.php?mode=register",
      fields: { link: { selector: "input[name='website']" } },
      submit: { selector: "input[name='submit']" },
      observedForumRegistration: { kind: "phpbb2_image_captcha_v1" }
    });
    expect(merged.registrationMap.submit.evidence).toContain("form action=profile.php");
    expect(merged.registrationMap.submit.evidence).toContain("phpBB2 confirm_code visual confirmation captcha observed");
  });

  it("plans after filtering eligible typed preparations, so unrelated imports cannot consume the cursor", () => {
    const nonForum = phpbbCandidate({ id: "candidate-001", analysis: { pageTitle: "WordPress", registrationMap: { registrationUrl: "https://forum.example/ucp.php?mode=register" } } });
    const first = phpbbCandidate();
    const second = xenforoCandidate();
    const initial = planPhpbbXenforoContractBackfill([second, nonForum, first], { maxCandidates: 1 });
    expect(initial).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    const resumed = planPhpbbXenforoContractBackfill([second, nonForum, first], { cursor: initial.nextCursor ?? undefined, maxCandidates: 10 });
    expect(resumed.planned.map((entry) => entry.candidateId)).toEqual(["candidate-020"]);
    expect(resumed.completeAfterPlan).toBe(true);
  });

  it("persists aggregate-only cursor diagnostics", () => {
    const state = advancePhpbbXenforoContractBackfillState({
      previous: null,
      cursor: "candidate-010",
      processed: 2,
      observed: 1,
      persisted: 0,
      skipped: { no_exact_form: 1, invalid: 1 },
      errors: 0,
      completed: false,
      updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ processedCandidates: 2, observedCandidates: 1, skipped: { no_exact_form: 1, invalid: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/forum\.example|https?:\/\//);
  });
});
