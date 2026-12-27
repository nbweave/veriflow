import { describe, expect, it } from "vitest";
import {
  advanceHcaptchaContractBackfillState,
  buildExactHcaptchaRegistrationContract,
  decodeHcaptchaContractBackfillCursor,
  encodeHcaptchaContractBackfillCursor,
  mergeExactHcaptchaRegistrationContract,
  hcaptchaSkipReasonFromObservation,
  planExactHcaptchaContractBackfill,
  prepareExactHcaptchaContractBackfillCandidate,
  readHcaptchaContractBackfillOptions,
  type HcaptchaContractBackfillCandidate
} from "./hcaptcha-registration-contract-backfill";

const NOW = new Date("2026-07-17T12:00:00.000Z");

function candidate(id = "candidate-a", overrides: Partial<HcaptchaContractBackfillCandidate> = {}): HcaptchaContractBackfillCandidate {
  return {
    id,
    domain: `${id}.example.com`,
    url: `https://${id}.example.com/`,
    status: "added",
    updatedAt: new Date("2026-07-17T11:00:00.000Z"),
    analysis: {
      capabilities: { captchaDetected: true, botChallengeDetected: false },
      learningPreflight: {
        version: 1,
        strategyVersion: 2,
        status: "terminal_blocked",
        reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
        signals: ["captcha"],
        checkedAt: "2026-07-17T11:55:00.000Z"
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: `https://${id}.example.com/register`,
        fields: {
          email: { source: "detected" },
          password: { source: "detected" }
        },
        submit: {
          selector: "button[type='submit']",
          evidence: ["form id=registerForm"]
        },
        blockers: [{ type: "captcha", severity: "manual_review" }]
      }
    },
    ...overrides
  };
}

describe("exact hCaptcha registration-contract backfill", () => {
  it("writes a typed contract only for one fresh, exact browser observation", () => {
    const prepared = prepareExactHcaptchaContractBackfillCandidate(candidate(), NOW);
    expect(prepared).toMatchObject({ formSelector: "form#registerForm", registrationUrl: "https://candidate-a.example.com/register" });
    expect(prepareExactHcaptchaContractBackfillCandidate(candidate("testing", { status: "testing" }), NOW)).toBeNull();
    expect(prepareExactHcaptchaContractBackfillCandidate(candidate("testing", { status: "testing" }), NOW, { allowTestingStatus: true })).toMatchObject({ candidateId: "testing" });
    const contract = buildExactHcaptchaRegistrationContract(prepared!, {
      observedUrl: "https://candidate-a.example.com/register",
      observedAt: "2026-07-17T11:59:30.000Z",
      formSelector: "form#registerForm",
      formCount: 1,
      hcaptchaWidgetCount: 1,
      responseFieldCount: 1,
      submitClipAount: 1,
      siteKey: "10000000-ffff-ffff-ffff-000000000001"
    }, NOW);
    expect(contract).toEqual(expect.objectContaining({
      contractVersion: "exact_registration_v1",
      kind: "hcaptcha",
      siteKeySelector: "form#registerForm .h-captcha[data-sitekey]",
      responseSelector: "form#registerForm textarea[name='h-captcha-response']",
      browserProxyMode: "proxyless_required"
    }));

    const merged = mergeExactHcaptchaRegistrationContract(prepared!.analysis, contract!);
    expect(merged).toMatchObject({
      capabilities: { captchaDetected: true },
      registrationMap: { hcaptcha: contract }
    });
    expect((merged!.registrationMap as Record<string, unknown>).hcaptcha).toEqual(contract);
  });

  it("prepares exact XenForo forms without a form id through the observed submit button", () => {
    const prepared = prepareExactHcaptchaContractBackfillCandidate(candidate("xf", {
      url: "https://xf.example.com/threads/hello.1/",
      domain: "xf.example.com",
      analysis: {
        ...(candidate("xf").analysis as Record<string, unknown>),
        registrationMap: {
          ...((candidate("xf").analysis as Record<string, unknown>).registrationMap as Record<string, unknown>),
          registrationUrl: "https://xf.example.com/community/register/",
          fields: {
            email: { source: "detected", selector: "input[name='email_hash']" },
            password: { source: "detected", selector: "input[name='password']" },
            username: { source: "detected", selector: "input[name='username']" }
          },
          submit: {
            selector: "#js-signUpButton",
            evidence: ["form action=/community/register/register"]
          },
          blockers: [
            { type: "captcha", severity: "manual_review" },
            { type: "missing_description", severity: "warning" }
          ]
        }
      }
    }), NOW);

    expect(prepared).toMatchObject({
      registrationUrl: "https://xf.example.com/community/register/",
      formSelector: "form:has(#js-signUpButton)"
    });
  });

  it("prepares a stock WordPress hCaptcha form without requiring a pre-reset password field", () => {
    const registrationUrl = "https://blog.example/wp-login.php?action=register";
    const prepared = prepareExactHcaptchaContractBackfillCandidate(candidate("wordpress", {
      domain: "blog.example",
      url: "https://blog.example/",
      analysis: {
        ...(candidate("wordpress").analysis as Record<string, unknown>),
        registrationMap: {
          mode: "registration",
          registrationUrl,
          fields: {
            username: { source: "detected", selector: "input#user_login[name='user_login']" },
            email: { source: "detected", selector: "input#user_email[name='user_email']" }
          },
          submit: {
            selector: "input#wp-submit[name='wp-submit'][type='submit']",
            evidence: ["wordpress exact registration form observed"]
          },
          extendedRegistration: {
            kind: "wordpress_standard_password_reset_v1",
            registrationUrl,
            loginUrl: "https://blog.example/wp-login.php",
            passwordResetUrlContains: "https://blog.example/wp-login.php?action=rp",
            formSelector: "form#registerform[name='registerform']",
            usernameSelector: "input#user_login[name='user_login']",
            emailSelector: "input#user_email[name='user_email']",
            submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
            resetFormSelector: "form#resetpassform",
            resetPasswordSelector: "input#pass1[name='pass1']",
            resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
            resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
            publicSurfaceContract: "cohort:author_profile"
          },
          blockers: [{ type: "captcha", severity: "manual_review" }]
        }
      }
    }), NOW);

    expect(prepared).toMatchObject({
      registrationUrl,
      formSelector: "form#registerform[name='registerform']"
    });
  });

  it("refuses ambiguity, staleness, unrelated forms, and candidates with prior registration activity", () => {
    const prepared = prepareExactHcaptchaContractBackfillCandidate(candidate(), NOW)!;
    const base = {
      observedUrl: "https://candidate-a.example.com/register",
      observedAt: "2026-07-17T11:59:30.000Z",
      formSelector: "form#registerForm",
      formCount: 1,
      hcaptchaWidgetCount: 1,
      responseFieldCount: 1,
      submitClipAount: 1,
      siteKey: "10000000-ffff-ffff-ffff-000000000001"
    };
    expect(buildExactHcaptchaRegistrationContract(prepared, { ...base, submitClipAount: 2 }, NOW)).toBeNull();
    expect(buildExactHcaptchaRegistrationContract(prepared, { ...base, observedUrl: "https://candidate-a.example.com/login" }, NOW)).toBeNull();
    expect(buildExactHcaptchaRegistrationContract(prepared, { ...base, observedAt: "2026-07-17T11:50:00.000Z" }, NOW)).toBeNull();
    expect(prepareExactHcaptchaContractBackfillCandidate(candidate("submitted", {
      analysis: { ...(candidate("submitted").analysis as Record<string, unknown>), registrationProbe: { status: "failed" } }
    }), NOW)).toBeNull();
    expect(prepareExactHcaptchaContractBackfillCandidate(candidate("other-blocker", {
      analysis: {
        ...(candidate("other-blocker").analysis as Record<string, unknown>),
        registrationMap: {
          ...((candidate("other-blocker").analysis as Record<string, unknown>).registrationMap as Record<string, unknown>),
          blockers: [
            { type: "captcha", severity: "manual_review" },
            { type: "missing_email", severity: "manual_review" }
          ]
        }
      }
    }), NOW)).toBeNull();
  });

  it("uses bounded dry-run-first waves with deterministic resumable cursors", () => {
    expect(readHcaptchaContractBackfillOptions({}, "/tmp/hcaptcha.json")).toMatchObject({
      execute: false,
      waveSize: 10,
      maxWaves: 1,
      waveConcurrency: 1,
      statePath: "/tmp/hcaptcha.json"
    });
    expect(readHcaptchaContractBackfillOptions({ HCAPTCHA_CONTRACT_BACKFILL_EXECUTE: "1" }, "/tmp/x").execute).toBe(false);
    expect(readHcaptchaContractBackfillOptions({
      HCAPTCHA_CONTRACT_BACKFILL_WAVE_SIZE: "50",
      HCAPTCHA_CONTRACT_BACKFILL_MAX_WAVES: "100",
      HCAPTCHA_CONTRACT_BACKFILL_WAVE_CONCURRENCY: "4"
    }, "/tmp/x")).toMatchObject({ waveSize: 50, maxWaves: 100, waveConcurrency: 4 });
    expect(() => readHcaptchaContractBackfillOptions({ HCAPTCHA_CONTRACT_BACKFILL_WAVE_SIZE: "51" }, "/tmp/x")).toThrow("1 to 50");

    const prepared = ["a", "b", "c"].map((id) => prepareExactHcaptchaContractBackfillCandidate(candidate(id), NOW)!);
    const first = planExactHcaptchaContractBackfill(prepared.reverse(), { waveSize: 2, maxWaves: 1 });
    expect(first.waves[0].candidateIds).toEqual(["a", "b"]);
    const resumed = planExactHcaptchaContractBackfill(prepared, { waveSize: 2, maxWaves: 1, cursor: first.nextCursor ?? undefined });
    expect(resumed.waves[0].candidateIds).toEqual(["c"]);
    expect(decodeHcaptchaContractBackfillCursor(encodeHcaptchaContractBackfillCursor({ afterDomain: "www.a.example.com", afterId: "a" }))).toEqual({
      version: 1,
      afterDomain: "a.example.com",
      afterId: "a"
    });
  });

  it("advances aggregate-only state without retaining site keys or candidate details", () => {
    const state = advanceHcaptchaContractBackfillState({
      previous: null,
      cursor: encodeHcaptchaContractBackfillCursor({ afterDomain: "a.example", afterId: "a" }),
      processedCandidates: 2,
      observedExactForms: 1,
      persistedContracts: 1,
      skippedNoContract: 1,
      writeConflicts: 0,
      skipReasons: { captcha_shape_not_exact: 1 },
      completedWaves: 1,
      completed: false,
      updatedAt: "2026-07-17T12:00:00.000Z"
    });
    expect(state).toMatchObject({
      processedCandidates: 2,
      persistedContracts: 1,
      completedWaves: 1,
      skipReasons: { captcha_shape_not_exact: 1 }
    });
    expect(JSON.stringify(state)).not.toMatch(/siteKey|candidate-a|registerForm/i);
  });

  it("classifies observation misses into aggregate-only skip reasons", () => {
    const base = {
      observedUrl: "https://candidate-a.example.com/register",
      observedAt: "2026-07-17T11:59:30.000Z",
      formSelector: "form#registerForm",
      formCount: 1,
      hcaptchaWidgetCount: 1,
      responseFieldCount: 1,
      submitClipAount: 1,
      siteKey: "10000000-ffff-ffff-ffff-000000000001"
    };
    expect(hcaptchaSkipReasonFromObservation({ ...base, formCount: 0 })).toBe("exact_form_not_found");
    expect(hcaptchaSkipReasonFromObservation({ ...base, hcaptchaWidgetCount: 2 })).toBe("captcha_shape_not_exact");
    expect(hcaptchaSkipReasonFromObservation({ ...base, siteKey: null })).toBe("invalid_exact_observation");
  });
});
