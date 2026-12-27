import { describe, expect, it } from "vitest";
import { detectCanonicalEngine } from "./engine-adapter-registry";
import {
  classifyAnonymousForumPublicProfileResponse,
  exactForumPublicProfileExamples,
  exactForumPublicProfileGate
} from "./forum-public-profile-preflight";
import { exactNodebbRegistrationFamilyContract } from "./nodebb-family-contract";
import {
  classifyNodebbRegistrationObservation,
  mergeNodebbStandardRegistrationContract,
  prepareNodebbContractBackfillCandidate
} from "./nodebb-registration-contract-backfill";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { validateScenarioSchema } from "./site-scenario-schema";
import { exactRegistrationFamilyFor } from "./exact-registration-family-read-only-preflight";
import { deriveReadOnlyFamilyContractV2 } from "./family-contract-v2";
import { classifyPublicPlacementRoute } from "./public-placement-opportunity-census";
import {
  routeDiscoveryRunRegistrationContractCandidate,
  routeHistoricalAddedRegistrationContractCandidate
} from "./discovery-run-registration-contract-audit";
import { analyzeSiteIntakeCandidate } from "./site-intake-analysis";

const NOW = new Date("2026-07-22T10:00:00.000Z");
const registrationUrl = "https://forum-nodebb.example/register";
const profileUrl = "https://forum-nodebb.example/user/jardin";
const OBSERVATION_EVIDENCE = {
  observationId: "observation-nodebb-1",
  observationHash: `sha256:${"a".repeat(64)}`,
  analyzerVersion: "historical-added-registration-contract-audit-v1" as const
};

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "aceinna-nodebb",
    domain: "forum-nodebb.example",
    url: "https://forum-nodebb.example/topic/42",
    status: "added",
    updatedAt: NOW,
    analysis: {
      discoveryEngine: "nodebb",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false,
        publicPostingUnavailableDetected: false
      },
      workbookInstructionEvidence: { publicUrlExamples: [profileUrl] },
      registrationMap: {
        version: 1,
        mode: "registration",
        entryUrl: "https://forum-nodebb.example/",
        registrationUrl,
        fields: {},
        discoveredEntryLinks: []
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
    formMethod: "post",
    formActionAttribute: "/register",
    formActionUrl: registrationUrl,
    emailCount: 1,
    usernameCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    nodebbAssetCount: 1,
    nodebbRegisterAssetCount: 0,
    ajaxifyRegisterTemplateDetected: true,
    legacyNodebbConfigDetected: false,
    pageRegisterClassDetected: true,
    captchaDetected: false,
    botChallengeDetected: false,
    inviteOnlyDetected: false,
    ...overrides
  };
}

function exactAnalysis() {
  const preparation = prepareNodebbContractBackfillCandidate(candidate())!;
  const classified = classifyNodebbRegistrationObservation(preparation, observation(), NOW);
  return mergeNodebbStandardRegistrationContract(preparation.analysis, classified.contract!, OBSERVATION_EVIDENCE) as Record<string, unknown>;
}

describe("NodeBB GET-only registration family", () => {
  it("routes only an explicit NodeBB engine to the root GET-only observer", () => {
    const prepared = prepareNodebbContractBackfillCandidate(candidate());
    expect(prepared).toMatchObject({ registrationUrl, candidateUrl: "https://forum-nodebb.example/topic/42" });
    expect(prepareNodebbContractBackfillCandidate(candidate({
      analysis: { registrationMap: { mode: "registration", registrationUrl } }
    }))).toBeNull();
    expect(prepareNodebbContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareNodebbContractBackfillCandidate(candidate({
      analysis: { discoveryEngine: "nodebb", registrationMap: { mode: "registration", registrationUrl: "https://evil.example/register" } }
    }))).toBeNull();

    const routed = routeDiscoveryRunRegistrationContractCandidate({
      discoveryCandidateId: "discovery-1",
      discoveryEngine: "NodeBB",
      intakeCandidate: candidate()
    });
    expect(routed).toMatchObject({ reason: null, target: { family: "nodebb", routeSource: "discovery_engine" } });
  });

  it("recognises strong NodeBB assets without classifying a generic /register page", () => {
    expect(detectCanonicalEngine(registrationUrl, `
      <body class="page-register"><script id="ajaxify-data" type="application/json">
      {"template":{"name":"register"},"url":"/register"}</script>
      <script src="/assets/nodebb.min.js?v=1"></script></body>
    `)).toBe("nodebb");
    expect(detectCanonicalEngine(registrationUrl, "<form action='/register'><input id='email'></form>")).toBe("unknown");
  });

  it("is reachable from POST /sites/prepare analysis through the historical GET-only audit", async () => {
    const rootUrl = "https://forum-nodebb.example/";
    const registrationHtml = `<!doctype html><html><body class="page-register">
      <form component="register/local" action="/register" method="post">
        <input id="email" name="email" type="email">
        <input id="username" name="username">
        <input id="password" name="password" type="password">
        <input id="password-confirm" name="password-confirm" type="password">
        <button id="register" type="submit">Register</button>
      </form>
      <script id="ajaxify-data" type="application/json">{"template":{"name":"register"},"url":"/register"}</script>
      <script src="/assets/nodebb.min.js?v=1"></script>
    </body></html>`;
    const analyzed = await analyzeSiteIntakeCandidate(rootUrl, {
      fetchImpl: async (input) => {
        const requested = String(input);
        const html = new URL(requested).pathname === "/register"
          ? registrationHtml
          : `<!doctype html><html><body><a href="/register">Register</a><script src="/assets/nodebb.min.js?v=1"></script></body></html>`;
        return new Response(html, {
        status: 200,
          headers: { "content-type": "text/html", "x-veriflow-final-url": requested }
        });
      }
    });
    expect(analyzed.analysis).toMatchObject({
      source: "html_fetch",
      analyzer: "mvp4_html_registration_map",
      engine: "nodebb"
    });
    const routed = routeHistoricalAddedRegistrationContractCandidate({
      id: "isolated-prepare-candidate",
      domain: "forum-nodebb.example",
      url: rootUrl,
      status: "added",
      analysis: analyzed.analysis,
      updatedAt: NOW,
      discoveryCandidates: []
    });
    expect(routed).toMatchObject({
      reason: null,
      target: { family: "nodebb", routeSource: "intake_engine", preparation: { registrationUrl } }
    });
  });

  it("classifies and stores only the exact challenge-free stock form", () => {
    const preparation = prepareNodebbContractBackfillCandidate(candidate())!;
    const result = classifyNodebbRegistrationObservation(preparation, observation(), NOW);
    expect(result).toMatchObject({
      reason: null,
      contract: {
        kind: "nodebb_standard_registration_v1",
        registrationUrl,
        registrationActionUrl: registrationUrl,
        formSelector: "form[component='register/local']",
        emailSelector: "#email",
        usernameSelector: "#username",
        passwordSelector: "#password",
        passwordConfirmationSelector: "#password-confirm",
        submitSelector: "#register"
      }
    });
    const merged = mergeNodebbStandardRegistrationContract(preparation.analysis, result.contract!, OBSERVATION_EVIDENCE) as any;
    expect(merged.registrationMap.fields).toMatchObject({
      email: { selector: "#email", required: true, source: "detected" },
      username: { selector: "#username", required: true, source: "detected" },
      password: { selector: "#password", required: true, source: "detected" },
      passwordConfirmation: { selector: "#password-confirm", required: true, source: "detected" }
    });
    expect(exactNodebbRegistrationFamilyContract(merged.registrationMap)?.publicProfileUrl("Jardin")).toBe(profileUrl);
    expect(merged.registrationMap.extendedRegistration.observationEvidence).toEqual(OBSERVATION_EVIDENCE);
  });

  it("persists the strictly observed legacy NodeBB runtime with canonical root URLs", () => {
    const preparation = { registrationUrl: "https://forum-nodebb.example/register/" };
    const legacy = observation({
      observedUrl: "https://forum-nodebb.example/register",
      formActionUrl: "https://forum-nodebb.example/register/",
      ajaxifyRegisterTemplateDetected: false,
      nodebbRegisterAssetCount: 1,
      legacyNodebbConfigDetected: true
    });
    const result = classifyNodebbRegistrationObservation(preparation, legacy, NOW);
    expect(result).toMatchObject({
      reason: null,
      contract: {
        kind: "nodebb_standard_registration_v1",
        engineMarkerSet: "legacy_runtime",
        registrationUrl,
        registrationActionUrl: registrationUrl
      }
    });
    const merged = mergeNodebbStandardRegistrationContract(candidate().analysis as Record<string, unknown>, result.contract!, OBSERVATION_EVIDENCE) as any;
    expect(merged.registrationMap.submit.evidence).toEqual(expect.arrayContaining([
      "nodebb marker=asset-register-client",
      "nodebb marker=legacy-runtime-config",
      "nodebb marker=asset-nodebb-min"
    ]));
    expect(merged.registrationMap.submit.evidence).not.toContain("nodebb marker=ajaxify-register-template");
    expect(exactNodebbRegistrationFamilyContract(merged.registrationMap)).toMatchObject({
      engineMarkerSet: "legacy_runtime",
      registrationUrl
    });
    const steps = buildRegistrationProbeSchemaFromAnalysis(merged)?.steps as Array<Record<string, unknown>>;
    expect(steps).toContainEqual({
      action: "waitForSelector",
      selector: "script[src*='/client/register.js']",
      timeoutMs: 10_000
    });
    expect(steps).not.toContainEqual(expect.objectContaining({
      selector: "script#ajaxify-data[type='application/json']"
    }));
    expect(validateScenarioSchema(buildRegistrationProbeSchemaFromAnalysis(merged)!)).toEqual([]);
  });

  it("keeps observer and runtime aligned for an explicitly allowed relative action", () => {
    const preparation = prepareNodebbContractBackfillCandidate(candidate())!;
    const result = classifyNodebbRegistrationObservation(preparation, observation({
      formMethod: "POST",
      formActionAttribute: "register/",
      formActionUrl: registrationUrl
    }), NOW);
    expect(result.reason).toBeNull();
    const merged = mergeNodebbStandardRegistrationContract(
      preparation.analysis,
      result.contract!,
      OBSERVATION_EVIDENCE
    );
    const schema = buildRegistrationProbeSchemaFromAnalysis(merged);
    expect(JSON.stringify(schema)).toContain("[action='register/']");
    expect(validateScenarioSchema(schema!)).toEqual([]);
  });

  it.each([
    ["register client asset", { nodebbRegisterAssetCount: 0 }],
    ["legacy runtime config", { legacyNodebbConfigDetected: false }],
    ["base NodeBB asset", { nodebbAssetCount: 0 }],
    ["page-register class", { pageRegisterClassDetected: false }]
  ])("rejects the legacy variant without its %s marker", (_label, override) => {
    const preparation = prepareNodebbContractBackfillCandidate(candidate())!;
    const legacy = observation({
      ajaxifyRegisterTemplateDetected: false,
      nodebbRegisterAssetCount: 1,
      legacyNodebbConfigDetected: true,
      ...override
    });
    expect(classifyNodebbRegistrationObservation(preparation, legacy, NOW)).toEqual({ contract: null, reason: "not_nodebb" });
  });

  it.each([
    ["captcha", { captchaDetected: true }, "captcha_or_bot"],
    ["bot wall", { botChallengeDetected: true }, "captcha_or_bot"],
    ["extra required control", { unsupportedRequiredClipAount: 1 }, "unsupported_required_controls"],
    ["invite-only", { inviteOnlyDetected: true }, "invite_only"],
    ["missing NodeBB asset", { nodebbAssetCount: 0 }, "not_nodebb"],
    ["missing ajaxify marker", { ajaxifyRegisterTemplateDetected: false }, "not_nodebb"],
    ["wrong page class", { pageRegisterClassDetected: false }, "not_nodebb"],
    ["missing form on the exact registration page", { formCount: 0, formActionUrl: null }, "no_exact_form"],
    ["missing explicit form action", { formActionAttribute: null }, "no_exact_form"],
    ["whitespace-padded form action", { formActionAttribute: " /register " }, "no_exact_form"],
    ["whitespace-padded POST method", { formMethod: " POST " }, "no_exact_form"],
    ["unsupported equivalent raw action", { formActionAttribute: "../register" }, "no_exact_form"],
    ["duplicate field", { passwordCount: 2 }, "no_exact_form"],
    ["cross-origin form action", { formActionUrl: "https://evil.example/register" }, "redirect_non_registration"],
    ["stale observation", { observedAt: "2026-07-22T09:00:00.000Z" }, "stale_observation"]
  ])("fails closed for %s", (_label, override, reason) => {
    const preparation = prepareNodebbContractBackfillCandidate(candidate())!;
    expect(classifyNodebbRegistrationObservation(preparation, observation(override), NOW)).toEqual({ contract: null, reason });
  });

  it("builds a one-shot registration-only adapter and makes click-and-later nonretryable", () => {
    const analysis = exactAnalysis();
    const schema = buildRegistrationProbeSchemaFromAnalysis(analysis);
    const steps = schema?.steps as Array<Record<string, unknown>>;
    const clickIndex = steps.findIndex((step) => step.action === "click");
    expect(schema).toMatchObject({
      kind: "playwright_steps",
      probeOnly: true,
      registrationAdapter: "nodebb_standard_registration_v1"
    });
    expect(steps).toEqual(expect.arrayContaining([
      { action: "goto", url: registrationUrl },
      expect.objectContaining({ action: "fill", selector: expect.stringMatching(/\[method='post' i\].* #email$/), value: "{{email}}" }),
      expect.objectContaining({ action: "fill", selector: expect.stringMatching(/\[method='post' i\].* #username$/), value: "{{uniqueUsername}}" }),
      expect.objectContaining({ action: "fill", selector: expect.stringMatching(/\[method='post' i\].* #password$/), value: "{{sitePassword}}" }),
      expect.objectContaining({ action: "fill", selector: expect.stringMatching(/\[method='post' i\].* #password-confirm$/), value: "{{sitePassword}}" }),
      expect.objectContaining({
        action: "click",
        selector: expect.stringMatching(/\[method='post' i\].* #register$/),
        singleAttempt: true
      })
    ]));
    expect(steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: "waitForSelector",
        selector: expect.stringContaining("form[component='register/local'][method='post' i]")
      })
    ]));
    expect(schema?.retryPolicy).toMatchObject({
      nonRetryableStages: steps.slice(clickIndex).map((_, offset) => `playwright_steps:${clickIndex + offset + 1}:*`)
    });
    expect(JSON.stringify(schema)).not.toMatch(/targetUrl|plainUrl|linkHtml|markdownLink|bbcodeLink|description|discoverAuthenticatedProfileEditor/i);
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(exactRegistrationFamilyFor(analysis)).toBe("nodebb");
  });

  it("never resubmits after prior attempt and never falls back from a malformed typed contract", () => {
    const withProbe = exactAnalysis() as any;
    withProbe.registrationProbe = { status: "failed", registrationAdapter: "nodebb_standard_registration_v1" };
    expect(buildRegistrationProbeSchemaFromAnalysis(withProbe)).toBeNull();

    const withAttempt = exactAnalysis() as any;
    withAttempt.registrationAttempt = { status: "submitted" };
    expect(buildRegistrationProbeSchemaFromAnalysis(withAttempt)).toBeNull();

    const malformed = exactAnalysis() as any;
    malformed.registrationMap.extendedRegistration.passwordConfirmationSelector = "#confirm-password";
    expect(buildRegistrationProbeSchemaFromAnalysis(malformed)).toBeNull();

    const evidenceDetached = exactAnalysis() as any;
    delete evidenceDetached.registrationMap.extendedRegistration.observationEvidence;
    expect(exactNodebbRegistrationFamilyContract(evidenceDetached.registrationMap)).toBeNull();
    expect(buildRegistrationProbeSchemaFromAnalysis(evidenceDetached)).toBeNull();
  });

  it("allows exactly one pre-submit retry for the known non-rendered NodeBB marker timeout", () => {
    for (const [stage, reason] of [
      ["playwright_steps:3:waitForSelector", "locator.waitFor: Timeout 10000ms exceeded while waiting for locator('script#ajaxify-data[type=\\'application/json\\']') to be visible"],
      ["playwright_steps:3:waitForSelector", "locator.waitFor: Timeout 10000ms exceeded while waiting for locator('script[src*=\\'/assets/src/client/register.js\\']') to be visible"],
      ["playwright_steps:4:waitForSelector", "locator.waitFor: Timeout 10000ms exceeded while waiting for locator('script[src*=\\'/assets/nodebb.min.js\\']') to be visible"]
    ]) {
      const analysis = exactAnalysis() as any;
      analysis.registrationProbe = {
        status: "failed",
        registrationAdapter: "nodebb_standard_registration_v1",
        errorType: "timeout",
        stage,
        reason,
        automatedRetryCount: 0,
        assignedUsername: "forumaceinnacom_w7h9k4ny"
      };
      expect(buildRegistrationProbeSchemaFromAnalysis(analysis)).toMatchObject({
        probeOnly: true,
        registrationAdapter: "nodebb_standard_registration_v1"
      });
    }
  });

  it.each([
    ["second retry", { automatedRetryCount: 1 }],
    ["wrong marker", { reason: "locator.waitFor timed out while waiting for locator(\"script[src*='/evil.js']\")" }],
    ["compound marker", { reason: "locator.waitFor timed out while waiting for locator(\"script[src*='/assets/src/client/register.js'], body\")" }],
    ["fill stage", { stage: "playwright_steps:9:fill" }],
    ["submit stage", { stage: "playwright_steps:13:click" }],
    ["outcome evidence", { evidence: { registrationOutcome: { outcome: "ambiguous" } } }]
  ])("keeps a NodeBB %s permanently one-shot", (_label, override) => {
    const analysis = exactAnalysis() as any;
    analysis.registrationProbe = {
      status: "failed",
      registrationAdapter: "nodebb_standard_registration_v1",
      errorType: "timeout",
      stage: "playwright_steps:3:waitForSelector",
      reason: "locator.waitFor timed out while waiting for locator(\"script[src*='/assets/src/client/register.js']\")",
      automatedRetryCount: 0,
      ...override
    };
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis)).toBeNull();
  });

  it("keeps NodeBB one-shot when any historical registration attempt exists", () => {
    const analysis = exactAnalysis() as any;
    analysis.registrationProbe = {
      status: "failed",
      registrationAdapter: "nodebb_standard_registration_v1",
      errorType: "timeout",
      stage: "playwright_steps:3:waitForSelector",
      reason: "locator.waitFor timed out while waiting for locator(\"script[src*='/assets/src/client/register.js']\")",
      automatedRetryCount: 0
    };
    analysis.registrationAttempt = { status: "submitted" };
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis)).toBeNull();
    delete analysis.registrationAttempt;
    analysis.registrationAttempts = [{ status: "submitted" }];
    expect(buildRegistrationProbeSchemaFromAnalysis(analysis)).toBeNull();
  });

  it("lets only the dedicated exact observer repair a malformed typed NodeBB bundle", () => {
    const malformed = exactAnalysis() as any;
    malformed.registrationMap.submit.evidence = ["generic_registration_explorer_v2"];
    malformed.registrationMap.nodebbContractRevalidation = {
      version: 1,
      status: "required",
      checkedAt: NOW.toISOString(),
      reason: "fresh_registration_structure_conflict"
    };
    expect(exactNodebbRegistrationFamilyContract(malformed.registrationMap)).toBeNull();

    const preparation = prepareNodebbContractBackfillCandidate(candidate({ analysis: malformed }));
    expect(preparation).not.toBeNull();
    const classified = classifyNodebbRegistrationObservation(preparation!, observation(), NOW);
    const repaired = mergeNodebbStandardRegistrationContract(preparation!.analysis, classified.contract!, {
      ...OBSERVATION_EVIDENCE,
      observationId: "observation-nodebb-repaired"
    }) as any;

    expect(exactNodebbRegistrationFamilyContract(repaired.registrationMap)).toMatchObject({
      registrationUrl,
      observationEvidence: { observationId: "observation-nodebb-repaired" }
    });
    expect(repaired.registrationMap.submit.evidence).toContain("nodebb standard registration form observed");
    expect(repaired.registrationMap.nodebbContractRevalidation).toBeUndefined();
    expect(prepareNodebbContractBackfillCandidate(candidate({ analysis: repaired }))).toBeNull();
  });

  it("routes a malformed typed NodeBB bundle back through the dedicated GET-only audit", () => {
    const malformed = exactAnalysis() as any;
    malformed.source = "html_fetch";
    malformed.analyzer = "mvp4_html_registration_map";
    malformed.engine = "nodebb";
    malformed.registrationMap.submit.evidence = ["generic_registration_explorer_v2"];
    const routed = routeHistoricalAddedRegistrationContractCandidate(candidate({ analysis: malformed }));

    expect(routed).toMatchObject({
      reason: null,
      target: { family: "nodebb", preparation: { registrationUrl } }
    });
  });

  it.each([
    ["valid exact contract", () => exactAnalysis()],
    ["different typed contract", () => ({
      ...candidate().analysis as Record<string, unknown>,
      registrationMap: {
        ...(candidate().analysis as any).registrationMap,
        extendedRegistration: { kind: "discourse_standard_signup_v1" }
      }
    })],
    ["existing registration probe", () => ({ ...candidate().analysis as Record<string, unknown>, registrationProbe: { status: "failed" } })],
    ["existing registration attempt", () => ({ ...candidate().analysis as Record<string, unknown>, registrationAttempt: { status: "submitted" } })],
    ["registration attempt history", () => ({ ...candidate().analysis as Record<string, unknown>, registrationAttempts: [{ status: "submitted" }] })]
  ])("does not prepare or merge over %s", (_label, analysisFactory) => {
    const analysis = analysisFactory();
    const observed = classifyNodebbRegistrationObservation(
      { registrationUrl },
      observation(),
      NOW
    ).contract!;
    expect(prepareNodebbContractBackfillCandidate(candidate({ analysis }))).toBeNull();
    expect(mergeNodebbStandardRegistrationContract(analysis, observed, OBSERVATION_EVIDENCE)).toBeNull();
  });

  it("keeps the NodeBB profile gate mandatory despite stale generic adapter metadata", () => {
    const analysis = exactAnalysis() as any;
    analysis.admission = { registrationAdapter: "generic_registration_v1" };
    analysis.registrationProbe = { registrationAdapter: "generic_registration_v1" };

    expect(exactForumPublicProfileGate(analysis, "generic_registration_v1")).toMatchObject({
      required: true,
      ready: false,
      family: "nodebb"
    });
  });

  it("enters the V2 family registry only with a fresh exact NodeBB public surface", () => {
    const analysis = exactAnalysis() as any;
    analysis.fetchedUrl = registrationUrl;
    analysis.httpStatus = 200;
    analysis.registrationMap.entryUrl = "https://forum-nodebb.example/";
    analysis.anonymousForumPublicProfilePreflight = {
      version: 1,
      family: "nodebb",
      status: "public",
      checkedAt: NOW.toISOString(),
      reason: "Exact member profile is readable in an anonymous GET-only session"
    };
    const contract = deriveReadOnlyFamilyContractV2({
      domain: "forum-nodebb.example",
      candidateUrl: "https://forum-nodebb.example/topic/42",
      liveAnalysis: analysis,
      observedAt: NOW.toISOString(),
      livePublicEvidence: [{
        requestedUrl: profileUrl,
        finalUrl: profileUrl,
        checkedAt: NOW.toISOString(),
        routePreserved: true,
        publicLinkClass: "public_nofollow",
        externalLinkObserved: true,
        strictExternalLinkObserved: false,
        robotsAllowed: true
      }]
    });
    expect(classifyPublicPlacementRoute(profileUrl)).toBe("cohort:profile_slug");
    expect(contract.platform).toEqual({ id: "nodebb", exactRegistrationAdapter: "nodebb_standard_registration_v1" });
    expect(contract.livePublicSurfaceContracts).toEqual(["cohort:profile_slug"]);
    expect(contract.groupingEligible).toBe(true);
  });
});

describe("NodeBB anonymous public profile gate", () => {
  const profileHtml = `
    <body class="page-user page-user-jardin page-status-200">
      <div class="user-info" data-uid="7675"></div>
      <script id="ajaxify-data" type="application/json">{"template":{"name":"account/profile"},"url":"/user/jardin"}</script>
      <script defer src="/assets/nodebb.min.js?v=1"></script>
    </body>`;
  const legacyProfileHtml = `
    <body class="page-user page-user-jardin page-status-200">
      <div class="user-info" data-uid="7675"></div>
      <script>
        var RELATIVE_PATH = "";
        var config = JSON.parse('{"relative_path":"","upload_url":"/uploads"}');
      </script>
      <script defer src="/assets/src/client/account/profile.js?v=legacy"></script>
      <script defer src="/assets/nodebb.min.js?v=legacy"></script>
    </body>`;

  it("accepts only the exact /user/<slug> route with all NodeBB profile markers", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: profileUrl,
      finalUrl: profileUrl,
      httpStatus: 200,
      html: profileHtml,
      checkedAt: NOW
    })).toMatchObject({ family: "nodebb", status: "public" });
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: profileUrl,
      finalUrl: profileUrl,
      httpStatus: 200,
      html: "<body class='page-user'><div class='user-info' data-uid='7675'></div></body>",
      checkedAt: NOW
    })).toMatchObject({ status: "inconclusive" });
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: profileUrl,
      finalUrl: "https://forum-nodebb.example/login",
      httpStatus: 200,
      html: "<form id='login'></form>",
      checkedAt: NOW
    })).toMatchObject({ status: "login_wall" });
  });

  it("accepts the complete legacy NodeBB profile marker set without ajaxify-data", () => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: profileUrl,
      finalUrl: profileUrl,
      httpStatus: 200,
      html: legacyProfileHtml,
      checkedAt: NOW
    })).toMatchObject({ family: "nodebb", status: "public" });
  });

  it.each([
    ["page-user body class", /page-user page-user-jardin page-status-200/],
    ["numeric user-info marker", /<div class="user-info" data-uid="7675"><\/div>/],
    ["account profile asset", /<script defer src="\/assets\/src\/client\/account\/profile\.js\?v=legacy"><\/script>/],
    ["config assignment", /var config =/],
    ["relative_path property", /"relative_path":"",/],
    ["upload_url property", /,"upload_url":"\/uploads"/],
    ["RELATIVE_PATH runtime", /var RELATIVE_PATH = "";/],
    ["base NodeBB asset", /<script defer src="\/assets\/nodebb\.min\.js\?v=legacy"><\/script>/]
  ])("rejects the legacy NodeBB profile without its %s marker", (_label, marker) => {
    expect(classifyAnonymousForumPublicProfileResponse({
      family: "nodebb",
      requestedUrl: profileUrl,
      finalUrl: profileUrl,
      httpStatus: 200,
      html: legacyProfileHtml.replace(marker, ""),
      checkedAt: NOW
    })).toMatchObject({ status: "inconclusive" });
  });

  it("selects the workbook example and gates NodeBB registration on fresh anonymous proof", () => {
    const analysis = exactAnalysis() as any;
    analysis.workbookInstructionEvidence = { publicUrlExamples: [profileUrl, "https://evil.example/user/jardin", "https://forum-nodebb.example/users/jardin"] };
    expect(exactForumPublicProfileExamples({
      domain: "forum-nodebb.example",
      analysis,
      draftSchema: { kind: "playwright_steps", steps: [] }
    }, "nodebb")).toEqual([profileUrl]);
    expect(exactForumPublicProfileGate(analysis)).toMatchObject({ required: true, ready: false, family: "nodebb" });
    analysis.anonymousForumPublicProfilePreflight = {
      version: 1,
      family: "nodebb",
      status: "public",
      checkedAt: NOW.toISOString(),
      reason: "Exact member profile is readable in an anonymous GET-only session"
    };
    expect(exactForumPublicProfileGate(analysis, undefined, { now: NOW })).toMatchObject({ required: true, ready: true, family: "nodebb" });
  });

  it("accepts an exact same-domain operator-preparation profile as a GET-only preflight candidate", () => {
    const analysis = exactAnalysis() as any;
    analysis.workbookInstructionEvidence = { publicUrlExamples: [] };
    analysis.sitePreparation = { exampleUrl: profileUrl };
    expect(exactForumPublicProfileExamples({
      domain: "forum-nodebb.example",
      analysis,
      draftSchema: { kind: "playwright_steps", steps: [] }
    }, "nodebb")).toEqual([profileUrl]);
    expect(analysis.anonymousForumPublicProfilePreflight).toBeUndefined();
  });

  it.each([
    ["cross-domain route", "https://evil.example/user/jardin"],
    ["registration route", registrationUrl],
    ["generic route", "https://forum-nodebb.example/members/jardin"]
  ])("rejects an operator-preparation %s as a NodeBB profile candidate", (_label, exampleUrl) => {
    const analysis = exactAnalysis() as any;
    analysis.workbookInstructionEvidence = { publicUrlExamples: [] };
    analysis.sitePreparation = { exampleUrl };
    expect(exactForumPublicProfileExamples({
      domain: "forum-nodebb.example",
      analysis,
      draftSchema: { kind: "playwright_steps", steps: [] }
    }, "nodebb")).toEqual([]);
  });
});
