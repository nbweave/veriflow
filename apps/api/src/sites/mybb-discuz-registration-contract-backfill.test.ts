import { describe, expect, it } from "vitest";
import {
  advanceMybbDiscuzContractBackfillState,
  buildMybbDiscuzBrowserRegistrationContract,
  classifyMybbDiscuzRegistrationObservation,
  mergeMybbDiscuzBrowserRegistrationContract,
  planMybbDiscuzContractBackfill,
  prepareMybbDiscuzContractBackfillCandidate
} from "./mybb-discuz-registration-contract-backfill";

const NOW = new Date("2026-07-18T14:00:00.000Z");

function mybbCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-010",
    domain: "forum.example",
    url: "https://forum.example/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: "MyBB forum",
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://forum.example/member.php?action=register",
        fields: {},
        discoveredEntryLinks: [{ url: "https://forum.example/member.php?action=profile&uid=42", evidence: "legacy public profile" }]
      }
    },
    ...overrides
  };
}

function discuzCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-020",
    domain: "community.example",
    url: "https://community.example/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      engine: "Discuz! X3",
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://community.example/member.php?mod=register",
        fields: {
          username: { selector: "input[name='username']", source: "detected" },
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" }
        },
        discoveredEntryLinks: [{ url: "https://community.example/home.php?mod=space&uid=42", evidence: "linkbuilding_workbook_public_example" }]
      }
    },
    ...overrides
  };
}

function mybbObservation(overrides: Record<string, unknown> = {}) {
  return {
    family: "mybb" as const,
    observedUrl: "https://forum.example/member.php?action=register",
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: null,
    formName: null,
    formActionUrl: "https://forum.example/member.php",
    formMethod: "post",
    mybbActionRegisterCount: 1,
    mybbAgreeSubmitCount: 1,
    usernameCount: 0,
    emailCount: 0,
    passwordCount: 0,
    passwordConfirmationCount: 0,
    submitCount: 0,
    securityQuestionCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha: "none" as const,
    emailSelector: null,
    passwordSelector: null,
    passwordConfirmationSelector: null,
    usernameSelector: null,
    publicProfileExampleUrl: "https://forum.example/member.php?action=profile&uid=42",
    publicProfileFinalUrl: "https://forum.example/member.php?action=profile&uid=42",
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

function discuzObservation(overrides: Record<string, unknown> = {}) {
  return {
    family: "discuz" as const,
    observedUrl: "https://community.example/member.php?mod=register",
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: "registerform",
    formName: "register",
    formActionUrl: "https://community.example/member.php?mod=register",
    formMethod: "post",
    mybbActionRegisterCount: 0,
    mybbAgreeSubmitCount: 0,
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    submitCount: 1,
    securityQuestionCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha: "discuz_image" as const,
    emailSelector: "input[name='email']",
    passwordSelector: "input[name='password']",
    passwordConfirmationSelector: "input[name='password2']",
    usernameSelector: "input[name='username']",
    publicProfileExampleUrl: "https://community.example/home.php?mod=space&uid=42",
    publicProfileFinalUrl: "https://community.example/home.php?mod=space&uid=42",
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("MyBB/Discuz GET-only registration-contract backfill", () => {
  it("prepares only marked added family rows and requires detected Discuz dynamic names", () => {
    expect(prepareMybbDiscuzContractBackfillCandidate(mybbCandidate())).toMatchObject({ family: "mybb" });
    expect(prepareMybbDiscuzContractBackfillCandidate(discuzCandidate())).toMatchObject({ family: "discuz" });
    expect(prepareMybbDiscuzContractBackfillCandidate(mybbCandidate({ status: "testing" }))).toBeNull();
    expect(prepareMybbDiscuzContractBackfillCandidate(discuzCandidate({ analysis: { engine: "Discuz", registrationMap: { mode: "registration", registrationUrl: "https://community.example/member.php?mod=register", fields: { email: { selector: "input[name='email']", source: "draft" } } } } }))).toBeNull();
  });

  it("builds the existing MyBB agreement contract only after public profile proof", () => {
    const preparation = prepareMybbDiscuzContractBackfillCandidate(mybbCandidate())!;
    expect(buildMybbDiscuzBrowserRegistrationContract(preparation, mybbObservation(), NOW)).toMatchObject({
      kind: "mybb_standard_image_captcha_v1",
      agreementActionUrl: "https://forum.example/member.php",
      publicProfileExampleUrl: "https://forum.example/member.php?action=profile&uid=42"
    });
  });

  it("builds Discuz only from static detected names, exact form, supported image captcha, and public profile", () => {
    const preparation = prepareMybbDiscuzContractBackfillCandidate(discuzCandidate())!;
    expect(buildMybbDiscuzBrowserRegistrationContract(preparation, discuzObservation(), NOW)).toMatchObject({
      kind: "discuz_image_captcha_v1",
      captcha: "discuz_image",
      emailSelector: "input[name='email']"
    });
  });

  it.each([
    ["token captcha", discuzObservation({ captcha: "other" }), "captcha_or_bot"],
    ["security question", discuzObservation({ securityQuestionCount: 1 }), "unsupported_required_controls"],
    ["unexpected dynamic selector", discuzObservation({ emailSelector: "input[name='other']" }), "no_exact_form"],
    ["closed profile", mybbObservation({ publicProfileMarkerDetected: false }), "public_profile_not_public"],
    ["redirect", mybbObservation({ observedUrl: "https://forum.example/member.php?action=login" }), "redirect_non_registration"],
    ["stale", mybbObservation({ observedAt: "2026-07-18T13:54:59.000Z" }), "stale_observation"]
  ])("fails closed for %s", (_label, observation, reason) => {
    const preparation = observation.family === "mybb"
      ? prepareMybbDiscuzContractBackfillCandidate(mybbCandidate())!
      : prepareMybbDiscuzContractBackfillCandidate(discuzCandidate())!;
    expect(classifyMybbDiscuzRegistrationObservation(preparation, observation as ReturnType<typeof mybbObservation>, NOW)).toMatchObject({ contract: null, reason });
  });

  it("merges only exact maps and the already checked anonymous profile preflight", () => {
    const mybbPreparation = prepareMybbDiscuzContractBackfillCandidate(mybbCandidate())!;
    const mybb = mergeMybbDiscuzBrowserRegistrationContract(mybbPreparation.analysis, buildMybbDiscuzBrowserRegistrationContract(mybbPreparation, mybbObservation(), NOW)!) as any;
    expect(mybb.registrationMap.extendedRegistration).toMatchObject({ kind: "mybb_standard_image_captcha_v1", agreementRequired: true });
    expect(mybb.anonymousForumPublicProfilePreflight).toMatchObject({ family: "mybb", status: "public" });

    const discuzPreparation = prepareMybbDiscuzContractBackfillCandidate(discuzCandidate())!;
    const discuz = mergeMybbDiscuzBrowserRegistrationContract(discuzPreparation.analysis, buildMybbDiscuzBrowserRegistrationContract(discuzPreparation, discuzObservation(), NOW)!) as any;
    expect(discuz.registrationMap).toMatchObject({ submit: { selector: "button[name='regsubmit']" }, observedMybbDiscuzRegistration: { kind: "discuz_image_captcha_v1" } });
    expect(discuz.anonymousForumPublicProfilePreflight).toMatchObject({ family: "discuz", status: "public" });
    expect(discuz.registrationMap.discoveredEntryLinks).toContainEqual({ url: "https://community.example/home.php?mod=space&uid=42", evidence: "linkbuilding_workbook_public_example" });
  });

  it("filters before cursoring and persists only aggregate state", () => {
    const other = mybbCandidate({ id: "candidate-001", analysis: { pageTitle: "Other", registrationMap: { mode: "registration", registrationUrl: "https://forum.example/member.php?action=register" } } });
    const first = mybbCandidate();
    const second = discuzCandidate();
    const plan = planMybbDiscuzContractBackfill([second, other, first], { maxCandidates: 1 });
    expect(plan).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    const state = advanceMybbDiscuzContractBackfillState({ previous: null, cursor: "candidate-010", processed: 2, observed: 1, persisted: 0, skipped: { no_exact_form: 1, invalid: 1 }, errors: 0, completed: false, updatedAt: NOW.toISOString() });
    expect(JSON.stringify(state)).not.toMatch(/forum\.example|https?:\/\//);
  });
});
