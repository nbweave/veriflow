import { describe, expect, it } from "vitest";
import {
  advanceGenericContractBackfillState,
  buildGenericExactRegistrationContract,
  classifyGenericRegistrationObservation,
  isGenericCaptchaDeferredRegistrationContract,
  isGenericExactTokenCaptchaRegistrationContract,
  mergeGenericCaptchaRepairContract,
  mergeGenericExactRegistrationContract,
  planGenericCaptchaRepairBackfill,
  planGenericContractBackfill,
  prepareGenericCaptchaRepairCandidate,
  prepareGenericContractBackfillCandidate,
  type GenericRegistrationObservation
} from "./generic-registration-contract-backfill";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const registrationUrl = "https://network.example/join";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-010",
    domain: "network.example",
    url: "https://network.example/",
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: "Open community",
      registrationMap: { mode: "registration", registrationUrl, fields: {}, discoveredEntryLinks: [] },
      capabilities: { captchaDetected: false, botChallengeDetected: false }
    },
    ...overrides
  };
}

function observation(overrides: Partial<GenericRegistrationObservation> = {}): GenericRegistrationObservation {
  return {
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: "join-form",
    formName: null,
    formAction: "https://network.example/join",
    emailSelector: "input#email",
    passwordSelector: "input#password",
    passwordConfirmationSelector: "input#password_confirm",
    usernameSelector: "input#username",
    submitSelector: "#join-submit",
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captcha: { kind: "none" },
    publicSurfaceExampleUrl: "https://network.example/members/existing-member",
    ...overrides
  };
}

describe("generic GET-only registration-contract backfill", () => {
  it("prepares only a residual added generic candidate", () => {
    expect(prepareGenericContractBackfillCandidate(candidate())).toMatchObject({ registrationUrl });
    expect(prepareGenericContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareGenericContractBackfillCandidate(candidate({ analysis: { registrationProbe: {}, registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    expect(prepareGenericContractBackfillCandidate(candidate({ analysis: { pageTitle: "WordPress community", registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    // Coarse historical signals are re-observed. They are not precise enough
    // to distinguish one solvable token widget from a bot wall.
    expect(prepareGenericContractBackfillCandidate(candidate({ analysis: { registrationMap: { mode: "registration", registrationUrl }, capabilities: { botChallengeDetected: true } } }))).toMatchObject({ registrationUrl });
  });

  it("prepares only testing candidates with no generic record or the legacy CAPTCHA v1 record", () => {
    const absent = candidate({ id: "repair-010", status: "testing" });
    const legacy = candidate({
      id: "repair-020",
      status: "testing",
      analysis: {
        registrationMap: {
          mode: "registration",
          registrationUrl,
          genericExactRegistration: {
            kind: "generic_exact_registration_captcha_required_v1",
            captcha: "required"
          }
        }
      }
    });
    const genericNonCaptcha = candidate({
      id: "repair-030",
      status: "testing",
      analysis: {
        registrationMap: {
          mode: "registration",
          registrationUrl,
          genericExactRegistration: { kind: "generic_exact_registration_observed_v1", captcha: "not_required" }
        }
      }
    });
    const typedV2 = candidate({
      id: "repair-040",
      status: "testing",
      analysis: {
        registrationMap: {
          mode: "registration",
          registrationUrl,
          genericExactRegistration: { kind: "generic_exact_registration_token_captcha_v2", captcha: "required" }
        }
      }
    });
    const family = candidate({
      id: "repair-050",
      status: "testing",
      analysis: {
        registrationMap: { mode: "registration", registrationUrl, extendedRegistration: { kind: "phpbb3_standard_v1" } }
      }
    });
    const historicalFailedProbe = candidate({
      id: "repair-060",
      status: "testing",
      analysis: {
        registrationProbe: { status: "failed", reason: "historical_probe_failure" },
        registrationMap: { mode: "registration", registrationUrl }
      }
    });
    const registeredProbe = candidate({
      id: "repair-070",
      status: "testing",
      analysis: {
        registrationProbe: { status: "registered" },
        registrationMap: { mode: "registration", registrationUrl }
      }
    });
    const queuedProbe = candidate({
      id: "repair-080",
      status: "testing",
      analysis: {
        registrationProbe: { status: "queued" },
        registrationMap: { mode: "registration", registrationUrl }
      }
    });
    const unknownProbe = candidate({
      id: "repair-090",
      status: "testing",
      analysis: {
        registrationProbe: { status: "retrying" },
        registrationMap: { mode: "registration", registrationUrl }
      }
    });

    expect(prepareGenericCaptchaRepairCandidate(absent)).toMatchObject({ candidateId: "repair-010", registrationUrl });
    expect(prepareGenericCaptchaRepairCandidate(legacy)).toMatchObject({ candidateId: "repair-020", registrationUrl });
    expect(prepareGenericCaptchaRepairCandidate(historicalFailedProbe)).toMatchObject({ candidateId: "repair-060", registrationUrl });
    expect(prepareGenericCaptchaRepairCandidate(candidate({ id: "added-010" }))).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(genericNonCaptcha)).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(typedV2)).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(family)).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(registeredProbe)).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(queuedProbe)).toBeNull();
    expect(prepareGenericCaptchaRepairCandidate(unknownProbe)).toBeNull();

    const plan = planGenericCaptchaRepairBackfill([
      typedV2, family, legacy, absent, genericNonCaptcha,
      historicalFailedProbe, registeredProbe, queuedProbe, unknownProbe
    ], { maxCandidates: 25 });
    expect(plan).toMatchObject({ eligible: 3, remainingEligible: 3 });
    expect(plan.planned.map((entry) => entry.candidateId)).toEqual(["repair-010", "repair-020", "repair-060"]);
  });

  it("builds a contract only with one exact current form, exact ids, and a same-origin public surface", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    expect(buildGenericExactRegistrationContract(preparation, observation(), NOW)).toMatchObject({
      kind: "generic_exact_registration_observed_v1",
      formSelector: "form#join-form",
      submitSelector: "#join-submit",
      publicSurfaceExampleUrl: "https://network.example/members/existing-member"
    });
  });

  it("allows an id-less form only when the observer proved one stable form name", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    const contract = buildGenericExactRegistrationContract(preparation, observation({
      formId: null,
      formName: "registration",
      captcha: {
        kind: "turnstile",
        siteKey: "0x4AAAAAAABBBCCCDDDEEEFFF",
        siteKeySelector: 'form[name="registration"] .cf-turnstile[data-sitekey]',
        responseSelector: 'form[name="registration"] input[name=\'cf-turnstile-response\']',
        formHash: "1a2b3c4d5e6f7081"
      }
    }), NOW);

    expect(contract).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      formSelector: 'form[name="registration"]',
      tokenCaptcha: {
        siteKeySelector: 'form[name="registration"] .cf-turnstile[data-sitekey]',
        responseSelector: 'form[name="registration"] input[name=\'cf-turnstile-response\']'
      }
    });
  });

  it("persists name-based fields, consent checkboxes and iframe reCAPTCHA selectors", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    const contract = buildGenericExactRegistrationContract(preparation, observation({
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      requiredCheckboxSelectors: ["input[name='terms']"],
      captcha: {
        kind: "recaptcha_v2",
        siteKey: "iframeSiteKey123",
        siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']",
        responseSelector: "form#join-form textarea[name='g-recaptcha-response']",
        formHash: "1a2b3c4d5e6f7081"
      }
    }), NOW);

    expect(contract).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      requiredCheckboxSelectors: ["input[name='terms']"],
      tokenCaptcha: {
        kind: "recaptcha_v2",
        siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']"
      }
    });
  });

  it.each([
    ["bot challenge", observation({ captcha: { kind: "bot_wall" } }), "bot_wall"],
    ["untyped CAPTCHA", observation({ captcha: { kind: "unknown" } }), "captcha_unknown"],
    ["redirected form", observation({ observedUrl: "https://network.example/login" }), "redirect_not_registration"],
    ["id-less form without a proved stable name", observation({ formId: null, formName: null }), "no_exact_registration_form"],
    ["id-less form with an unstable name", observation({ formId: null, formName: "1-registration" }), "no_exact_registration_form"],
    ["multiple registration forms despite a stable name", observation({ formCount: 2, formId: null, formName: "registration" }), "no_exact_registration_form"],
    ["no fixed submit id", observation({ submitSelector: "button[type='submit']" }), "no_exact_registration_form"],
    ["extra required field", observation({ unsupportedRequiredClipAount: 1 }), "unsupported_required_control"],
    ["cross-origin public surface", observation({ publicSurfaceExampleUrl: "https://other.example/member/1" }), "public_surface_missing"],
    ["login action", observation({ formAction: "https://network.example/login" }), "no_exact_registration_form"],
    ["stale observation", observation({ observedAt: "2026-07-18T11:54:59.000Z" }), "invalid"]
  ])("fails closed for %s", (_reason, invalid, skip) => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    expect(classifyGenericRegistrationObservation(preparation, invalid as ReturnType<typeof observation>, NOW)).toMatchObject({ contract: null, reason: skip });
  });

  it("merges only observed exact facts and no mutation permission", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    const contract = buildGenericExactRegistrationContract(preparation, observation(), NOW)!;
    const merged = mergeGenericExactRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      genericExactRegistration: { kind: "generic_exact_registration_observed_v1", captcha: "not_required" },
      fields: { email: { selector: "input#email", source: "detected" }, password: { selector: "input#password", source: "detected" } },
      submit: { selector: "#join-submit" }
    });
    expect(merged.registrationMap.submit.evidence).toContain("form id=join-form");
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual({
      url: "https://network.example/members/existing-member",
      evidence: "GET-only same-origin public profile/content surface observed"
    });
    expect(merged.permissionEvidence).toBeUndefined();
    expect(merged.registrationProbe).toBeUndefined();
  });

  it("persists a typed token CAPTCHA contract only after proving the form and public surface", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate({
      analysis: {
        pageTitle: "Open community",
        registrationMap: { mode: "registration", registrationUrl, fields: {}, discoveredEntryLinks: [] },
        // Existing coarse intake evidence must not prevent the stricter
        // observer from collecting an exact CAPTCHA contract.
        capabilities: { captchaDetected: true, botChallengeDetected: false }
      }
    }))!;
    const contract = buildGenericExactRegistrationContract(preparation, observation({
      captcha: {
        kind: "turnstile",
        siteKey: "0x4AAAAAAABBBCCCDDDEEEFFF",
        siteKeySelector: "form#join-form .cf-turnstile[data-sitekey]",
        responseSelector: "form#join-form input[name='cf-turnstile-response']",
        formHash: "1a2b3c4d5e6f7081"
      }
    }), NOW)!;
    expect(contract).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      captcha: "required",
      formSelector: "form#join-form",
      tokenCaptcha: { kind: "turnstile", formHash: "1a2b3c4d5e6f7081" },
      publicSurfaceExampleUrl: "https://network.example/members/existing-member"
    });
    expect(isGenericExactTokenCaptchaRegistrationContract(contract)).toBe(true);
    expect(isGenericCaptchaDeferredRegistrationContract(contract)).toBe(false);

    const merged = mergeGenericExactRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.capabilities).toMatchObject({ captchaDetected: true, botChallengeDetected: false });
    expect(merged.registrationMap.blockers).toContainEqual(expect.objectContaining({
      type: "captcha",
      severity: "manual_review"
    }));
  });

  it("repairs only an absent or legacy generic CAPTCHA record into a v2 token contract", () => {
    const repair = prepareGenericCaptchaRepairCandidate(candidate({ id: "repair-010", status: "testing" }))!;
    const contract = buildGenericExactRegistrationContract(repair, observation({
      captcha: {
        kind: "hcaptcha",
        siteKey: "10000000-ffff-ffff-ffff-000000000001",
        siteKeySelector: "form#join-form .h-captcha[data-sitekey]",
        responseSelector: "form#join-form textarea[name='h-captcha-response']",
        formHash: "1a2b3c4d5e6f7081"
      }
    }), NOW)!;
    if (!isGenericExactTokenCaptchaRegistrationContract(contract)) throw new Error("test fixture must be v2");
    const merged = mergeGenericCaptchaRepairContract(repair.analysis, contract) as any;
    expect(merged.registrationMap.genericExactRegistration).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      tokenCaptcha: { kind: "hcaptcha" }
    });

    const legacyAnalysis = candidate({
      status: "testing",
      analysis: {
        auditContract: { kind: "read_only_login_v1" },
        registrationMap: {
          mode: "registration",
          registrationUrl,
          genericExactRegistration: { kind: "generic_exact_registration_captcha_required_v1", captcha: "required" }
        }
      }
    }).analysis as Record<string, unknown>;
    const replaced = mergeGenericCaptchaRepairContract(legacyAnalysis, contract) as any;
    expect(replaced.auditContract).toEqual({ kind: "read_only_login_v1" });
    expect(replaced.registrationMap.genericExactRegistration.kind).toBe("generic_exact_registration_token_captcha_v2");

    const failedProbeAnalysis = candidate({
      status: "testing",
      analysis: {
        registrationProbe: { status: "failed", reason: "historical_probe_failure" },
        registrationMap: { mode: "registration", registrationUrl }
      }
    }).analysis as Record<string, unknown>;
    const repairedFailedProbe = mergeGenericCaptchaRepairContract(failedProbeAnalysis, contract) as any;
    expect(repairedFailedProbe.registrationProbe).toEqual({ status: "failed", reason: "historical_probe_failure" });
    expect(repairedFailedProbe.registrationMap.genericExactRegistration.kind).toBe("generic_exact_registration_token_captcha_v2");

    const nonCaptchaAnalysis = candidate({
      status: "testing",
      analysis: {
        registrationMap: {
          mode: "registration",
          registrationUrl,
          genericExactRegistration: { kind: "generic_exact_registration_observed_v1", captcha: "not_required" }
        }
      }
    }).analysis as Record<string, unknown>;
    expect(mergeGenericCaptchaRepairContract(nonCaptchaAnalysis, contract)).toBeNull();
    expect(mergeGenericCaptchaRepairContract({
      registrationMap: { mode: "registration", registrationUrl, extendedRegistration: { kind: "phpbb3_standard_v1" } }
    }, contract)).toBeNull();
    for (const status of ["registered", "queued", "retrying"]) {
      expect(mergeGenericCaptchaRepairContract({
        registrationProbe: { status },
        registrationMap: { mode: "registration", registrationUrl }
      }, contract)).toBeNull();
    }
    expect(mergeGenericCaptchaRepairContract({
      registrationProbe: {},
      registrationMap: { mode: "registration", registrationUrl }
    }, contract)).toBeNull();
  });

  it("does not treat an incomplete typed CAPTCHA page as a contract", () => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    expect(classifyGenericRegistrationObservation(
      preparation,
      observation({
        captcha: {
          kind: "hcaptcha",
          siteKey: "10000000-ffff-ffff-ffff-000000000001",
          siteKeySelector: "form#join-form .h-captcha[data-sitekey]",
          responseSelector: "form#join-form textarea[name='h-captcha-response']",
          formHash: "1a2b3c4d5e6f7081"
        },
        publicSurfaceExampleUrl: null
      }),
      NOW
    )).toMatchObject({ contract: null, reason: "public_surface_missing" });
  });

  it.each([
    ["a broad widget selector", {
      kind: "turnstile",
      siteKey: "0x4AAAAAAABBBCCCDDDEEEFFF",
      siteKeySelector: ".cf-turnstile[data-sitekey]",
      responseSelector: "form#join-form input[name='cf-turnstile-response']",
      formHash: "1a2b3c4d5e6f7081"
    }],
    ["an invalid structural form hash", {
      kind: "hcaptcha",
      siteKey: "10000000-ffff-ffff-ffff-000000000001",
      siteKeySelector: "form#join-form .h-captcha[data-sitekey]",
      responseSelector: "form#join-form textarea[name='h-captcha-response']",
      formHash: "not-a-hash"
    }],
    ["reCAPTCHA v3 without a recorded action", {
      kind: "recaptcha_v3",
      siteKey: "6LcAAAAAABBBCCCDDDEEEFFF",
      siteKeySelector: "script[src*='recaptcha'][src*='render=']",
      responseSelector: "form#join-form textarea[name='g-recaptcha-response']",
      formHash: "1a2b3c4d5e6f7081"
    }],
    ["a non-enterprise v2 widget marked enterprise", {
      kind: "recaptcha_v2",
      siteKey: "6LcAAAAAABBBCCCDDDEEEFFF",
      siteKeySelector: "form#join-form .g-recaptcha[data-sitekey]",
      responseSelector: "form#join-form textarea[name='g-recaptcha-response']",
      formHash: "1a2b3c4d5e6f7081",
      enterprise: true
    }]
  ])("does not promote %s", (_reason, captcha) => {
    const preparation = prepareGenericContractBackfillCandidate(candidate())!;
    expect(classifyGenericRegistrationObservation(preparation, observation({ captcha: captcha as GenericRegistrationObservation["captcha"] }), NOW)).toMatchObject({
      contract: null,
      reason: "captcha_unknown"
    });
  });

  it("keeps the legacy broad CAPTCHA record data-only", () => {
    expect(isGenericCaptchaDeferredRegistrationContract({
      kind: "generic_exact_registration_captcha_required_v1",
      captcha: "required"
    })).toBe(true);
  });

  it("filters before applying the cursor so known families cannot consume a residual-generic wave", () => {
    const wordpress = candidate({ id: "candidate-001", analysis: { pageTitle: "WordPress", registrationMap: { mode: "registration", registrationUrl } } });
    const first = candidate({ id: "candidate-010" });
    const second = candidate({ id: "candidate-020" });
    const initial = planGenericContractBackfill([wordpress, second, first], { maxCandidates: 1 });
    expect(initial).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    const resumed = planGenericContractBackfill([wordpress, second, first], { cursor: initial.nextCursor ?? undefined, maxCandidates: 25 });
    expect(resumed.planned.map((entry) => entry.candidateId)).toEqual(["candidate-020"]);
    expect(resumed.completeAfterPlan).toBe(true);
  });

  it("keeps resumable state aggregate-only", () => {
    const state = advanceGenericContractBackfillState({
      previous: null,
      cursor: "candidate-010",
      processed: 2,
      observed: 1,
      persisted: 0,
      skipped: { no_exact_registration_form: 1, invalid: 1 },
      errors: 0,
      completed: false,
      updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ processedCandidates: 2, observedCandidates: 1, skipped: { no_exact_registration_form: 1, invalid: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/network\.example|https?:\/\//);
  });
});
