import { describe, expect, it } from "vitest";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import {
  advanceSmfDleContractBackfillState,
  classifySmfDleRegistrationObservation,
  mergeSmfDleBrowserRegistrationContract,
  planSmfDleContractBackfill,
  prepareSmfDleContractBackfillCandidate,
  readSmfDleContractBackfillOptions,
  type SmfDleContractBackfillCandidate,
  type SmfDleRegistrationObservation
} from "./smf-dle-registration-contract-backfill";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function candidate(
  family: "smf" | "dle",
  id = `${family}-candidate`,
  overrides: Partial<SmfDleContractBackfillCandidate> = {}
): SmfDleContractBackfillCandidate {
  const host = `${id}.example`;
  const registrationUrl = family === "smf"
    ? `https://${host}/forum/index.php?action=register`
    : `https://${host}/index.php?do=register`;
  const profileUrl = family === "smf"
    ? `https://${host}/forum/index.php?action=profile;u=42`
    : `https://${host}/user/example/`;
  return {
    id,
    domain: host,
    url: `https://${host}/`,
    status: "added",
    updatedAt: NOW,
    analysis: {
      engine: family === "smf" ? "smf" : "datalife_engine",
      capabilities: { captchaDetected: false, botChallengeDetected: false },
      registrationMap: {
        mode: "registration",
        registrationUrl,
        fields: {},
        discoveredEntryLinks: [{ url: profileUrl, evidence: "linkbuilding_workbook_public_example" }],
        blockers: []
      }
    },
    ...overrides
  };
}

function observation(
  family: "smf" | "dle",
  overrides: Partial<SmfDleRegistrationObservation> = {}
): SmfDleRegistrationObservation {
  const base = candidate(family);
  const registrationUrl = (base.analysis as any).registrationMap.registrationUrl;
  const profileUrl = (base.analysis as any).registrationMap.discoveredEntryLinks[0].url;
  return {
    family,
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formActionUrl: family === "smf"
      ? registrationUrl.replace("action=register", "action=register2")
      : registrationUrl,
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    submitCount: 1,
    submitSelector: family === "smf" ? "input[name='regSubmit']" : "button[name='submit']",
    requiredCheckboxCount: 0,
    unsupportedRequiredClipAount: 0,
    captcha: family === "dle" ? "dle_image" : "none",
    botChallengeDetected: false,
    publicProfileExampleUrl: profileUrl,
    publicProfileFinalUrl: profileUrl,
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("SMF/DLE GET-only registration contract backfill", () => {
  it.each(["smf", "dle"] as const)("selects only observed %s family candidates with an exact route", (family) => {
    expect(prepareSmfDleContractBackfillCandidate(candidate(family))).toMatchObject({ family });
    expect(prepareSmfDleContractBackfillCandidate(candidate(family, "not-added", { status: "testing" }))).toBeNull();
    expect(prepareSmfDleContractBackfillCandidate(candidate(family, "testing", { status: "testing" }), { allowTestingStatus: true })).toMatchObject({ family });
    expect(prepareSmfDleContractBackfillCandidate(candidate(family, "ambiguous", {
      analysis: { engine: "smf", registrationMap: { mode: "registration", registrationUrl: "https://ambiguous.example/index.php?do=register" } }
    }))).toBeNull();
    expect(prepareSmfDleContractBackfillCandidate(candidate(family, "previous", {
      analysis: { ...(candidate(family).analysis as object), registrationProbe: { status: "failed" } }
    }))).toBeNull();
  });

  it.each(["smf", "dle"] as const)("creates an exact %s contract from a fresh browser observation", (family) => {
    const prepared = prepareSmfDleContractBackfillCandidate(candidate(family))!;
    const result = classifySmfDleRegistrationObservation(prepared, observation(family), NOW);
    expect(result.reason).toBeNull();
    expect(result.contract).toMatchObject({
      kind: "smf_dle_browser_registration_v1",
      family,
      formSelector: "form#registration[name='registration']"
    });
  });

  it("merges SMF observations into the existing exact adapter shape and public-profile gate", () => {
    const prepared = prepareSmfDleContractBackfillCandidate(candidate("smf"))!;
    const contract = classifySmfDleRegistrationObservation(prepared, observation("smf"), NOW).contract!;
    const merged = mergeSmfDleBrowserRegistrationContract(prepared.analysis, contract)! as any;

    expect(merged.registrationMap).toMatchObject({
      registrationUrl: prepared.registrationUrl,
      fields: {
        username: { selector: "input[name='user']", source: "detected" },
        password: { selector: "input[name='passwrd1']", source: "detected" },
        passwordConfirmation: { selector: "input[name='passwrd2']", source: "detected" }
      },
      submit: { selector: "input[name='regSubmit']", evidence: expect.arrayContaining(["form id=registration", "form name=registration"]) }
    });
    expect(merged.anonymousForumPublicProfilePreflight).toMatchObject({ family: "smf", status: "public" });
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "smf_standard_v1" });
  });

  it("replaces stale SMF action evidence rather than retaining an ambiguous second action", () => {
    const source = candidate("smf", "smf-stale-action");
    (source.analysis as any).registrationMap.submit = {
      selector: "input[name='regSubmit']",
      evidence: ["form action=https://smf-stale-action.example/forum/index.php?action=wrong"]
    };
    const prepared = prepareSmfDleContractBackfillCandidate(source)!;
    const contract = classifySmfDleRegistrationObservation(prepared, observation("smf", {
      observedUrl: prepared.registrationUrl,
      formActionUrl: prepared.registrationUrl.replace("action=register", "action=register2"),
      publicProfileExampleUrl: prepared.publicProfileExampleUrl,
      publicProfileFinalUrl: prepared.publicProfileExampleUrl
    }), NOW).contract!;
    const merged = mergeSmfDleBrowserRegistrationContract(prepared.analysis, contract)! as any;
    expect(merged.registrationMap.submit.evidence.filter((value: string) => /^form action=/.test(value))).toEqual([
      `form action=${contract.formActionUrl}`
    ]);
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "smf_standard_v1" });
  });

  it("merges DLE observations into the existing image-CAPTCHA adapter shape without invoking a solver", () => {
    const prepared = prepareSmfDleContractBackfillCandidate(candidate("dle"))!;
    const contract = classifySmfDleRegistrationObservation(prepared, observation("dle"), NOW).contract!;
    const merged = mergeSmfDleBrowserRegistrationContract(prepared.analysis, contract)! as any;

    expect(merged.registrationMap).toMatchObject({
      fields: { username: { selector: "input[name='name']", source: "detected" } },
      submit: { selector: "button[name='submit']", evidence: expect.arrayContaining(["form id=registration", "form name=registration"]) },
      familyBrowserContract: { family: "dle", captcha: "dle_image" }
    });
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "dle_image_captcha_v1" });
  });

  it.each([
    ["stale", observation("smf", { observedAt: "2026-07-18T11:50:00.000Z" }), "stale_observation"],
    ["redirect", observation("smf", { observedUrl: "https://smf-candidate.example/forum/index.php?action=login" }), "redirect_non_registration"],
    ["missing field", observation("smf", { emailCount: 0 }), "no_exact_form"],
    ["hcaptcha", observation("smf", { captcha: "hcaptcha" }), "captcha_or_bot"],
    ["required custom field", observation("dle", { unsupportedRequiredClipAount: 1 }), "unsupported_required_controls"],
    ["profile wall", observation("dle", { publicProfileHttpStatus: 403, publicProfileMarkerDetected: false }), "public_profile_not_public"]
  ] as const)("fails closed for %s", (_name, observed, expected) => {
    const family = observed.family;
    const prepared = prepareSmfDleContractBackfillCandidate(candidate(family))!;
    expect(classifySmfDleRegistrationObservation(prepared, observed, NOW)).toMatchObject({ contract: null, reason: expected });
  });

  it("filters exact family candidates before applying an opaque resumable cursor", () => {
    const nonFamily = candidate("smf", "a-non-family", { analysis: { engine: "wordpress", registrationMap: { mode: "registration", registrationUrl: "https://a-non-family.example/index.php?action=register" } } });
    const first = candidate("smf", "b-first");
    const second = candidate("dle", "c-second");
    const initial = planSmfDleContractBackfill([second, nonFamily, first], { maxCandidates: 1 });
    expect(initial).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "b-first", completeAfterPlan: false });
    const resumed = planSmfDleContractBackfill([second, nonFamily, first], { cursor: initial.nextCursor ?? undefined, maxCandidates: 10 });
    expect(resumed.planned.map((entry) => entry.candidateId)).toEqual(["c-second"]);
  });

  it("uses an aggregate-only resumable state and bounded, opt-in CLI settings", () => {
    const state = advanceSmfDleContractBackfillState({
      previous: null,
      cursor: "candidate-2",
      processed: 2,
      observed: 2,
      persisted: 1,
      skipped: { no_exact_form: 1 },
      errors: 0,
      completed: false,
      updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ cursor: "candidate-2", processedCandidates: 2, observedCandidates: 2, persistedContracts: 1, skipped: { no_exact_form: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/example|https?:\/\//i);
    expect(readSmfDleContractBackfillOptions({}, "/tmp/state.json")).toMatchObject({ execute: false, maxCandidates: 25, concurrency: 1 });
    expect(readSmfDleContractBackfillOptions({ SMF_DLE_CONTRACT_BACKFILL_EXECUTE: "1" }, "/tmp/state.json").execute).toBe(false);
    expect(() => readSmfDleContractBackfillOptions({ SMF_DLE_CONTRACT_BACKFILL_CONCURRENCY: "5" }, "/tmp/state.json")).toThrow("1 to 4");
  });
});
