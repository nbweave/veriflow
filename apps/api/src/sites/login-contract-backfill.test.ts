import { describe, expect, it } from "vitest";
import {
  advanceLoginContractBackfillState,
  buildAuthenticatedLoginContract,
  classifyAuthenticatedLoginObservation,
  mergeAuthenticatedLoginContract,
  planLoginContractBackfill,
  prepareLoginContractBackfillCandidate
} from "./login-contract-backfill";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const registrationUrl = "https://community.example/register";
const loginUrl = "https://community.example/login";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-010",
    domain: "community.example",
    url: "https://community.example/",
    status: "testing",
    updatedAt: NOW,
    analysis: {
      registrationMap: {
        mode: "registration",
        registrationUrl,
        extendedRegistration: { loginUrl },
        fields: {},
        discoveredEntryLinks: []
      },
      capabilities: { registrationFormDetected: true }
    },
    ...overrides
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: loginUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formId: "local-login",
    formAction: loginUrl,
    formActionSameOrigin: true,
    identifierSelector: "input#identifier",
    identifierKind: "username_or_email" as const,
    passwordSelector: "input#password",
    submitSelector: "#login-submit",
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captchaDetected: false,
    botChallengeDetected: false,
    ssoDetected: false,
    externalFormActionDetected: false,
    ...overrides
  };
}

describe("GET-only authenticated-login contract backfill", () => {
  it("prepares only a testing candidate and prefers a stored same-host login entry", () => {
    expect(prepareLoginContractBackfillCandidate(candidate())).toMatchObject({ loginEntryUrl: loginUrl });
    expect(prepareLoginContractBackfillCandidate(candidate({ status: "added" }))).toBeNull();
    expect(prepareLoginContractBackfillCandidate(candidate({
      analysis: { registrationMap: { registrationUrl, authenticatedLogin: { kind: "authenticated_login_observed_v1" } } }
    }))).toBeNull();
    expect(prepareLoginContractBackfillCandidate(candidate({
      analysis: { registrationMap: { registrationUrl, extendedRegistration: { loginUrl: "https://external.example/login" } } }
    }))).toMatchObject({ loginEntryUrl: registrationUrl });
  });

  it("uses an observed same-host login entry before falling back to the registration entry", () => {
    const preparation = prepareLoginContractBackfillCandidate(candidate({
      analysis: {
        registrationMap: {
          registrationUrl,
          discoveredEntryLinks: [
            { url: "https://community.example/sign-in", evidence: "Login for existing members" }
          ]
        }
      }
    }))!;
    expect(preparation.loginEntryUrl).toBe("https://community.example/sign-in");
  });

  it("builds a contract only from one current, local, exact credential form", () => {
    const preparation = prepareLoginContractBackfillCandidate(candidate())!;
    expect(buildAuthenticatedLoginContract(preparation, observation(), NOW)).toEqual({
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: loginUrl,
      observedUrl: loginUrl,
      observedAt: NOW.toISOString(),
      formSelector: "form#local-login",
      formAction: loginUrl,
      identifierSelector: "input#identifier",
      identifierKind: "username_or_email",
      passwordSelector: "input#password",
      submitSelector: "#login-submit"
    });
  });

  it.each([
    ["CAPTCHA", observation({ captchaDetected: true }), "captcha_or_bot"],
    ["bot wall", observation({ botChallengeDetected: true }), "captcha_or_bot"],
    ["SSO control", observation({ ssoDetected: true }), "sso_or_external"],
    ["cross-origin form action", observation({ formAction: "https://id.example/login", formActionSameOrigin: false, externalFormActionDetected: true }), "sso_or_external"],
    ["cross-origin redirect", observation({ observedUrl: "https://id.example/login" }), "redirect_cross_origin"],
    ["extra required field", observation({ unsupportedRequiredClipAount: 1 }), "unsupported_required_control"],
    ["two local login forms", observation({ formCount: 2 }), "no_exact_login_form"],
    ["unfixed identifier", observation({ identifierSelector: "input[name='identifier']" }), "no_exact_login_form"],
    ["stale DOM observation", observation({ observedAt: "2026-07-18T11:54:59.000Z" }), "invalid"]
  ])("fails closed for %s", (_case, invalid, reason) => {
    const preparation = prepareLoginContractBackfillCandidate(candidate())!;
    expect(classifyAuthenticatedLoginObservation(preparation, invalid as ReturnType<typeof observation>, NOW)).toMatchObject({
      contract: null,
      reason
    });
  });

  it("merges only the immutable login contract and no execution authority", () => {
    const preparation = prepareLoginContractBackfillCandidate(candidate())!;
    const contract = buildAuthenticatedLoginContract(preparation, observation(), NOW)!;
    const merged = mergeAuthenticatedLoginContract(preparation.analysis, contract) as Record<string, any>;

    expect(merged.registrationMap).toMatchObject({
      registrationUrl,
      authenticatedLogin: {
        kind: "authenticated_login_observed_v1",
        formSelector: "form#local-login",
        passwordSelector: "input#password"
      }
    });
    expect(merged.capabilities).toEqual({ registrationFormDetected: true });
    expect(merged.registrationProbe).toBeUndefined();
    expect(merged.permissionEvidence).toBeUndefined();
    expect(JSON.stringify(merged)).not.toContain("credential");
    expect(mergeAuthenticatedLoginContract(merged, contract)).toBeNull();
  });

  it("keeps a cursor plan and resumable state aggregate-only", () => {
    const first = candidate({ id: "candidate-010" });
    const second = candidate({ id: "candidate-020" });
    const plan = planLoginContractBackfill([second, first], { maxCandidates: 1 });
    expect(plan).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    expect(planLoginContractBackfill([second, first], { cursor: plan.nextCursor ?? undefined, maxCandidates: 5 })
      .planned.map((entry) => entry.candidateId)).toEqual(["candidate-020"]);

    const state = advanceLoginContractBackfillState({
      previous: null,
      cursor: "candidate-010",
      processed: 2,
      observed: 1,
      persisted: 1,
      skipped: { captcha_or_bot: 1, http_status: 2, navigation_timeout: 3, navigation_error: 4 },
      errors: 0,
      completed: false,
      updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({
      processedCandidates: 2,
      observedCandidates: 1,
      persistedContracts: 1,
      skipped: { captcha_or_bot: 1, http_status: 2, navigation_timeout: 3, navigation_error: 4 }
    });
    expect(JSON.stringify(state)).not.toMatch(/community\.example|https?:\/\//);
  });
});
